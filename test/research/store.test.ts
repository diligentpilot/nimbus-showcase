import { describe, expect, it } from 'vitest';
import { openDb } from '../../src/db.js';
import { ResearchStore } from '../../src/research/toolkit/store.js';
import type { PageRead } from '../../src/research/toolkit/pages.js';
import type { ListEntry } from '../../src/research/toolkit/collect.js';

async function world() {
  const db = await openDb();
  for (const id of ['ws_a', 'ws_b']) await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ($1, $1, $1) ON CONFLICT DO NOTHING`, [id]);
  return { db, a: new ResearchStore(db, 'ws_a'), b: new ResearchStore(db, 'ws_b') };
}
const T0 = new Date('2026-12-01T00:00:00Z');
const after = (ms: number) => new Date(T0.getTime() + ms);
const H = 3600_000, D = 24 * H;
const page = (text: string): PageRead => ({ url: 'https://example.test/a#top', title: 't', text, links: [], fetchedAt: T0.toISOString() });
const task = { goal: 'find shops', approvedCredits: 100, maxSearches: 2, maxPages: 3 };

describe('research store', () => {
  it('a saved page is returned within 7 days and not after', async () => {
    const { a } = await world();
    await a.putPage(page('hello'), T0);
    expect((await a.getPage('https://example.test/a', after(7 * D - 1000)))?.text).toBe('hello');
    expect(await a.getPage('https://example.test/a#other', after(7 * D + 1000))).toBeNull();
  });

  it('a saved search is returned within 24 hours and not after', async () => {
    const { a } = await world();
    await a.putSearch('  Gold Shops ', [{ title: 'x', url: 'https://example.test', snippet: 's' }], T0);
    expect(await a.getSearch('gold shops', after(23 * H))).toHaveLength(1);
    expect(await a.getSearch('gold shops', after(25 * H))).toBeNull();
  });

  it('caps stored text and results', async () => {
    const { a } = await world();
    await a.putPage(page('x'.repeat(300000)), T0);
    expect((await a.getPage('https://example.test/a', T0))!.text).toHaveLength(200000);
    await a.putSearch('q', Array.from({ length: 30 }, (_, i) => ({ title: String(i), url: 'u', snippet: '' })), T0);
    expect(await a.getSearch('q', T0)).toHaveLength(20);
  });

  it('purge removes copies older than 30 days', async () => {
    const { a } = await world();
    await a.putPage(page('old'), T0);
    await a.putSearch('fresh', [], after(20 * D));
    expect(await a.purgeOlderThan(30, after(31 * D))).toBe(1);
    expect(await a.getSearch('fresh', after(20 * D))).toEqual([]);
    expect(await a.getPage('https://example.test/a', T0)).toBeNull();
  });

  it("workspace B cannot read workspace A's saved page, search or task", async () => {
    const { a, b } = await world();
    await a.putPage(page('A body'), T0);
    await b.putPage(page('B body'), T0);
    await a.putSearch('same', [{ title: 'A', url: 'u', snippet: '' }], T0);
    await b.putSearch('same', [{ title: 'B', url: 'u', snippet: '' }], T0);
    expect((await a.getPage('https://example.test/a', T0))!.text).toBe('A body');
    expect((await b.getPage('https://example.test/a', T0))!.text).toBe('B body');
    expect((await a.getSearch('same', T0))![0]!.title).toBe('A');
    expect((await b.getSearch('same', T0))![0]!.title).toBe('B');
    const id = await a.createTask(task);
    expect(await b.getTask(id)).toBeNull();
    expect(await b.addSpend(id, { searches: 1 })).toBe(false);
    await b.saveList(id, [{ key: 'k', name: 'n', sources: [] }]);
    expect((await a.getTask(id))!.list).toEqual([]);
    expect(await b.purgeOlderThan(0, after(D))).toBe(1 * 2); // only B's own two copies
    expect(await a.getSearch('same', T0)).toHaveLength(1);
  });

  it('addSpend adds up and cannot make a task exceed its caps in one update', async () => {
    const { a } = await world();
    const id = await a.createTask(task);
    expect(await a.addSpend(id, { searches: 1, credits: 15 })).toBe(true);
    expect(await a.addSpend(id, { searches: 1, pages: 2, credits: 17 })).toBe(true);
    expect(await a.addSpend(id, { searches: 1, credits: 15 })).toBe(false);
    expect(await a.addSpend(id, { pages: 2 })).toBe(false);
    const t = (await a.getTask(id))!;
    expect([t.searches, t.pages, t.spentCredits]).toEqual([2, 2, 32]);
    const id2 = await a.createTask(task);
    const results = await Promise.all([1, 2, 3, 4].map(() => a.addSpend(id2, { searches: 1 })));
    expect(results.filter(Boolean)).toHaveLength(2);
    expect((await a.getTask(id2))!.searches).toBe(2);
  });

  it('saveList round-trips', async () => {
    const { a } = await world();
    const id = await a.createTask(task);
    const list: ListEntry[] = [{ key: 'acme', name: 'Acme', site: 'acme.test', sources: [{ url: 'https://acme.test', quote: 'q' }] }];
    await a.saveList(id, list);
    const t = (await a.getTask(id))!;
    expect(t.list).toEqual(list);
    expect(t.status).toBe('open');
  });

  it('ensureQuickTask makes one small open task, even when called twice at once', async () => {
    const { a, b, db } = await world();
    const [t1, t2] = await Promise.all([a.ensureQuickTask('quick:c1:1'), a.ensureQuickTask('quick:c1:1')]);
    expect(t1).toEqual(t2);
    expect(t1).toMatchObject({ goal: 'quick lookup', approvedCredits: 0, maxSearches: 3, maxPages: 6, status: 'open', searches: 0, pages: 0 });
    const n = await db.query(`SELECT count(*)::int AS n FROM research_tasks WHERE id = 'quick:c1:1'`);
    expect(n[0].n).toBe(1);
    expect(await b.getTask('quick:c1:1')).toBeNull();
  });
});
