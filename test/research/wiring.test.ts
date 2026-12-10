/** Task 8: the research service wired into the server, used by an agent, and the 30-day purge of saved copies. PGlite, no network. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { noteLlmUsage } from '../../src/credits/context.js';
import { creditsView } from '../../src/credits/view.js';
import { drainMetering, grant } from '../../src/credits/service.js';
import { openDb, type Db } from '../../src/db.js';
import type { LLM, LLMRequest, LLMResponse } from '../../src/llm/types.js';
import { buildApp, type App } from '../../src/server.js';
import { ResearchStore } from '../../src/research/toolkit/store.js';
import { buildResearchServices, purgeResearchSaved } from '../../src/research/toolkit/wire.js';
import { scoped } from '../../src/tenancy/scope.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const KEY_HEX = 'ab'.repeat(32);
const BASE = { DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', PUBLIC_URL: 'http://127.0.0.1', SETTINGS_ENCRYPTION_KEY: KEY_HEX };
const DAY = 86_400_000;
const NOW = new Date('2026-12-06T10:00:00.000Z');

/** A fake grounded model: answers every search with two cited sources and reports its token use like the real client. */
function groundedLlm(): LLM & { calls: LLMRequest[] } {
  const calls: LLMRequest[] = [];
  return {
    calls,
    async generate(req: LLMRequest): Promise<LLMResponse> {
      calls.push(req);
      noteLlmUsage('gemini-flash', 500, 50);
      return {
        text: 'Orra Gems is a jeweller in Mumbai. Kalyan Jewels has many stores.',
        toolCalls: [],
        citations: [{ url: 'https://orra.example/about', title: 'Orra Gems' }, { url: 'https://kalyan.example/', title: 'Kalyan Jewels' }],
      };
    },
  };
}

async function world(ids = ['ws_a', 'ws_b']): Promise<Db> {
  const db = await openDb();
  for (const id of ids) await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ($1, $1, $1) ON CONFLICT DO NOTHING`, [id]);
  return db;
}

let app: App | undefined;
afterEach(async () => { await app?.close(); app = undefined; });

describe('research wiring', () => {
  it("the server's assistant services include a research factory when a model is configured and none when it is not", async () => {
    app = await buildApp({ ...BASE, GEMINI_API_KEY: 'not-a-real-key' });
    expect(app.assistantServices.research).toBeDefined();
    expect(typeof app.assistantServices.research!.create).toBe('function');
    const svc = app.assistantServices.research!.create('default');
    expect(typeof svc.startTask).toBe('function');
    await app.close(); app = undefined;

    app = await buildApp({ ...BASE });
    expect(app.assistantServices.research).toBeUndefined();
  });

  it('buildResearchServices returns nothing without a model', () => {
    expect(buildResearchServices({ db: {} as Db, llm: undefined })).toBeUndefined();
  });

  it('an agent-side caller can use the same ResearchService object', async () => {
    const db = await world();
    await db.query(`INSERT INTO agents (workspace_id, id, name) VALUES ('ws_a', 'ag_scout', 'Brand scout')`);
    await grant(db, 'ws_a', { source: 'manual', credits: 1000, reason: 'test', at: NOW });
    const llm = groundedLlm();
    const factory = buildResearchServices({ db, llm, now: () => NOW })!;
    expect(factory).toBeDefined();

    // a fake sub-agent: the same factory the assistant uses, with its own agent id
    const svc = factory.create('ws_a', { agentId: 'ag_scout' });
    const { taskId, estimateCredits } = await svc.startTask({ goal: 'find jewellery brands in India', searches: 2, pages: 2 });
    expect(estimateCredits).toBe(2 * 15 + 2 * 1);
    const { results, cached } = await svc.search(taskId, 'jewellery brands india');
    expect(cached).toBe(false);
    expect(results.map((r) => r.url)).toEqual(['https://orra.example/about', 'https://kalyan.example/']);
    expect(llm.calls[0]!.grounding).toBe(true);
    const s = await svc.summary(taskId);
    expect(s).toMatchObject({ searches: 1, pages: 0, creditsUsed: 15 });

    await drainMetering();
    const view = await creditsView(db, 'ws_a', { days: 30, now: NOW });
    const scout = view.agents.find((a) => a.name === 'Brand scout');
    expect(scout).toBeDefined();
    expect(scout!.credits).toBeGreaterThanOrEqual(15);
    expect(view.items.find((i) => i.sku === 'research.search')).toMatchObject({ count: 1, paidBy: 'credits' });
    // nothing shows in the other business
    const other = await creditsView(db, 'ws_b', { days: 30, now: NOW });
    expect(other.agents).toEqual([]);
    expect(other.items).toEqual([]);
    await db.close();
  });

  it('the purge removes copies older than 30 days for every workspace and keeps newer ones and other tables', async () => {
    const db = await world(['ws_a', 'ws_b', 'ws_c']);
    for (const ws of ['ws_a', 'ws_b', 'ws_c']) {
      const store = new ResearchStore(db, ws);
      await store.putPage({ url: 'https://old.example/', title: 'Old', text: 'old', links: [], fetchedAt: '' }, new Date(NOW.getTime() - 31 * DAY));
      await store.putSearch('old query', [], new Date(NOW.getTime() - 40 * DAY));
      await store.putPage({ url: 'https://new.example/', title: 'New', text: 'new', links: [], fetchedAt: '' }, new Date(NOW.getTime() - 29 * DAY));
      await store.createTask({ goal: 'old task', approvedCredits: 10, maxSearches: 1, maxPages: 1 });
    }
    const removed = await purgeResearchSaved(db, NOW);
    expect(removed).toBe(6);
    for (const ws of ['ws_a', 'ws_b', 'ws_c']) {
      const keys = (await scoped(db, ws).query<{ key: string }>(`SELECT key FROM research_saved WHERE workspace_id = $WS ORDER BY key`)).map((r) => r.key);
      expect(keys).toEqual(['https://new.example/']);
      expect((await scoped(db, ws).query(`SELECT id FROM research_tasks WHERE workspace_id = $WS`)).length).toBe(1);
    }
    await db.close();
  });

  it('purge never crosses workspaces', async () => {
    const db = await world();
    const a = new ResearchStore(db, 'ws_a');
    const b = new ResearchStore(db, 'ws_b');
    // ws_a: one old, one new; ws_b: the same address, only a new copy, and its own old search
    await a.putPage({ url: 'https://same.example/', title: 'A', text: 'a', links: [], fetchedAt: '' }, new Date(NOW.getTime() - 35 * DAY));
    await a.putSearch('a fresh', [], new Date(NOW.getTime() - 1 * DAY));
    await b.putPage({ url: 'https://same.example/', title: 'B', text: 'b', links: [], fetchedAt: '' }, new Date(NOW.getTime() - 2 * DAY));
    await b.putSearch('b stale', [], new Date(NOW.getTime() - 60 * DAY));
    expect(await purgeResearchSaved(db, NOW)).toBe(2);
    const left = await db.query<{ workspace_id: string; key: string }>(`SELECT workspace_id, key FROM research_saved ORDER BY workspace_id, key`);
    expect(left).toEqual([{ workspace_id: 'ws_a', key: 'a fresh' }, { workspace_id: 'ws_b', key: 'https://same.example/' }]);
    await db.close();
  });
});
