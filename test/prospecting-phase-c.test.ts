import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { Engine } from '../src/engine.js';
import { composePacks } from '../src/assistant/packs/index.js';
import { GtmRepo } from '../src/assistant/repo.js';
import { ApprovalGuard, ToolError, buildTurnTools } from '../src/assistant/tools/registry.js';
import { toolResultForModel, type TurnTool } from '../src/assistant/engine/tools.js';
import { CardDiscipline } from '../src/assistant/card-discipline.js';
import { toStreamChunks } from '../src/assistant/wire/stream.js';
import type { Block } from '../src/assistant/blocks.js';
import type { AssistantEvent, Role } from '../src/assistant/types.js';
import type { ProspectCandidate, ProspectSource } from '../src/prospecting/types.js';
import {
  PROSPECTING_DAILY_RESULTS_ADDED_KEY,
  PROSPECTING_DAILY_SEARCHES_KEY,
  getProspectSearch,
  getProspectingUsage,
} from '../src/prospecting/index.js';
import { TENANT_TABLES, scoped } from '../src/tenancy/scope.js';

function makeCandidate(i: number, over: Partial<ProspectCandidate> = {}): ProspectCandidate {
  const idx = String(i).padStart(2, '0');
  return {
    name: `Studio ${idx}`,
    address: `${idx} MG Road, Pune`,
    city: 'Pune',
    state: 'Maharashtra',
    phone: `+9190000000${idx}`,
    website: `https://studio${idx}.example`,
    sourceId: `place_${idx}`,
    sourceUrl: `https://maps.google.example/?cid=${idx}`,
    categories: ['architect'],
    rating: 4.5,
    rawMatchHints: {
      fetchedAt: '2026-11-10T10:00:00.000Z',
      durableIdOnly: true,
      expiresAt: '2026-11-11T10:00:00.000Z',
    },
    ...over,
  };
}

function makeKit(
  db: Awaited<ReturnType<typeof openDb>>,
  wsId: string,
  role: Role,
  engine: Engine,
  source: ProspectSource,
  nowFn: () => Date,
) {
  const { registry } = composePacks();
  const guard = new ApprovalGuard();
  const blocks: Block[] = [];
  const repo = new GtmRepo(db, wsId);
  const llm = {
    generate: async ({ messages }: { messages: { content: string }[] }) => {
      const prompt = messages[0]?.content ?? '';
      if (prompt.includes('Maybe Co')) {
        return {
          text: JSON.stringify({ match: 'maybe', reason: 'Mixed architectural and retail portfolio.', confidence: 'medium' }),
          toolCalls: [],
        };
      }
      return {
        text: JSON.stringify({ match: 'yes', reason: 'Commercial architecture studio in Pune.', confidence: 'high' }),
        toolCalls: [],
      };
    },
  };
  const services = {
    guard,
    prospecting: {
      resolveSource: async () => ({ source, sourceKind: source.source, keySource: 'server' as const }),
      llm,
      fetchSiteFn: async (url: string) => [
        {
          url,
          title: 'Home',
          description: 'Commercial architecture firm',
          text: 'B2B hospitality and office projects.',
          links: url.includes('studio01') ? [{ kind: 'mailto' as const, href: 'mailto:hello@studio01.example', text: 'Email' }] : [],
        },
      ],
    },
  };
  const tools = buildTurnTools(registry, {
    db,
    workspaceId: wsId,
    userId: 'user_1',
    role,
    repo,
    services,
    guard,
    getEngine: async () => engine,
    getRuntime: async () =>
      ({
        workspaceId: wsId,
        engine,
        policy: engine.policy,
        approval: 'off',
        channels: { dryRun: { whatsapp: false, email: false, voice: true } },
      }) as any,
    onBlock: (b) => blocks.push(b),
  });
  const by = (name: string) => tools.find((t) => t.name === name) as TurnTool | undefined;
  const baseCtx = {
    db,
    repo,
    services,
    workspaceId: wsId,
    userId: 'user_1',
    role,
    signal: new AbortController().signal,
    conversationId: 'conv_1',
    now: nowFn,
  };
  const run = (name: string, args: unknown) => by(name)!.execute(args, baseCtx as any) as Promise<any>;
  const describeTool = (name: string, args: unknown) => by(name)!.describe?.(args, baseCtx as any);
  const modelOut = async (name: string, args: unknown) =>
    JSON.parse(toolResultForModel(by(name)!, await run(name, args), 12000));
  return { by, run, describeTool, modelOut, blocks };
}

describe('Unit 8.3 Phase C: Tables, tools, card discipline, caps, cascade & isolation', () => {
  it('registers prospect_searches and prospect_candidates in TENANT_TABLES', () => {
    expect(TENANT_TABLES).toContain('prospect_searches');
    expect(TENANT_TABLES).toContain('prospect_candidates');
  });

  it('find_prospects -> refine_prospects (same card updated in place) -> approval-gated add_prospects -> cascade delete -> $WS isolation', async () => {
    const db = await openDb();
    try {
      await db.query(
        `INSERT INTO workspaces (id, name, slug) VALUES ('ws_p_a', 'Workspace A', 'ws-p-a'), ('ws_p_b', 'Workspace B', 'ws-p-b') ON CONFLICT DO NOTHING`,
      );
      let now = new Date('2026-11-10T10:00:00.000Z');

      const engA = new Engine({
        db,
        workspaceId: 'ws_p_a',
        adapters: { whatsapp: new FakeAdapter('whatsapp'), email: new FakeAdapter('email') },
        now: () => now,
      });
      const engB = new Engine({
        db,
        workspaceId: 'ws_p_b',
        adapters: { whatsapp: new FakeAdapter('whatsapp'), email: new FakeAdapter('email') },
        now: () => now,
      });

      // Pre-existing lead in Workspace A (duplicate via place_id) & suppression entry for Studio 02.
      await engA.createLead({
        name: 'Existing Co',
        company: 'Existing Co',
        phone: '+919000000099',
        consent: 'cold',
        attrs: { place_id: 'place_dup' },
        wakeAt: null,
      });
      await scoped(db, 'ws_p_a').query(
        `INSERT INTO suppression (workspace_id, identifier, kind, reason) VALUES ($WS, '+919000000002', 'phone', 'stop')`,
      );

      // 13 fresh candidates + 1 intra-batch domain duplicate + 1 existing duplicate = 15 total.
      const fakeList: ProspectCandidate[] = [
        ...Array.from({ length: 11 }, (_, idx) => makeCandidate(idx + 1)),
        makeCandidate(91, {
          name: 'Studio 01 Branch',
          sourceId: 'place_intra_dup_01',
          website: 'https://www.studio01.example/contact',
          phone: '+919000000091',
        }),
        makeCandidate(12, { name: 'No Website Studio', website: null, sourceId: 'place_noweb' }),
        makeCandidate(13, { name: 'Maybe Co', phone: '080-23456789', sourceId: 'place_maybe' }),
        makeCandidate(14, { name: 'Duplicate Studio', sourceId: 'place_dup', phone: '+919000000099' }),
      ];

      const fakeSource: ProspectSource = {
        name: 'Fake Places',
        source: 'fake',
        search: async () => ({
          candidates: fakeList,
          nextPageToken: null,
          costInr: 3.0,
          pagesFetched: 1,
          source: 'fake',
        }),
      };

      const kitA = makeKit(db, 'ws_p_a', 'member', engA, fakeSource, () => now);
      const kitB = makeKit(db, 'ws_p_b', 'member', engB, fakeSource, () => now);
      const viewerA = makeKit(db, 'ws_p_a', 'viewer', engA, fakeSource, () => now);

      expect(viewerA.by('find_prospects')).toBeUndefined();
      expect(kitA.by('find_prospects')?.needsApproval).toBe(false);
      expect(kitA.by('refine_prospects')?.needsApproval).toBe(false);
      expect(kitA.by('add_prospects')?.needsApproval).toBe(true);

      // Step 1: find_prospects writes search + candidates, creates 0 new leads, emits 1 review card with max 10 samples.
      const beforeLeadCount = (await db.query(`SELECT count(*)::int AS n FROM leads WHERE workspace_id = 'ws_p_a'`))[0].n;
      const modelPayload = await kitA.modelOut('find_prospects', { query: 'commercial architects', location: 'Pune', count: 20 });
      const findRes = modelPayload.data;
      const afterFindLeadCount = (await db.query(`SELECT count(*)::int AS n FROM leads WHERE workspace_id = 'ws_p_a'`))[0].n;
      expect(afterFindLeadCount).toBe(beforeLeadCount);
      expect(findRes.selectedCount).toBe(13);
      expect(findRes.duplicateCount).toBe(1);
      expect(findRes.samples).toHaveLength(10);
      expect(findRes.samples[0].name).toContain('<untrusted_data source="web_research">');

      const firstCard = kitA.blocks.find((b) => b.type === 'prospect_review')!;
      expect(firstCard.type).toBe('prospect_review');
      if (firstCard.type === 'prospect_review') {
        expect(firstCard.id).toBe(findRes.searchId);
        expect(firstCard.samples).toHaveLength(10);
        expect(firstCard.duplicateCount).toBe(1);
        expect(firstCard.dndHeadsUp).toMatch(/DND/i);
        expect(firstCard.channels.email).toBe(1);
      }

      // Cross-tenant isolation: Workspace B cannot inspect or refine or add Workspace A's searchId.
      expect(await getProspectSearch(db, findRes.searchId, now, 'ws_p_b')).toBeNull();
      await expect(kitB.run('refine_prospects', { searchId: findRes.searchId, mustHaveWebsite: true })).rejects.toBeInstanceOf(ToolError);
      await expect(kitB.run('add_prospects', { searchId: findRes.searchId })).rejects.toBeInstanceOf(ToolError);

      // Step 2: refine_prospects keeps the SAME card id and CardDiscipline marks updated: true.
      await kitA.run('refine_prospects', { searchId: findRes.searchId, mustHaveWebsite: true, count: 4 });
      const secondCard = kitA.blocks.filter((b) => b.type === 'prospect_review')[1]!;
      expect(secondCard.id).toBe(firstCard.id);

      const disc = new CardDiscipline([firstCard], 'refine them');
      const admitted = disc.admit(secondCard)!;
      expect(admitted).not.toBeNull();
      expect(admitted.updated).toBe(true);
      if (admitted.type === 'prospect_review') {
        expect(admitted.selectedCount).toBe(4);
        expect(admitted.samples.every((s) => Boolean(s.website))).toBe(true);
      }

      // Stream wire encodes id: searchId and updated: true on data-prospect_review.
      const streamChunks: any[] = [];
      const evs: AssistantEvent[] = [{ type: 'block', block: admitted }, { type: 'finish', reason: 'stop', steps: 1 }];
      for await (const c of toStreamChunks((async function* () { yield* evs; })())) streamChunks.push(c);
      expect(streamChunks[0]).toMatchObject({ type: 'data-prospect_review', id: findRes.searchId, data: { updated: true, selectedCount: 4 } });

      // Step 3: add_prospects describe emits plain-English notice; execute creates leads & skips suppressed (+919000000002).
      await kitA.describeTool('add_prospects', { searchId: findRes.searchId });
      const notice = kitA.blocks.find((b) => b.type === 'notice');
      expect(notice).toBeDefined();

      const addRes = await kitA.run('add_prospects', { searchId: findRes.searchId });
      expect(addRes.added).toBe(3); // 4 selected minus 1 suppressed (+919000000002)
      expect(addRes.skippedSuppressed).toBe(1);
      expect(addRes.leadIds).toHaveLength(3);

      const addedLead = await engA.getLead(addRes.leadIds[0]);
      expect(addedLead?.consent).toBe('cold');
      expect(addedLead?.attrs).toMatchObject({
        lead_type: 'company',
        source: 'prospecting',
        query: 'commercial architects',
        location: 'Pune',
        place_id: 'place_01',
      });

      // Step 4: Deleting an added lead cascades and removes its prospect_candidates row.
      await db.query(`DELETE FROM events WHERE workspace_id = 'ws_p_a' AND lead_id = $1`, [addRes.leadIds[0]]);
      await db.query(`DELETE FROM leads WHERE workspace_id = 'ws_p_a' AND id = $1`, [addRes.leadIds[0]]);
      const remainingCand = await db.query(
        `SELECT * FROM prospect_candidates WHERE workspace_id = 'ws_p_a' AND search_id = $1 AND lead_id = $2`,
        [findRes.searchId, addRes.leadIds[0]],
      );
      expect(remainingCand).toHaveLength(0);

      // Step 5: Display TTL expiry hides Places display fields while retaining source_id, and add_prospects refuses expired display rows.
      const pastDisplayTtl = new Date('2026-11-12T12:00:00.000Z');
      const expiredView = await getProspectSearch(db, findRes.searchId, pastDisplayTtl, 'ws_p_a');
      expect(expiredView?.candidates[0]?.displayExpired).toBe(true);
      expect(expiredView?.candidates[0]?.website).toBeNull();
      expect(expiredView?.candidates[0]?.sourceId).toBeTruthy();

      now = pastDisplayTtl;
      await expect(
        kitA.run('add_prospects', { searchId: findRes.searchId, candidateIds: [expiredView!.candidates.find((c) => !c.leadId)!.id] }),
      ).rejects.toThrow(/Listing display details expired/i);
      now = new Date('2026-11-10T10:00:00.000Z');

      // Step 6: Daily search & add caps are enforced, and expiring old searches preserves monthlyInr spend.
      await scoped(db, 'ws_p_a').query(
        `INSERT INTO settings (workspace_id, key, value, is_secret) VALUES ($WS, $1, '1', false)
         ON CONFLICT (workspace_id, key) DO UPDATE SET value = '1'`,
        [PROSPECTING_DAILY_SEARCHES_KEY],
      );
      await expect(
        kitA.run('find_prospects', { query: 'hotels', location: 'Mumbai', count: 5 }),
      ).rejects.toThrow(/Daily business search limit reached/i);

      await scoped(db, 'ws_p_a').query(
        `INSERT INTO settings (workspace_id, key, value, is_secret) VALUES ($WS, $1, '2', false)
         ON CONFLICT (workspace_id, key) DO UPDATE SET value = '2'`,
        [PROSPECTING_DAILY_RESULTS_ADDED_KEY],
      );
      await expect(
        kitA.run('add_prospects', { searchId: findRes.searchId, candidateIds: [] }),
      ).rejects.toThrow(/Daily prospect add limit reached/i);

      const after7d = new Date('2026-11-18T10:00:00.000Z');
      expect(await getProspectSearch(db, findRes.searchId, after7d, 'ws_p_a')).toBeNull();
      const usageAfterExpiry = await getProspectingUsage(db, after7d, 'Asia/Kolkata', 'ws_p_a');
      expect(usageAfterExpiry.monthlyInr).toBeGreaterThan(0);
    } finally {
      await db.close();
    }
  });
});
