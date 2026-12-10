// The research service: search, read pages and feeds, and collect a list, charged in the business's Nimbus credits.
// Every charged step runs in this order: load the task and check its caps, serve a saved copy for free, check the balance and the
// approved amount, do the real work, then record the spend and the charge (with a reference that stays the same on a replay),
// and only then save the copy. A failed step charges nothing and changes no counts.
import { createHash, randomUUID } from 'node:crypto';
import { bundled, withCredits } from '../../credits/context.js';
import { meter, meterSoon, type Payer } from '../../credits/service.js';
import type { Db } from '../../db.js';
import type { LLM } from '../../llm/types.js';
import { DEFAULT_WORKSPACE } from '../../tenancy/scope.js';
import type { FetchDeps } from '../fetch.js';
import { mergeIntoList, type ListEntry } from './collect.js';
import { CREDITS_PER_PAGE, CREDITS_PER_SEARCH, estimateResearchCredits, researchAffordable, RESEARCH_SKUS } from './credits.js';
import { extractList as extractItems } from './extract.js';
import { readFeed as fetchFeed, readPage as fetchPage, type FeedItem, type PageRead } from './pages.js';
import type { SearchProvider, SearchResult } from './provider.js';
import { ResearchStore, SEARCH_TTL_HOURS, type ResearchTask } from './store.js';
import { ResearchStopped } from './types.js';

export interface ResearchService {
  startTask(a: { goal: string; searches?: number; pages?: number }): Promise<{ taskId: string; estimateCredits: number; balance: number }>;
  search(taskId: string, query: string, o?: { place?: string; period?: string }): Promise<{ results: SearchResult[]; cached: boolean }>;
  readPage(taskId: string, url: string): Promise<{ page: PageRead; cached: boolean }>;
  readFeed(taskId: string, url: string): Promise<{ items: FeedItem[] }>;
  extractList(taskId: string, a: { page: PageRead; what: string }): Promise<ListEntry[]>;
  summary(taskId: string): Promise<{ searches: number; pages: number; creditsUsed: number; list: ListEntry[] }>;
}

export interface ResearchServiceDeps {
  db: Db;
  workspaceId: string;
  llm: LLM;
  provider: SearchProvider;
  fetchDeps?: FetchDeps;
  now?: () => Date;
  /** Who pays. Default: 'internal' (not charged) for the default workspace, 'platform' (the business's credits) otherwise. */
  payer?: Payer;
  /** The agent doing the research, so its spend shows against it in the credits view. */
  agentId?: string;
}

export const DEFAULT_TASK_SEARCHES = 60;
export const DEFAULT_TASK_PAGES = 150;
const MAX_TASK_SEARCHES = 200;
const MAX_TASK_PAGES = 500;
const MAX_GOAL_CHARS = 500;
const QUICK_PREFIX = 'quick:';
const NOT_FOUND = 'That research task was not found.';
const FINISHED = 'That research task has finished.';
/** Feed copies are kept with the saved pages under this prefix (never a web address, so a page read cannot find one). */
const FEED_PREFIX = 'feed:';
const FEED_TTL_MS = SEARCH_TTL_HOURS * 60 * 60 * 1000; // feeds change often: their copy is used for 24 hours, like a search

/** One merge of a task's list at a time in this process (the Db interface has no transactions), keyed by workspace and task. */
const listLocks = new Map<string, Promise<unknown>>();
async function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const before = listLocks.get(key) ?? Promise.resolve();
  const run = before.then(fn, fn);
  const tail = run.catch(() => undefined);
  listLocks.set(key, tail);
  try { return await run; } finally { if (listLocks.get(key) === tail) listLocks.delete(key); }
}

const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');
const withoutFragment = (url: string) => { const i = url.indexOf('#'); return i < 0 ? url : url.slice(0, i); };
const whole = (n: number) => n.toLocaleString('en-IN');

/** Postgres jsonb rejects the NUL character; web text sometimes carries it. */
function noNul<T>(v: T): T {
  if (typeof v === 'string') return v.replace(/\u0000/g, '') as T;
  if (Array.isArray(v)) return v.map(noNul) as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, noNul(x)])) as T;
  return v;
}

function count(v: unknown, what: string, fallback: number, max: number): number {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new Error(`The number of ${what} must be a whole number, 0 or more.`);
  return Math.min(max, Math.max(1, v));
}

export function createResearchService(deps: ResearchServiceDeps): ResearchService {
  const { db, workspaceId: ws, llm, provider } = deps;
  const now = deps.now ?? (() => new Date());
  const payer: Payer = deps.payer ?? (ws === DEFAULT_WORKSPACE ? 'internal' : 'platform');
  const charged = payer === 'platform';
  const agentId = deps.agentId ?? null;
  const store = new ResearchStore(db, ws);
  const fetchDeps = { ...(deps.fetchDeps ?? {}), now };

  const isQuick = (taskId: string) => taskId.startsWith(QUICK_PREFIX);

  async function loadTask(taskId: string, o: { finishedOk?: boolean; create?: boolean } = {}): Promise<ResearchTask> {
    if (typeof taskId !== 'string' || !taskId) throw new Error(NOT_FOUND);
    const task = isQuick(taskId) && o.create !== false ? await store.ensureQuickTask(taskId) : await store.getTask(taskId);
    if (!task) throw new Error(NOT_FOUND);
    if (task.status !== 'open' && !o.finishedOk) throw new Error(FINISHED);
    return task;
  }

  type Step = { kind: 'search' | 'page' | 'feed'; sku: string; sourceRef: string; credits: number };
  function stepFor(task: ResearchTask, kind: Step['kind'], refKey: string): Step {
    return {
      kind, sku: kind === 'search' ? RESEARCH_SKUS.search : RESEARCH_SKUS.page,
      sourceRef: `${task.id}:${kind}:${sha1(refKey)}`, credits: kind === 'search' ? CREDITS_PER_SEARCH : CREDITS_PER_PAGE,
    };
  }


  function stopIfCapped(task: ResearchTask, kind: 'search' | 'page'): void {
    const full = kind === 'search' ? task.searches >= task.maxSearches : task.pages >= task.maxPages;
    if (!full) return;
    if (isQuick(task.id)) throw new ResearchStopped('quick_limit', "That was a quick lookup. For more, I'll plan a research task and ask you first.");
    throw new ResearchStopped('caps', `This research reached its limit of ${whole(task.maxSearches)} searches and ${whole(task.maxPages)} pages.`);
  }

  async function stopIfUnaffordable(task: ResearchTask, credits: number): Promise<void> {
    if (charged) {
      const { ok, balance } = await researchAffordable(db, ws, credits);
      if (!ok) {
        throw new ResearchStopped('balance',
          `Research paused: you have ${whole(Math.max(0, Math.floor(balance)))} credits left and this step needs about ${whole(Math.ceil(credits))}. Add credits and I'll carry on.`);
      }
    }
    if (!isQuick(task.id) && task.spentCredits + credits > task.approvedCredits) {
      throw new ResearchStopped('task_budget', 'This research used up the amount you approved.');
    }
  }

  /**
   * Runs work for this business: model tokens are collected and recorded as one AI usage record for the workspace and agent,
   * also when the work fails (the tokens were used). The error, if any, is rethrown unchanged.
   */
  async function forBusiness<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const { result, tokens } = await withCredits(db, ws, () => bundled(async () => {
      try { return { ok: true as const, value: await fn() }; } catch (error) { return { ok: false as const, error }; }
    }), { payer });
    if (tokens.calls > 0) {
      meterSoon(db, ws, {
        sku: 'ai.llm', quantity: tokens.inputTokens + tokens.outputTokens, actualUsd: tokens.costUsd, sourceType: 'llm', sourceRef: randomUUID(),
        payer, agentId, at: now(), meta: { calls: tokens.calls, inputTokens: tokens.inputTokens, outputTokens: tokens.outputTokens, researchTask: taskId },
      });
    }
    if (!result.ok) throw result.error;
    return result.value;
  }

  /**
   * After a real call succeeded: charge it once and count the attempt. The reference repeats on a retry or a resume after the copy
   * expired, so the usage record is written only the first time. Every real call counts against the search and page caps (so a
   * loop of repeats still stops), but credits used grow only with a new charge, so they always equal the ledger.
   */
  async function record(task: ResearchTask, step: Step): Promise<void> {
    // Awaited (not meterSoon) so the next step's balance check already sees this charge. `meter` never throws;
    // it returns null for a repeat and for a metering failure (logged by meter), neither of which is a charge.
    const written = await meter(db, ws, { sku: step.sku, quantity: 1, sourceType: 'research', sourceRef: step.sourceRef, provider: 'research', payer, agentId, at: now() });
    const credits = written ? step.credits : 0;
    // addSpend is false only when a parallel step reached the cap first; the work is done and was charged once.
    await store.addSpend(task.id, step.kind === 'search' ? { searches: 1, credits } : { pages: 1, credits });
  }

  /** A saved copy is a convenience: failing to save it never loses a result that was already paid for. */
  async function saveQuietly(fn: () => Promise<void>): Promise<void> {
    try { await fn(); } catch (e) { console.error('[research] could not save a copy:', e instanceof Error ? e.message : String(e)); }
  }

  return {
    async startTask(a) {
      const goal = typeof a?.goal === 'string' ? a.goal.trim() : '';
      if (!goal) throw new Error('Say what the research is for.');
      const maxSearches = count(a.searches, 'searches', DEFAULT_TASK_SEARCHES, MAX_TASK_SEARCHES);
      const maxPages = count(a.pages, 'pages', DEFAULT_TASK_PAGES, MAX_TASK_PAGES);
      const estimateCredits = estimateResearchCredits({ searches: maxSearches, pages: maxPages });
      const taskId = await store.createTask({ goal: goal.slice(0, MAX_GOAL_CHARS), approvedCredits: estimateCredits, maxSearches, maxPages });
      const { balance } = await researchAffordable(db, ws, estimateCredits); // information for the approval card; never blocks
      return { taskId, estimateCredits, balance };
    },

    async search(taskId, query, o = {}) {
      const task = await loadTask(taskId);
      if (typeof query !== 'string' || !query.trim()) throw new Error('Say what to search for.');
      stopIfCapped(task, 'search');
      const q = query.trim().replace(/\s+/g, ' ');
      const opts = { ...(o.place ? { place: o.place } : {}), ...(o.period ? { period: o.period } : {}) };
      // The saved copy and the charge are for the query with its place and period.
      const key = [q, opts.place ? `place: ${opts.place.trim()}` : '', opts.period ? `period: ${opts.period.trim()}` : ''].filter(Boolean).join(' | ').toLowerCase();
      const hit = await store.getSearch(key, now());
      if (hit) return { results: hit, cached: true };
      const step = stepFor(task, 'search', key);
      await stopIfUnaffordable(task, step.credits); // every real call, new or repeat
      const results = noNul(await forBusiness(task.id, () => provider.search(q, opts)));
      await record(task, step);
      await saveQuietly(() => store.putSearch(key, results, now())); // empty results too, so a repeat is not a new provider call
      return { results, cached: false };
    },

    async readPage(taskId, url) {
      const task = await loadTask(taskId);
      if (typeof url !== 'string' || !url.trim()) throw new Error('Give the address of the page to read.');
      stopIfCapped(task, 'page');
      const address = withoutFragment(url.trim());
      if (!/^https?:\/\//i.test(address)) throw new Error('That is not a web address. Give one starting with http:// or https://.');
      const hit = await store.getPage(address, now());
      if (hit) return { page: hit, cached: true };
      const step = stepFor(task, 'page', address);
      await stopIfUnaffordable(task, step.credits);
      const page = noNul(await forBusiness(task.id, () => fetchPage(address, fetchDeps)));
      await record(task, step);
      await saveQuietly(() => store.putPage(page, now()));
      // Redirected: also keep the copy under the address asked for, so asking again is free.
      if (withoutFragment(page.url) !== address) await saveQuietly(() => store.putPage({ ...page, url: address }, now()));
      return { page, cached: false };
    },

    async readFeed(taskId, url) {
      const task = await loadTask(taskId);
      if (typeof url !== 'string' || !url.trim()) throw new Error('Give the address of the feed to read.');
      stopIfCapped(task, 'page');
      const address = withoutFragment(url.trim());
      const copyKey = FEED_PREFIX + address;
      const hit = (await store.getPage(copyKey, now())) as (PageRead & { items?: unknown }) | null;
      if (hit && Array.isArray(hit.items) && now().getTime() - Date.parse(hit.fetchedAt) <= FEED_TTL_MS) return { items: hit.items as FeedItem[] };
      const step = stepFor(task, 'feed', address);
      await stopIfUnaffordable(task, step.credits);
      const items = noNul(await forBusiness(task.id, () => fetchFeed(address, fetchDeps)));
      await record(task, step);
      // Kept with the saved pages, as a page-shaped record carrying the items (no new table or store method).
      const copy = { url: copyKey, title: '', text: '', links: [], fetchedAt: now().toISOString(), items };
      await saveQuietly(() => store.putPage(copy as PageRead, now()));
      return { items };
    },

    async extractList(taskId, a) {
      const task = await loadTask(taskId);
      // The model call costs credits too (as AI usage): never start one the balance cannot cover (a 1-credit floor).
      await stopIfUnaffordable(task, 1);
      const items = await forBusiness(task.id, () => extractItems(llm, { page: a.page, what: a.what }));
      // Read, merge and save one call at a time per task, so two lists found at once both survive.
      return oneAtATime(`${ws}\u0000${task.id}`, async () => {
        const current = (await store.getTask(task.id))?.list ?? task.list;
        const merged = noNul(mergeIntoList(current, items));
        await store.saveList(task.id, merged);
        return merged;
      });
    },

    async summary(taskId) {
      const task = await loadTask(taskId, { finishedOk: true, create: false }); // reading results never creates a quick lookup
      return { searches: task.searches, pages: task.pages, creditsUsed: task.spentCredits, list: task.list };
    },
  };
}
