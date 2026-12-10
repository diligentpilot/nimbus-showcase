import { describe, expect, it } from 'vitest';
import { Readable } from 'node:stream';
import { noteLlmUsage } from '../../src/credits/context.js';
import { drainMetering, grant } from '../../src/credits/service.js';
import { openDb, type Db } from '../../src/db.js';
import type { LLM, LLMRequest, LLMResponse } from '../../src/llm/types.js';
import type { Lookup, Transport } from '../../src/research/fetch.js';
import { SearchProviderError, type SearchResult } from '../../src/research/toolkit/provider.js';
import { createResearchService } from '../../src/research/toolkit/service.js';
import { ResearchStore } from '../../src/research/toolkit/store.js';
import { ResearchStopped } from '../../src/research/toolkit/types.js';
import { scoped } from '../../src/tenancy/scope.js';
import { FakeSearchProvider } from './fake-provider.js';

const pub: Lookup = async () => ['93.184.216.34'];
interface Route { status?: number; body?: string; type?: string; headers?: Record<string, string> }
function transportFor(routes: Record<string, Route>, log: string[] = []): Transport {
  return async (url) => {
    log.push(url.toString());
    const r = routes[url.toString()];
    if (!r) return { status: 404, headers: { 'content-type': 'text/html' }, body: Readable.from([]), destroy() {} };
    const body = Readable.from([Buffer.from(r.body ?? '')]);
    return { status: r.status ?? 200, headers: { 'content-type': r.type ?? 'text/html; charset=utf-8', ...r.headers }, body, destroy: () => body.destroy() };
  };
}
const html = (title: string, text: string) => `<html><head><title>${title}</title></head><body><p>${text}</p></body></html>`;
const ROUTES: Record<string, Route> = {
  'https://list.example/members': { body: html('Members', 'Our members include Orra Gems and Kalyan Jewels.') },
  'https://list.example/more': { body: html('More', 'Also Tanishq Stores.') },
  'https://list.example/a': { body: html('A', 'Page A text here.') },
  'https://list.example/b': { body: html('B', 'Page B text here.') },
  'https://list.example/c': { body: html('C', 'Page C text here.') },
  'https://list.example/d': { body: html('D', 'Page D text here.') },
  'https://list.example/e': { body: html('E', 'Page E text here.') },
  'https://list.example/f': { body: html('F', 'Page F text here.') },
  'https://list.example/g': { body: html('G', 'Page G text here.') },
  'https://list.example/old': { status: 301, headers: { location: 'https://list.example/new' } },
  'https://list.example/new': { body: html('New', 'The new home of the list.') },
  'https://list.example/orra': { body: html('O', 'Orra Gems is a member.') },
  'https://list.example/kalyan': { body: html('K', 'Kalyan Jewels is a member.') },
  'https://list.example/feed.xml': {
    type: 'application/rss+xml',
    body: '<rss><channel><item><title>Orra opens store</title><link>https://list.example/news/1</link><description>New store.</description></item></channel></rss>',
  },
};

/** A fake model that reports its token use the way the real clients do, and returns the given items. */
function fakeLlm(items: unknown, o: { usage?: boolean } = {}): LLM & { calls: number } {
  const llm = {
    calls: 0,
    async generate(_req: LLMRequest): Promise<LLMResponse> {
      llm.calls += 1;
      if (o.usage !== false) noteLlmUsage('gemini-flash', 1000, 100);
      return { text: JSON.stringify({ items }), toolCalls: [] };
    },
  };
  return llm;
}

const results = (n: string): SearchResult[] => [{ title: `${n} result`, url: `https://list.example/${n}`, snippet: `About ${n}.` }];
const T0 = new Date('2026-12-06T10:00:00.000Z');
const H = 3600_000;

async function world() {
  const db = await openDb();
  for (const id of ['ws_a', 'ws_b']) await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ($1, $1, $1) ON CONFLICT DO NOTHING`, [id]);
  return db;
}
const events = (db: Db, ws: string) => scoped(db, ws).query<any>(`SELECT * FROM usage_events WHERE workspace_id = $WS ORDER BY occurred_at, sku`);
/** Credits charged in the ledger for this workspace. */
const ledgerCredits = async (db: Db, ws: string) =>
  -Number((await scoped(db, ws).query<any>(`SELECT coalesce(sum(millicredits), 0) AS mc FROM credit_ledger WHERE workspace_id = $WS AND kind = 'charge'`))[0].mc) / 1000;
const saved = (db: Db, ws: string) => scoped(db, ws).query<any>(`SELECT kind, key, body FROM research_saved WHERE workspace_id = $WS ORDER BY kind, key`);

function make(db: Db, ws: string, o: { provider?: FakeSearchProvider; llm?: LLM; log?: string[]; clock?: { t: Date }; payer?: 'platform' | 'internal'; agentId?: string } = {}) {
  const provider = o.provider ?? new FakeSearchProvider((q) => results(q.replace(/\W+/g, '-')));
  const clock = o.clock ?? { t: T0 };
  const svc = createResearchService({
    db, workspaceId: ws, llm: o.llm ?? fakeLlm([]), provider,
    fetchDeps: { lookup: pub, transport: transportFor(ROUTES, o.log ?? []) }, now: () => clock.t,
    ...(o.payer ? { payer: o.payer } : {}), ...(o.agentId ? { agentId: o.agentId } : {}),
  });
  return { svc, provider, clock };
}

async function stopped(p: Promise<unknown>): Promise<ResearchStopped> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(ResearchStopped); return e as ResearchStopped; }
  throw new Error('expected the research to stop');
}

describe('research service', () => {
  it('a search is charged once and the same search again within 24h is served from the saved copy and not charged', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 100, reason: 'test' });
    const { svc, provider, clock } = make(db, 'ws_a');
    const { taskId } = await svc.startTask({ goal: 'jewellery brands' });
    const first = await svc.search(taskId, 'Gold shops', { place: 'Pune' });
    expect(first).toEqual({ results: results('Gold-shops'), cached: false });
    clock.t = new Date(T0.getTime() + 23 * H);
    const again = await svc.search(taskId, '  gold SHOPS ', { place: 'Pune' });
    expect(again).toEqual({ results: results('Gold-shops'), cached: true });
    expect(provider.calls).toHaveLength(1);
    // A different place is a different search.
    expect((await svc.search(taskId, 'Gold shops', { place: 'Delhi' })).cached).toBe(false);
    await drainMetering();
    const got = await events(db, 'ws_a');
    expect(got.map((e) => [e.sku, Number(e.quantity), Number(e.millicredits), e.payer, e.source_type])).toEqual([
      ['research.search', 1, 15000, 'platform', 'research'], ['research.search', 1, 15000, 'platform', 'research'],
    ]);
    expect(await svc.summary(taskId)).toEqual({ searches: 2, pages: 0, creditsUsed: 30, list: [] });
    await db.close();
  });

  it('an empty search result is charged and saved, so the same search within 24h makes one provider call', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 100, reason: 'test' });
    const { svc, provider } = make(db, 'ws_a', { provider: new FakeSearchProvider({}) });
    const { taskId } = await svc.startTask({ goal: 'g' });
    expect(await svc.search(taskId, 'nothing here')).toEqual({ results: [], cached: false });
    expect(await svc.search(taskId, 'nothing here')).toEqual({ results: [], cached: true });
    expect(provider.calls).toHaveLength(1);
    expect((await saved(db, 'ws_a')).map((r) => [r.kind, r.key, r.body])).toEqual([['search', 'nothing here', []]]);
    await drainMetering();
    expect(await events(db, 'ws_a')).toHaveLength(1); // the same search in the same task is one charge
    expect(await svc.summary(taskId)).toEqual({ searches: 1, pages: 0, creditsUsed: 15, list: [] }); // the task counts what was charged
    await db.close();
  });

  it('replaying the same call with the same task id after a simulated restart creates one usage record', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 100, reason: 'test' });
    const first = make(db, 'ws_a');
    const { taskId } = await first.svc.startTask({ goal: 'g' });
    await first.svc.search(taskId, 'gold shops');
    await first.svc.readPage(taskId, 'https://list.example/a');
    // Restart: a new service on the same database, after the saved copies have expired, so the work is really redone.
    const later = { t: new Date(T0.getTime() + 8 * 24 * H) };
    const second = make(db, 'ws_a', { clock: later });
    await second.svc.search(taskId, 'gold shops');
    await second.svc.readPage(taskId, 'https://list.example/a#top');
    expect(second.provider.calls).toHaveLength(1);
    await drainMetering();
    const got = await events(db, 'ws_a');
    expect(got.map((e) => e.sku).sort()).toEqual(['research.page', 'research.search']);
    expect(got.every((e) => e.source_ref.startsWith(`${taskId}:`))).toBe(true);
    // The redone work counts as attempts (so caps still bound a loop), but credits used stay equal to what was charged.
    expect(await second.svc.summary(taskId)).toMatchObject({ searches: 2, pages: 2, creditsUsed: 16 });
    expect(await ledgerCredits(db, 'ws_a')).toBe(16);
    await db.close();
  });

  it('a page read is charged 1 credit, a cached read nothing', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 100, reason: 'test' });
    const log: string[] = [];
    const { svc } = make(db, 'ws_a', { log });
    const { taskId } = await svc.startTask({ goal: 'g' });
    const first = await svc.readPage(taskId, 'https://list.example/members');
    expect(first.cached).toBe(false);
    expect(first.page.text).toContain('Orra Gems');
    const fetches = log.length;
    const again = await svc.readPage(taskId, 'https://list.example/members#section');
    expect(again.cached).toBe(true);
    expect(again.page.text).toBe(first.page.text);
    expect(log.length).toBe(fetches);
    await drainMetering();
    expect((await events(db, 'ws_a')).map((e) => [e.sku, Number(e.millicredits)])).toEqual([['research.page', 1000]]);
    expect(await svc.summary(taskId)).toMatchObject({ searches: 0, pages: 1, creditsUsed: 1 });
    await db.close();
  });

  it('a feed read is charged as one page read', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 100, reason: 'test' });
    const { svc } = make(db, 'ws_a');
    const { taskId } = await svc.startTask({ goal: 'g' });
    const { items } = await svc.readFeed(taskId, 'https://list.example/feed.xml');
    expect(items.map((i) => i.title)).toEqual(['Orra opens store']);
    await drainMetering();
    expect((await events(db, 'ws_a')).map((e) => [e.sku, Number(e.millicredits)])).toEqual([['research.page', 1000]]);
    expect(await svc.summary(taskId)).toMatchObject({ pages: 1, creditsUsed: 1 });
    await db.close();
  });

  it('a feed read repeated within 24h makes one fetch and is charged once', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 100, reason: 'test' });
    const log: string[] = [];
    const { svc, clock } = make(db, 'ws_a', { log });
    const { taskId } = await svc.startTask({ goal: 'g' });
    const first = await svc.readFeed(taskId, 'https://list.example/feed.xml');
    clock.t = new Date(T0.getTime() + 23 * H);
    expect(await svc.readFeed(taskId, 'https://list.example/feed.xml#latest')).toEqual(first);
    expect(log.filter((l) => l === 'https://list.example/feed.xml')).toHaveLength(1);
    // The feed copy cannot be reached as a page.
    await expect(svc.readPage(taskId, 'feed:https://list.example/feed.xml')).rejects.toThrow('That is not a web address.');
    clock.t = new Date(T0.getTime() + 25 * H); // feeds change: the copy is kept for 24h only
    await svc.readFeed(taskId, 'https://list.example/feed.xml');
    expect(log.filter((l) => l === 'https://list.example/feed.xml')).toHaveLength(2);
    await drainMetering();
    // The read after 24h is real work (counted as an attempt) but the same feed in the same task is charged once.
    expect((await events(db, 'ws_a')).map((e) => e.sku)).toEqual(['research.page']);
    expect(await svc.summary(taskId)).toMatchObject({ searches: 0, pages: 2, creditsUsed: 1 });
    expect(await ledgerCredits(db, 'ws_a')).toBe(1);
    await db.close();
  });

  it('at zero balance a repeat whose copy has expired is refused with reason balance', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 15, reason: 'test' });
    const { svc, provider, clock } = make(db, 'ws_a');
    const { taskId } = await svc.startTask({ goal: 'g' });
    await svc.search(taskId, 'gold');
    clock.t = new Date(T0.getTime() + 25 * H);
    expect((await stopped(svc.search(taskId, 'gold'))).reason).toBe('balance');
    expect(provider.calls).toHaveLength(1);
    await drainMetering();
    expect(await svc.summary(taskId)).toMatchObject({ searches: 1, creditsUsed: 15 });
    expect(await ledgerCredits(db, 'ws_a')).toBe(15);
    await db.close();
  });

  it('a loop of repeats with no saved copy reaches the caps and stops', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 1000, reason: 'test' });
    for (const [kind, id] of [['caps', undefined], ['quick_limit', 'quick:conv_9:1']] as const) {
      const { svc, provider, clock } = make(db, 'ws_a', { provider: new FakeSearchProvider({}) });
      const taskId = id ?? (await svc.startTask({ goal: 'g', searches: 3 })).taskId;
      let t = T0.getTime();
      // Saved copies are shared by the workspace's tasks, so each pass uses its own words.
      const loop = async () => { t += 25 * H; clock.t = new Date(t); return svc.search(taskId, `same thing ${kind}`); };
      for (let i = 0; i < 3; i++) await loop();
      expect((await stopped(loop())).reason).toBe(kind);
      expect(provider.calls).toHaveLength(3);
      expect(await svc.summary(taskId)).toMatchObject({ searches: 3, creditsUsed: 15 }); // three attempts, one charge
    }
    await drainMetering();
    expect(await ledgerCredits(db, 'ws_a')).toBe(30);
    await db.close();
  });

  it('a finished task is refused, its summary still shows', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 100, reason: 'test' });
    const { svc, provider } = make(db, 'ws_a');
    const { taskId } = await svc.startTask({ goal: 'g' });
    await svc.search(taskId, 'gold');
    await new ResearchStore(db, 'ws_a').closeTask(taskId);
    const done = 'That research task has finished.';
    await expect(svc.search(taskId, 'silver')).rejects.toThrow(done);
    await expect(svc.readPage(taskId, 'https://list.example/a')).rejects.toThrow(done);
    await expect(svc.readFeed(taskId, 'https://list.example/feed.xml')).rejects.toThrow(done);
    await expect(svc.extractList(taskId, { page: { url: 'https://list.example/a', title: '', text: 'x', links: [], fetchedAt: T0.toISOString() }, what: 'x' })).rejects.toThrow(done);
    expect(provider.calls).toHaveLength(1);
    expect(await svc.summary(taskId)).toMatchObject({ searches: 1, creditsUsed: 15 });
    // Closing is scoped: another workspace cannot close it.
    await grant(db, 'ws_b', { source: 'manual', credits: 100, reason: 'test' });
    const b = make(db, 'ws_b');
    const tb = (await b.svc.startTask({ goal: 'g' })).taskId;
    await new ResearchStore(db, 'ws_a').closeTask(tb);
    expect((await b.svc.search(tb, 'gold')).cached).toBe(false);
    await db.close();
  });

  it('a page that redirects is saved under the address asked for too', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 100, reason: 'test' });
    const log: string[] = [];
    const { svc } = make(db, 'ws_a', { log });
    const { taskId } = await svc.startTask({ goal: 'g' });
    const first = await svc.readPage(taskId, 'https://list.example/old');
    expect(first.page.url).toBe('https://list.example/new');
    const fetches = log.length;
    const again = await svc.readPage(taskId, 'https://list.example/old');
    expect(again.cached).toBe(true);
    expect(again.page.text).toBe(first.page.text);
    expect((await svc.readPage(taskId, 'https://list.example/new')).cached).toBe(true);
    expect(log.length).toBe(fetches);
    expect(await svc.summary(taskId)).toMatchObject({ pages: 1, creditsUsed: 1 });
    await db.close();
  });

  it('two extractList calls at once on one task both keep their items', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 100, reason: 'test' });
    // Both model calls answer at the same moment, so the two merges really overlap.
    let arrived = 0; let release!: () => void;
    const both = new Promise<void>((r) => { release = r; });
    const llm: LLM = {
      async generate(req: LLMRequest): Promise<LLMResponse> {
        const text = req.messages.map((m) => m.content).join('\n');
        const name = text.includes('Orra Gems') ? 'Orra Gems' : 'Kalyan Jewels';
        if (++arrived === 2) release();
        await both;
        return { text: JSON.stringify({ items: [{ name, quote: `${name} is a member` }] }), toolCalls: [] };
      },
    };
    const { svc } = make(db, 'ws_a', { llm });
    const { taskId } = await svc.startTask({ goal: 'g' });
    const p1 = (await svc.readPage(taskId, 'https://list.example/orra')).page;
    const p2 = (await svc.readPage(taskId, 'https://list.example/kalyan')).page;
    await Promise.all([svc.extractList(taskId, { page: p1, what: 'brands' }), svc.extractList(taskId, { page: p2, what: 'brands' })]);
    expect((await svc.summary(taskId)).list.map((e) => e.name).sort()).toEqual(['Kalyan Jewels', 'Orra Gems']);
    await db.close();
  });

  it('a task stops at its search cap and its page cap with reason caps', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 1000, reason: 'test' });
    const { svc, provider } = make(db, 'ws_a');
    const { taskId, estimateCredits } = await svc.startTask({ goal: 'g', searches: 2, pages: 1 });
    expect(estimateCredits).toBe(31);
    await svc.search(taskId, 'one');
    await svc.search(taskId, 'two');
    const s = await stopped(svc.search(taskId, 'three'));
    expect(s.reason).toBe('caps');
    expect(s.message).toBe('This research reached its limit of 2 searches and 1 pages.');
    expect(provider.calls).toHaveLength(2);
    // A saved search is still a search: the cap comes first.
    expect((await stopped(svc.search(taskId, 'one'))).reason).toBe('caps');
    await svc.readPage(taskId, 'https://list.example/a');
    expect((await stopped(svc.readPage(taskId, 'https://list.example/b'))).reason).toBe('caps');
    expect((await stopped(svc.readFeed(taskId, 'https://list.example/feed.xml'))).reason).toBe('caps');
    await drainMetering();
    expect(await events(db, 'ws_a')).toHaveLength(3);
    expect(await svc.summary(taskId)).toMatchObject({ searches: 2, pages: 1, creditsUsed: 31 });
    await db.close();
  });

  it('a task stops when it has used up the amount the owner approved, with reason task_budget', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 1000, reason: 'test' });
    const taskId = await new ResearchStore(db, 'ws_a').createTask({ goal: 'g', approvedCredits: 16, maxSearches: 10, maxPages: 10 });
    const { svc, provider } = make(db, 'ws_a');
    await svc.search(taskId, 'one');
    const s = await stopped(svc.search(taskId, 'two'));
    expect(s.reason).toBe('task_budget');
    expect(s.message).toBe('This research used up the amount you approved.');
    expect(provider.calls).toHaveLength(1);
    await svc.readPage(taskId, 'https://list.example/a'); // 15 + 1 = 16 still fits
    expect((await stopped(svc.readPage(taskId, 'https://list.example/b'))).reason).toBe('task_budget');
    await db.close();
  });

  it('quick lookups stop after 3 searches and 6 pages with reason quick_limit', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 1000, reason: 'test' });
    const { svc, provider } = make(db, 'ws_a');
    const q = 'quick:conv_1:4';
    for (const s of ['a', 'b', 'c']) expect((await svc.search(q, s)).cached).toBe(false);
    const s = await stopped(svc.search(q, 'd'));
    expect(s.reason).toBe('quick_limit');
    expect(s.message).toBe("That was a quick lookup. For more, I'll plan a research task and ask you first.");
    for (const p of ['a', 'b', 'c', 'd', 'e', 'f']) await svc.readPage(q, `https://list.example/${p}`);
    expect((await stopped(svc.readPage(q, 'https://list.example/g'))).reason).toBe('quick_limit');
    expect(provider.calls).toHaveLength(3);
    expect(await svc.summary(q)).toMatchObject({ searches: 3, pages: 6, creditsUsed: 51 });
    // Another turn is a fresh quick lookup.
    expect((await svc.search('quick:conv_1:5', 'd')).cached).toBe(false);
    await db.close();
  });

  it('at zero balance the current step completes and the next throws reason balance, partial list is kept', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 17, reason: 'test' }); // exactly one search and two pages
    const log: string[] = [];
    const llm = fakeLlm([{ name: 'Orra Gems', quote: 'Our members include Orra Gems' }], { usage: false });
    const { svc, provider } = make(db, 'ws_a', { llm, log });
    const { taskId } = await svc.startTask({ goal: 'jewellery brands' });
    await svc.search(taskId, 'jewellery associations');
    const { page } = await svc.readPage(taskId, 'https://list.example/members');
    const list = await svc.extractList(taskId, { page, what: 'jewellery brands' }); // 1 credit left: the model may run
    expect(list.map((e) => e.name)).toEqual(['Orra Gems']);
    await svc.readPage(taskId, 'https://list.example/more'); // the last credit
    const fetches = log.length;

    const s = await stopped(svc.readPage(taskId, 'https://list.example/a'));
    expect(s.reason).toBe('balance');
    expect(s.message).toBe("Research paused: you have 0 credits left and this step needs about 1. Add credits and I'll carry on.");
    expect((await stopped(svc.search(taskId, 'more jewellers'))).message)
      .toBe("Research paused: you have 0 credits left and this step needs about 15. Add credits and I'll carry on.");
    // Picking out a list is a model call: at zero balance it stops too, before the model runs.
    const calls = llm.calls;
    expect((await stopped(svc.extractList(taskId, { page, what: 'jewellery brands' }))).reason).toBe('balance');
    expect(llm.calls).toBe(calls);
    expect(log.length).toBe(fetches);
    expect(provider.calls).toHaveLength(1);
    // A saved copy is still free at zero balance.
    expect((await svc.readPage(taskId, 'https://list.example/members')).cached).toBe(true);
    await drainMetering();
    expect(await events(db, 'ws_a')).toHaveLength(3);
    const sum = await svc.summary(taskId);
    expect(sum).toMatchObject({ searches: 1, pages: 2, creditsUsed: 17 });
    expect(sum.list.map((e) => e.name)).toEqual(['Orra Gems']);
    await db.close();
  });

  it('starting a task never blocks for a low balance and reports the balance', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 40, reason: 'test' });
    const { svc } = make(db, 'ws_a');
    const t = await svc.startTask({ goal: 'big list' });
    expect(t).toMatchObject({ estimateCredits: 60 * 15 + 150, balance: 40 });
    expect(typeof t.taskId).toBe('string');
    await db.close();
  });

  it('a provider error is not charged', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 100, reason: 'test' });
    const { svc } = make(db, 'ws_a', { provider: new FakeSearchProvider({}, new SearchProviderError('quota')) });
    const { taskId } = await svc.startTask({ goal: 'g' });
    await expect(svc.search(taskId, 'gold')).rejects.toThrow('Search is busy right now, try again in a little while.');
    await expect(svc.search(taskId, 'gold')).rejects.toBeInstanceOf(SearchProviderError);
    await expect(svc.readPage(taskId, 'https://list.example/missing')).rejects.toThrow();
    await expect(svc.readPage(taskId, 'http://localhost/admin')).rejects.toThrow();
    await drainMetering();
    expect(await events(db, 'ws_a')).toEqual([]);
    expect(await saved(db, 'ws_a')).toEqual([]);
    expect(await svc.summary(taskId)).toEqual({ searches: 0, pages: 0, creditsUsed: 0, list: [] });
    await db.close();
  });

  it('two workspaces reading the same URL produce two charges and two separate saved copies', async () => {
    const db = await world();
    for (const ws of ['ws_a', 'ws_b']) await grant(db, ws, { source: 'manual', credits: 100, reason: 'test' });
    const log: string[] = [];
    const a = make(db, 'ws_a', { log });
    const b = make(db, 'ws_b', { log });
    const ta = (await a.svc.startTask({ goal: 'g' })).taskId;
    const tb = (await b.svc.startTask({ goal: 'g' })).taskId;
    expect((await a.svc.readPage(ta, 'https://list.example/members')).cached).toBe(false);
    expect((await b.svc.readPage(tb, 'https://list.example/members')).cached).toBe(false);
    expect(log.filter((l) => l === 'https://list.example/members')).toHaveLength(2);
    await drainMetering();
    for (const ws of ['ws_a', 'ws_b']) {
      expect((await events(db, ws)).map((e) => [e.sku, Number(e.millicredits)])).toEqual([['research.page', 1000]]);
      expect((await saved(db, ws)).map((r) => [r.kind, r.key])).toEqual([['page', 'https://list.example/members']]);
    }
    await db.close();
  });

  it("a task id from another workspace behaves as not found", async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 100, reason: 'test' });
    const a = make(db, 'ws_a');
    const b = make(db, 'ws_b');
    const ta = (await a.svc.startTask({ goal: 'g' })).taskId;
    await a.svc.search(ta, 'gold');
    const notFound = 'That research task was not found.';
    await expect(b.svc.summary(ta)).rejects.toThrow(notFound);
    await expect(b.svc.search(ta, 'gold')).rejects.toThrow(notFound);
    await expect(b.svc.readPage(ta, 'https://list.example/a')).rejects.toThrow(notFound);
    await expect(b.svc.readFeed(ta, 'https://list.example/feed.xml')).rejects.toThrow(notFound);
    await expect(b.svc.extractList(ta, { page: { url: 'https://list.example/a', title: '', text: 'x', links: [], fetchedAt: T0.toISOString() }, what: 'x' })).rejects.toThrow(notFound);
    await expect(a.svc.search('no-such-task', 'gold')).rejects.toThrow(notFound);
    expect(b.provider.calls).toEqual([]);
    await drainMetering();
    expect(await events(db, 'ws_b')).toEqual([]);
    expect(await a.svc.summary(ta)).toMatchObject({ searches: 1 });
    await db.close();
  });

  it('the default workspace and the internal payer record usage as not charged', async () => {
    const db = await world();
    const llm = fakeLlm([{ name: 'Orra Gems', quote: 'Our members include Orra Gems' }]);
    for (const [ws, payer] of [['default', undefined], ['ws_a', 'internal']] as const) {
      const { svc } = make(db, ws, { llm, ...(payer ? { payer } : {}) }); // no credits granted: free work is not blocked
      const { taskId } = await svc.startTask({ goal: 'g' });
      await svc.search(taskId, 'gold');
      const { page } = await svc.readPage(taskId, 'https://list.example/members');
      await svc.extractList(taskId, { page, what: 'brands' });
      await drainMetering();
      const got = await events(db, ws);
      expect(got.map((e) => e.sku).sort()).toEqual(['ai.llm', 'research.page', 'research.search']);
      expect(got.every((e) => e.payer === 'internal' && Number(e.millicredits) === 0)).toBe(true);
    }
    await db.close();
  });

  it('model reading cost is attributed to the workspace and, when given, the agent', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 1000, reason: 'test' });
    const llm = fakeLlm([{ name: 'Orra Gems', quote: 'Our members include Orra Gems' }]);
    const withAgent = make(db, 'ws_a', { llm, agentId: 'agent_research_1' });
    const plain = make(db, 'ws_a', { llm });
    const { taskId } = await withAgent.svc.startTask({ goal: 'g' });
    await withAgent.svc.search(taskId, 'gold');
    const { page } = await withAgent.svc.readPage(taskId, 'https://list.example/members');
    await withAgent.svc.extractList(taskId, { page, what: 'brands' });
    await plain.svc.extractList(taskId, { page, what: 'brands' });
    await drainMetering();
    const got = await events(db, 'ws_a');
    const ai = got.filter((e) => e.sku === 'ai.llm');
    expect(ai).toHaveLength(2);
    expect(ai.every((e) => e.payer === 'platform' && Number(e.millicredits) > 0 && Number(e.quantity) === 1100)).toBe(true);
    expect(ai.map((e) => e.agent_id).sort()).toEqual(['agent_research_1', null].sort());
    expect(got.filter((e) => e.sku !== 'ai.llm').every((e) => e.agent_id === 'agent_research_1')).toBe(true);
    expect(await events(db, 'ws_b')).toEqual([]);
    // Model tokens are not part of the task's search and page budget.
    expect(await withAgent.svc.summary(taskId)).toMatchObject({ creditsUsed: 16 });
    await db.close();
  });

  it('extractList merges into the saved list of the task', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 100, reason: 'test' });
    const { svc } = make(db, 'ws_a', { llm: fakeLlm([{ name: 'Orra Gems', quote: 'Orra Gems' }, { name: 'Kalyan Jewels', quote: 'Kalyan Jewels' }]) });
    const { taskId } = await svc.startTask({ goal: 'g' });
    const { page } = await svc.readPage(taskId, 'https://list.example/members');
    await svc.extractList(taskId, { page, what: 'brands' });
    const twice = await svc.extractList(taskId, { page, what: 'brands' });
    expect(twice.map((e) => [e.name, e.sources.length])).toEqual([['Orra Gems', 1], ['Kalyan Jewels', 1]]);
    expect((await svc.summary(taskId)).list).toEqual(twice);
    await db.close();
  });

  it('NUL characters in page text do not break saving', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 100, reason: 'test' });
    const svc = createResearchService({
      db, workspaceId: 'ws_a', llm: fakeLlm([]),
      provider: new FakeSearchProvider(() => [{ title: 'A\u0000B', url: 'https://list.example/a', snippet: 'x\u0000y' }]),
      fetchDeps: { lookup: pub, transport: transportFor({ 'https://list.example/nul': { body: html('Nul\u0000Title', 'Before\u0000after text.') } }) },
      now: () => T0,
    });
    const { taskId } = await svc.startTask({ goal: 'g' });
    const first = await svc.readPage(taskId, 'https://list.example/nul');
    expect(first.page.text).not.toContain('\u0000');
    const again = await svc.readPage(taskId, 'https://list.example/nul');
    expect(again.cached).toBe(true);
    expect(again.page.text).toContain('Before');
    expect((await svc.search(taskId, 'nul')).results[0].title).toBe('AB');
    expect((await svc.search(taskId, 'nul')).cached).toBe(true);
    await db.close();
  });

  it('invalid inputs to startTask are refused, large caps are clamped', async () => {
    const db = await world();
    const { svc } = make(db, 'ws_a');
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3' as unknown as number]) {
      await expect(svc.startTask({ goal: 'g', searches: bad })).rejects.toThrow();
      await expect(svc.startTask({ goal: 'g', pages: bad })).rejects.toThrow();
    }
    await expect(svc.startTask({ goal: '   ' })).rejects.toThrow();
    await expect(svc.startTask({ goal: 42 as unknown as string })).rejects.toThrow();
    expect((await svc.startTask({ goal: 'g', searches: 1000, pages: 9999 })).estimateCredits).toBe(200 * 15 + 500);
    expect((await svc.startTask({ goal: 'g', searches: 0, pages: 0 })).estimateCredits).toBe(15 + 1);
    expect(await scoped(db, 'ws_a').query(`SELECT 1 FROM research_tasks WHERE workspace_id = $WS`)).toHaveLength(2);
    await db.close();
  });
});
