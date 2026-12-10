import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { Engine } from '../src/engine.js';
import { composePacks } from '../src/assistant/packs/index.js';
import { GtmRepo } from '../src/assistant/repo.js';
import { ApprovalGuard, ToolError, buildTurnTools } from '../src/assistant/tools/registry.js';
import { toolResultForModel, type TurnTool } from '../src/assistant/engine/tools.js';
import { dedupeProspectText, companiesNamed } from '../src/assistant/prospect-text.js';
import type { Block } from '../src/assistant/blocks.js';
import type { AssistantEvent, Role } from '../src/assistant/types.js';
import type { ProspectCandidate, ProspectSource } from '../src/prospecting/types.js';
import { assessCandidateContactability, refineProspectSearchDetailed, getProspectSearch } from '../src/prospecting/index.js';

const NOW = new Date('2026-11-10T10:00:00.000Z');
const WS = 'ws_f_a';

interface Spec { name: string; address: string; city?: string; phone?: string | null; website?: string | null; rating?: number; reviews?: number; cats?: string[]; email?: string | null; id: string }
// 12 firms across Indian areas, with mixed contact data
const SPECS: Spec[] = [
  { id: '01', name: 'Studio Hauz Khas', address: 'Hauz Khas, South Delhi, Delhi', phone: '+919000000001', website: 'https://s01.example', rating: 4.8, reviews: 120, cats: ['architect'], email: 'hi@s01.example' },
  { id: '02', name: 'Saket Design Studio', address: 'Saket, South Delhi, Delhi', phone: '+919000000002', website: 'https://s02.example', rating: 4.6, reviews: 40, cats: ['interior designer'], email: null },
  { id: '03', name: 'Dwarka Architects', address: 'Sector 12, Dwarka, New Delhi', phone: '011-45678901', website: null, rating: 4.2, reviews: 15, cats: ['architect'], email: null },
  { id: '04', name: 'Gurgaon Build Co', address: 'DLF Phase 3, Gurgaon, Haryana', phone: '+919000000004', website: 'https://s04.example', rating: 4.9, reviews: 300, cats: ['architect'], email: 'mail@s04.example' },
  { id: '05', name: 'Gurugram Interiors', address: 'Golf Course Road, Gurugram', phone: null, website: 'https://s05.example', rating: 3.9, reviews: 8, cats: ['interior designer'], email: 'info@s05.example' },
  { id: '06', name: 'Noida Plans', address: 'Sector 62, Noida', phone: '+919000000006', website: 'https://s06.example', cats: ['architect'], email: null },
  { id: '07', name: 'Lajpat Studio', address: 'Lajpat Nagar, SOUTH DELHI', phone: '+919000000007', website: 'https://s07.example', rating: 4.5, reviews: 60, cats: ['architect', 'urban planner'], email: null },
  { id: '08', name: 'Rohini Associates', address: 'Rohini, North Delhi', phone: '+919000000008', website: null, rating: 4.0, reviews: 22, cats: ['architect'], email: null },
];

function cand(sp: Spec): ProspectCandidate {
  return {
    name: sp.name, address: sp.address, city: sp.city ?? null, state: null, phone: sp.phone ?? null, website: sp.website ?? null,
    sourceId: `place_${sp.id}`, sourceUrl: null, categories: sp.cats ?? [], ...(sp.rating !== undefined ? { rating: sp.rating } : {}),
    rawMatchHints: { fetchedAt: NOW.toISOString(), durableIdOnly: true, expiresAt: new Date(NOW.getTime() + 86_400_000).toISOString(), userRatingCount: sp.reviews ?? null },
  };
}

function kitFor(db: Awaited<ReturnType<typeof openDb>>, wsId: string, engine: Engine, specs: Spec[], role: Role = 'member') {
  const source: ProspectSource = { name: 'Fake', source: 'fake', search: async () => ({ candidates: specs.map(cand), nextPageToken: null, costInr: 1, pagesFetched: 1, source: 'fake' }) };
  const emailOf = new Map(specs.map((s) => [s.name, s.email ?? null]));
  const { registry } = composePacks();
  const guard = new ApprovalGuard();
  const blocks: Block[] = [];
  const repo = new GtmRepo(db, wsId);
  const services = {
    guard,
    prospecting: {
      resolveSource: async () => ({ source, sourceKind: source.source, keySource: 'server' as const }),
      llm: { generate: async () => ({ text: JSON.stringify({ match: 'yes', reason: 'Architecture firm.', confidence: 'high' }), toolCalls: [] }) },
      fetchSiteFn: async (url: string) => {
        const sp = specs.find((s) => s.website === url);
        return [{ url, title: 'Home', description: 'Architecture', text: 'Projects.', links: sp?.email ? [{ kind: 'mailto' as const, href: `mailto:${sp.email}`, text: 'Email' }] : [] }];
      },
    },
  };
  void emailOf;
  const tools = buildTurnTools(registry, { db, workspaceId: wsId, userId: 'u1', role, repo, services, guard, getEngine: async () => engine, getRuntime: async () => ({ workspaceId: wsId, engine, policy: engine.policy, approval: 'off', channels: { dryRun: { whatsapp: false, email: false, voice: true } } }) as any, onBlock: (b) => blocks.push(b) });
  const by = (n: string) => tools.find((t) => t.name === n) as TurnTool | undefined;
  const ctx = { db, repo, services, workspaceId: wsId, userId: 'u1', role, signal: new AbortController().signal, conversationId: 'c1', now: () => NOW };
  const run = (n: string, a: unknown) => by(n)!.execute(a, ctx as any) as Promise<any>;
  const modelOut = async (n: string, a: unknown) => JSON.parse(toolResultForModel(by(n)!, await run(n, a), 20000)).data;
  return { by, run, modelOut, blocks };
}

async function setup(specs: Spec[] = SPECS) {
  const db = await openDb();
  await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ($1,'A','ws-f-a'),('ws_f_b','B','ws-f-b') ON CONFLICT DO NOTHING`, [WS]);
  const mk = (ws: string) => new Engine({ db, workspaceId: ws, adapters: { whatsapp: new FakeAdapter('whatsapp'), email: new FakeAdapter('email') }, now: () => NOW });
  const engA = mk(WS);
  const kit = kitFor(db, WS, engA, specs);
  const found = await kit.modelOut('find_prospects', { query: 'architects', location: 'Delhi', count: 60 });
  return { db, engA, kit, searchId: found.searchId as string, found, kitB: kitFor(db, 'ws_f_b', mk('ws_f_b'), specs) };
}

const names = (snap: { selectedCandidates: { name: string }[] }) => snap.selectedCandidates.map((c) => c.name).sort();

describe('refine_prospects structured filters', () => {
  it('finds all candidates to start with', async () => {
    const { db, found } = await setup();
    try { expect(found.selectedCount).toBe(8); expect(found.withEmail).toBe(3); expect(found.withoutEmail).toBe(5); } finally { await db.close(); }
  });

  it('areaContains: case-insensitive, OR across terms, Indian place names', async () => {
    const { db, kit, searchId } = await setup();
    try {
      let r = await kit.modelOut('refine_prospects', { searchId, areaContains: ['south delhi'] });
      expect(r.selectedCount).toBe(3);
      expect(r.removed.areaContains).toBe(5);
      await kit.modelOut('refine_prospects', { searchId, reset: true });
      r = await kit.modelOut('refine_prospects', { searchId, areaContains: ['Gurgaon', 'gurugram', 'DWARKA'] });
      expect(r.selectedCount).toBe(3);
    } finally { await db.close(); }
  });

  it('excludeAreaContains, minRating, minReviews', async () => {
    const { db, kit, searchId } = await setup();
    try {
      let r = await kit.modelOut('refine_prospects', { searchId, excludeAreaContains: ['South Delhi', 'Noida'] });
      expect(r.selectedCount).toBe(8 - 3 - 1);
      r = await kit.modelOut('refine_prospects', { searchId, reset: true, minRating: 4.5 });
      expect(r.selectedCount).toBe(4); // 4.8, 4.6, 4.9, 4.5 (no rating is removed)
      expect(r.removed.minRating).toBe(4);
      r = await kit.modelOut('refine_prospects', { searchId, reset: true, minReviews: 50 });
      expect(r.selectedCount).toBe(3);
    } finally { await db.close(); }
  });

  it('mustHaveEmail, mustHavePhone, reachableBy', async () => {
    const { db, kit, searchId } = await setup();
    try {
      let r = await kit.modelOut('refine_prospects', { searchId, mustHaveEmail: true });
      expect(r.selectedCount).toBe(3);
      expect(r.removed.mustHaveEmail).toBe(5);
      await kit.modelOut('refine_prospects', { searchId, reset: true });
      r = await kit.modelOut('refine_prospects', { searchId, mustHavePhone: true });
      expect(r.selectedCount).toBe(7);
      r = await kit.modelOut('refine_prospects', { searchId, reset: true, reachableBy: 'whatsapp' });
      expect(r.selectedCount).toBe(6); // mobiles only (landline and no phone are out)
      r = await kit.modelOut('refine_prospects', { searchId, reset: true, reachableBy: 'call' });
      expect(r.selectedCount).toBe(7);
      r = await kit.modelOut('refine_prospects', { searchId, reset: true, reachableBy: 'email' });
      expect(r.selectedCount).toBe(3);
    } finally { await db.close(); }
  });

  it('nameContains, nameExcludes, categoryContains', async () => {
    const { db, kit, searchId } = await setup();
    try {
      let r = await kit.modelOut('refine_prospects', { searchId, nameContains: ['studio'] });
      expect(r.selectedCount).toBe(3);
      r = await kit.modelOut('refine_prospects', { searchId, reset: true, nameExcludes: ['studio', 'interiors'] });
      expect(r.selectedCount).toBe(8 - 3 - 1);
      r = await kit.modelOut('refine_prospects', { searchId, reset: true, categoryContains: ['interior'] });
      expect(r.selectedCount).toBe(2);
      r = await kit.modelOut('refine_prospects', { searchId, reset: true, categoryContains: ['Urban'] });
      expect(r.selectedCount).toBe(1);
    } finally { await db.close(); }
  });

  it('matchAtLeast yes drops the maybes', async () => {
    const { db } = await setup();
    try {
      const engine = new Engine({ db, workspaceId: WS, adapters: { whatsapp: new FakeAdapter('whatsapp'), email: new FakeAdapter('email') }, now: () => NOW });
      const kit = kitFor(db, WS, engine, SPECS);
      const sid = (await kit.modelOut('find_prospects', { query: 'q2', location: 'Delhi', count: 10 })).searchId;
      await db.query(`UPDATE prospect_candidates SET match='maybe' WHERE workspace_id=$1 AND search_id=$2 AND source_id IN ('place_01','place_02')`, [WS, sid]);
      const r = await kit.modelOut('refine_prospects', { searchId: sid, matchAtLeast: 'yes' });
      expect(r.removed.matchAtLeast).toBe(2);
      expect(r.selectedCount).toBe(6);
    } finally { await db.close(); }
  });

  it('combines different filters with AND and composes across calls', async () => {
    const { db, kit, searchId } = await setup();
    try {
      let r = await kit.modelOut('refine_prospects', { searchId, areaContains: ['South Delhi'], minRating: 4.5 });
      expect(r.selectedCount).toBe(3);
      r = await kit.modelOut('refine_prospects', { searchId, mustHaveEmail: true });
      expect(r.selectedCount).toBe(1);
      expect(r.removed).toEqual({ mustHaveEmail: 2 });
      expect(r.before).toBe(3);
      const snap = await getProspectSearch(db, searchId, NOW, WS);
      expect(names(snap!)).toEqual(['Studio Hauz Khas']);
      // the card is the same one, updated in place, with the plain note
      const cards = kit.blocks.filter((b) => b.type === 'prospect_review');
      expect(new Set(cards.map((b) => b.id)).size).toBe(1);
      const last = cards.at(-1)!;
      if (last.type === 'prospect_review') { expect(last.note).toMatch(/no email found/); expect(last.selectedCount).toBe(1); }
    } finally { await db.close(); }
  });

  it('count (top N) keeps the first N after the filters; people cut earlier do not come back behind a later filter', async () => {
    const { db, kit, searchId } = await setup();
    try {
      let r = await kit.modelOut('refine_prospects', { searchId, count: 5 });
      expect(r.selectedCount).toBe(5);
      r = await kit.modelOut('refine_prospects', { searchId, mustHavePhone: true });
      expect(r.selectedCount).toBe(4); // 01,02,03,04 (05 has no phone); 06 and 07 were cut by the count and stay out
      r = await kit.modelOut('refine_prospects', { searchId, reset: true, areaContains: ['delhi'], count: 2 });
      expect(r.selectedCount).toBe(2);
      expect(r.trimmedToCount).toBe(3);
    } finally { await db.close(); }
  });

  it('reset starts again from the full list, including after a filter that left nobody', async () => {
    const { db, kit, searchId } = await setup();
    try {
      let r = await kit.modelOut('refine_prospects', { searchId, areaContains: ['Mumbai'] });
      expect(r.selectedCount).toBe(0);
      expect(r.empty).toMatch(/loosen/);
      const cards = kit.blocks.filter((b) => b.type === 'prospect_review');
      const last = cards.at(-1)!;
      if (last.type === 'prospect_review') { expect(last.selectedCount).toBe(0); expect(last.actions).toBeUndefined(); }
      r = await kit.modelOut('refine_prospects', { searchId, reset: true });
      expect(r.selectedCount).toBe(8);
      expect(r.reset).toBe(true);
    } finally { await db.close(); }
  });

  it('a search that was started with mustHaveWebsite goes back to that on reset', async () => {
    const { db, kit } = await setup();
    try {
      const f = await kit.modelOut('find_prospects', { query: 'web', location: 'Delhi', count: 20, mustHaveWebsite: true });
      expect(f.selectedCount).toBe(6);
      await kit.modelOut('refine_prospects', { searchId: f.searchId, mustHaveWebsite: false, areaContains: ['Dwarka'] });
      const r = await kit.modelOut('refine_prospects', { searchId: f.searchId, reset: true });
      expect(r.selectedCount).toBe(6);
    } finally { await db.close(); }
  });

  it('is a pure function of the stored data (no model call): repo-level check with per-filter counts', async () => {
    const { db, searchId } = await setup();
    try {
      const out = await refineProspectSearchDetailed(db, searchId, { areaContains: ['dwarka'], minRating: 4.5, mustHaveEmail: true }, NOW, WS);
      expect(out!.after).toBe(0);
      expect(out!.removed).toEqual({ areaContains: 7, minRating: 1 });
    } finally { await db.close(); }
  });
});

describe('list_prospect_candidates', () => {
  it('pages compact rows, marks untrusted text, writes no card, honours onlySelected', async () => {
    const { db, kit, searchId } = await setup();
    try {
      const before = kit.blocks.length;
      const p1 = await kit.modelOut('list_prospect_candidates', { searchId, limit: 5 });
      expect(p1.total).toBe(8);
      expect(p1.rows).toHaveLength(5);
      expect(p1.hasMore).toBe(true);
      expect(p1.rows[0].name).toContain('<untrusted_data source="web_research">');
      expect(p1.rows[0]).toMatchObject({ website: 'yes', phone: 'mobile', rating: 4.8, reviewCount: 120 });
      expect(Object.keys(p1.rows[0])).not.toContain('emailAddress');
      const p2 = await kit.modelOut('list_prospect_candidates', { searchId, offset: 5, limit: 30 });
      expect(p2.rows).toHaveLength(3);
      expect(p2.hasMore).toBe(false);
      await kit.modelOut('refine_prospects', { searchId, areaContains: ['dwarka'] });
      const sel = await kit.modelOut('list_prospect_candidates', { searchId, onlySelected: true });
      expect(sel.rows).toHaveLength(1);
      expect(sel.rows[0].email).toBe('no');
      expect(kit.blocks.slice(before).filter((b) => b.type !== 'prospect_review')).toHaveLength(0);
      expect(kit.blocks.slice(before, before + 0)).toHaveLength(0);
      await expect(kit.run('list_prospect_candidates', { searchId, limit: 31 })).rejects.toThrow();
    } finally { await db.close(); }
  });

  it('writes no review card by itself', async () => {
    const { db, kit, searchId } = await setup();
    try {
      const n = kit.blocks.length;
      await kit.run('list_prospect_candidates', { searchId });
      expect(kit.blocks.length).toBe(n);
    } finally { await db.close(); }
  });

  it('isolation: another workspace cannot list or refine this one\'s candidates', async () => {
    const { db, kitB, searchId } = await setup();
    try {
      await expect(kitB.run('list_prospect_candidates', { searchId })).rejects.toBeInstanceOf(ToolError);
      await expect(kitB.run('refine_prospects', { searchId, reset: true })).rejects.toBeInstanceOf(ToolError);
    } finally { await db.close(); }
  });

  it('is available to a viewer? no: needs the member role like the other prospecting tools', async () => {
    const { db, engA } = await setup();
    try { expect(kitFor(db, WS, engA, SPECS, 'viewer').by('list_prospect_candidates')).toBeUndefined(); } finally { await db.close(); }
  });
});

describe('combining searches', () => {
  it('two searches added one after the other: shared companies are skipped as duplicates, emails are copied, lead ids all usable', async () => {
    const { db, engA, kit, searchId } = await setup();
    try {
      const second = await kit.modelOut('find_prospects', { query: 'interior designers', location: 'Gurgaon', count: 20 });
      const a1 = await kit.run('add_prospects', { searchId });
      expect(a1.added).toBe(8);
      expect(a1.withEmail).toBe(3);
      expect(a1.withoutEmail).toBe(5);
      const a2 = await kit.run('add_prospects', { searchId: second.searchId });
      expect(a2.added).toBe(0);
      expect(a2.skippedDuplicates).toBe(8);
      const lead = await engA.getLead(a1.leadIds[0]);
      expect(lead?.email).toBe('hi@s01.example');
      expect(new Set(a1.leadIds).size).toBe(8);
    } finally { await db.close(); }
  });

  it('a later search with new companies adds only the new ones', async () => {
    const { db, engA, kit, searchId } = await setup(SPECS.slice(0, 4));
    try {
      await kit.run('add_prospects', { searchId });
      const kit2 = kitFor(db, WS, engA, [...SPECS.slice(2, 4), ...SPECS.slice(4)]);
      const s2 = await kit2.modelOut('find_prospects', { query: 'more', location: 'Gurgaon', count: 20 });
      expect(s2.duplicateCount).toBe(2);
      const a2 = await kit2.run('add_prospects', { searchId: s2.searchId });
      expect(a2.added).toBe(4);
    } finally { await db.close(); }
  });

  it('even when both searches were run before either was added', async () => {
    const { db, kit, searchId } = await setup(SPECS.slice(0, 3));
    try {
      const s2 = await kit.modelOut('find_prospects', { query: 'again', location: 'Delhi', count: 20 });
      expect(s2.duplicateCount).toBe(0);
      await kit.run('add_prospects', { searchId });
      const a2 = await kit.run('add_prospects', { searchId: s2.searchId });
      expect(a2.added).toBe(0);
      expect(a2.skippedDuplicates).toBe(3);
    } finally { await db.close(); }
  });
});

describe('no double listing backstop', () => {
  const card = (): Block => ({
    v: 1, type: 'prospect_review', id: 's1', searchId: 's1', query: 'q', location: 'Delhi', status: 'open', source: 'fake', totalFound: 3, matchedCount: 3, selectedCount: 3, maybeCount: 1, duplicateCount: 2,
    samples: ['Alpha Studio', 'Beta Works', 'Gamma Plans'].map((name, i) => ({ id: `c${i}`, name, area: null, website: null, phone: null, email: null, match: 'yes', confidence: 'high', matchReason: 'x', channels: [] })),
    channels: { whatsapp: 2, call: 3, email: 1, isHeuristic: true }, estimatedCostInr: 1, remainingDailySearches: 1, remainingDailyAdds: 1, dndHeadsUp: 'x',
  } as any);
  const run = async (events: AssistantEvent[]) => {
    const out: AssistantEvent[] = [];
    for await (const e of dedupeProspectText((async function* () { yield* events; })())) out.push(e);
    return out;
  };
  const textOf = (evs: AssistantEvent[]) => evs.map((e) => (e.type === 'text_delta' ? e.text : '')).join('');
  const words = (t: string): AssistantEvent[] => (t.match(/\S+\s*/g) ?? []).map((w) => ({ type: 'text_delta', text: w }) as AssistantEvent);
  const fin = { type: 'finish', reason: 'stop', steps: 1 } as AssistantEvent;

  it('replaces a text that names two or more companies with a summary from the card counts', async () => {
    const out = await run([{ type: 'block', block: card() } as AssistantEvent, ...words('I found Alpha Studio, beta works and Gamma Plans in Delhi. Want to add them?'), fin]);
    const t = textOf(out);
    expect(t).not.toMatch(/alpha|beta|gamma/i);
    expect(t).toMatch(/3 businesses/);
    expect(t).toMatch(/2 can be tried on WhatsApp/);
    expect(t).toMatch(/2 already in your people/);
    expect(out.at(-1)!.type).toBe('finish');
  });

  it('keeps a text that names at most one company, or that comes before the card', async () => {
    const ok = 'Found 3 firms. Alpha Studio looks strongest; want me to add them?';
    expect(textOf(await run([{ type: 'block', block: card() } as AssistantEvent, ...words(ok), fin]))).toBe(ok);
    const before = 'Alpha Studio and Beta Works are the idea. ';
    expect(textOf(await run([...words(before), { type: 'block', block: card() } as AssistantEvent, fin]))).toBe(before);
  });

  it('counts whole company names only', () => {
    expect(companiesNamed('Alpha Studio and Gamma Plans', card() as any)).toBe(2);
    expect(companiesNamed('studio and plans', card() as any)).toBe(0);
  });

  it('does not touch turns without a prospect card', async () => {
    const t = 'Alpha Studio and Beta Works are fine.';
    expect(textOf(await run([...words(t), fin]))).toBe(t);
  });
});

describe('contactability still honest', () => {
  it('an email only exists when it was found on the website', () => {
    expect(assessCandidateContactability({ phone: '+919000000001' }).email).toBe(false);
    expect(assessCandidateContactability({ phone: null }, { websiteEmail: 'a@b.example' }).emailAddress).toBe('a@b.example');
  });
});
