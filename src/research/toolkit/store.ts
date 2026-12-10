import { randomUUID } from 'node:crypto';
import type { Db } from '../../db.js';
import { scoped, type ScopedDb } from '../../tenancy/scope.js';
import type { ListEntry } from './collect.js';
import type { PageRead } from './pages.js';
import type { SearchResult } from './provider.js';

export const PAGE_TTL_DAYS = 7;
export const SEARCH_TTL_HOURS = 24;
export const SAVED_PURGE_DAYS = 30;
const MAX_TEXT_CHARS = 200000;
const MAX_SAVED_RESULTS = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export type ResearchTask = {
  id: string; goal: string; approvedCredits: number; spentCredits: number; maxSearches: number; maxPages: number;
  searches: number; pages: number; list: ListEntry[]; status: 'open' | 'done';
};

const TASK_COLUMNS = 'id, goal, approved_credits, spent_credits, max_searches, max_pages, searches, pages, list, status';

function toTask(r: any): ResearchTask {
  return {
    id: r.id, goal: r.goal, approvedCredits: Number(r.approved_credits), spentCredits: Number(r.spent_credits),
    maxSearches: Number(r.max_searches), maxPages: Number(r.max_pages), searches: Number(r.searches), pages: Number(r.pages),
    list: Array.isArray(r.list) ? r.list : [], status: r.status,
  };
}

export class ResearchStore {
  private readonly db: ScopedDb;
  constructor(db: Db, workspaceId: string) { this.db = scoped(db, workspaceId); }

  private async getSaved(kind: 'search' | 'page', key: string, newerThan: Date): Promise<any | null> {
    const rows = await this.db.query(
      `SELECT body FROM research_saved WHERE workspace_id = $WS AND kind = $1 AND key = $2 AND fetched_at >= $3`,
      [kind, key, newerThan.toISOString()]);
    return rows[0]?.body ?? null;
  }

  private async putSaved(kind: 'search' | 'page', key: string, body: unknown, now: Date): Promise<void> {
    await this.db.query(
      `INSERT INTO research_saved (workspace_id, kind, key, body, fetched_at) VALUES ($WS, $1, $2, $3::jsonb, $4)
       ON CONFLICT (workspace_id, kind, key) DO UPDATE SET body = EXCLUDED.body, fetched_at = EXCLUDED.fetched_at`,
      [kind, key, JSON.stringify(body), now.toISOString()]);
  }

  private searchKey(query: string): string { return query.trim().toLowerCase(); }
  private pageKey(url: string): string { const i = url.indexOf('#'); return i < 0 ? url : url.slice(0, i); }

  async getSearch(query: string, now: Date): Promise<SearchResult[] | null> {
    const body = await this.getSaved('search', this.searchKey(query), new Date(now.getTime() - SEARCH_TTL_HOURS * HOUR_MS));
    return Array.isArray(body) ? (body as SearchResult[]) : null;
  }

  async putSearch(query: string, results: SearchResult[], now: Date): Promise<void> {
    await this.putSaved('search', this.searchKey(query), results.slice(0, MAX_SAVED_RESULTS), now);
  }

  async getPage(url: string, now: Date): Promise<PageRead | null> {
    return (await this.getSaved('page', this.pageKey(url), new Date(now.getTime() - PAGE_TTL_DAYS * DAY_MS))) as PageRead | null;
  }

  async putPage(page: PageRead, now: Date): Promise<void> {
    await this.putSaved('page', this.pageKey(page.url), { ...page, text: page.text.slice(0, MAX_TEXT_CHARS) }, now);
  }

  /** Deletes saved copies fetched more than `days` days before `now`; returns how many were deleted. */
  async purgeOlderThan(days: number, now: Date): Promise<number> {
    const rows = await this.db.query(
      `DELETE FROM research_saved WHERE workspace_id = $WS AND fetched_at < $1 RETURNING key`,
      [new Date(now.getTime() - days * DAY_MS).toISOString()]);
    return rows.length;
  }

  async createTask(a: { goal: string; approvedCredits: number; maxSearches: number; maxPages: number }): Promise<string> {
    const id = randomUUID();
    await this.db.query(
      `INSERT INTO research_tasks (workspace_id, id, goal, approved_credits, max_searches, max_pages, status)
       VALUES ($WS, $1, $2, $3, $4, $5, 'open')`,
      [id, a.goal, a.approvedCredits, a.maxSearches, a.maxPages]);
    return id;
  }

  /** A small free task for a quick lookup (task ids look like quick:<conversationId>:<turn>). Safe to call twice at once. */
  async ensureQuickTask(id: string): Promise<ResearchTask> {
    await this.db.query(
      `INSERT INTO research_tasks (workspace_id, id, goal, approved_credits, max_searches, max_pages, status)
       VALUES ($WS, $1, 'quick lookup', 0, 3, 6, 'open')
       ON CONFLICT (workspace_id, id) DO NOTHING`,
      [id]);
    return (await this.getTask(id))!;
  }

  async getTask(id: string): Promise<ResearchTask | null> {
    const rows = await this.db.query(`SELECT ${TASK_COLUMNS} FROM research_tasks WHERE workspace_id = $WS AND id = $1`, [id]);
    return rows[0] ? toTask(rows[0]) : null;
  }

  /**
   * Adds to the task's counts only if neither cap would be passed, checked inside the one UPDATE. Returns whether it applied.
   * Credits are bookkeeping and are always added when the update applies; the caps are on searches and pages only.
   */
  async addSpend(id: string, a: { searches?: number; pages?: number; credits?: number }): Promise<boolean> {
    const rows = await this.db.query(
      `UPDATE research_tasks SET searches = searches + $2::int, pages = pages + $3::int, spent_credits = spent_credits + $4::numeric
        WHERE workspace_id = $WS AND id = $1 AND searches + $2::int <= max_searches AND pages + $3::int <= max_pages
        RETURNING id`,
      [id, a.searches ?? 0, a.pages ?? 0, a.credits ?? 0]);
    return rows.length > 0;
  }

  /** Marks the task finished; the research service then refuses further steps on it. */
  async closeTask(id: string): Promise<void> {
    await this.db.query(`UPDATE research_tasks SET status = 'done' WHERE workspace_id = $WS AND id = $1`, [id]);
  }

  async saveList(id: string, list: ListEntry[]): Promise<void> {
    await this.db.query(`UPDATE research_tasks SET list = $2::jsonb WHERE workspace_id = $WS AND id = $1`, [id, JSON.stringify(list)]);
  }
}
