import type { Db } from '../db.js';
import { defaultPolicy, type PolicyConfig } from '../policy.js';
import { scoped } from '../tenancy/scope.js';
import { refreshByIds } from './summaries.js';

// Keeps agent_summaries fresh (unit 8.2). Database triggers (migration 018) mark rows dirty; `tick()` (called by the 5-second loop)
// refreshes the dirty ones in batches, oldest first, at most `cap` per tick; `reconcile()` recomputes every agent of every workspace
// (on server start and every 10 minutes) as the safety net for anything no trigger saw. Platform code: it reads the dirty queue across
// workspaces on the raw handle (like the scheduler's discovery) and then works inside one scoped workspace at a time.

export const RECONCILE_EVERY_MS = 10 * 60_000;
export const REFRESH_CAP_PER_TICK = 30;
const CHUNK = 50;

export interface RefresherDeps {
  db: Db;
  /** The workspace's clock and policy (the engine's), so a controllable test clock and the real policy apply. */
  runtime: { get(ws: string): Promise<{ engine: { now(): Date }; policy: PolicyConfig }> };
  cap?: number;
  log?: (msg: string) => void;
}

export function createSummaryRefresher(d: RefresherDeps) {
  const cap = d.cap ?? REFRESH_CAP_PER_TICK;
  const log = d.log ?? ((m: string) => console.error(m));
  const busy: Record<'tick' | 'reconcile', Promise<unknown> | null> = { tick: null, reconcile: null };

  async function ctx(ws: string): Promise<{ now: Date; policy: PolicyConfig }> {
    try { const rt = await d.runtime.get(ws); return { now: rt.engine.now(), policy: rt.policy }; } catch { return { now: new Date(), policy: defaultPolicy }; }
  }
  async function refreshIn(ws: string, ids: string[]): Promise<number> {
    const { now, policy } = await ctx(ws);
    let n = 0;
    for (let i = 0; i < ids.length; i += CHUNK) n += await refreshByIds(scoped(d.db, ws), ids.slice(i, i + CHUNK), now, policy);
    return n;
  }
  /** Runs `job` unless one is already running (a slow pass delays the next, it never overlaps it). */
  const once = async <T>(name: 'tick' | 'reconcile', job: () => Promise<T>, skipped: T): Promise<T> => {
    if (busy[name]) return skipped;
    const p = job().finally(() => { busy[name] = null; });
    busy[name] = p;
    return p;
  };

  return {
    /** Refreshes up to `cap` dirty agents, oldest first. Returns how many were refreshed. */
    tick: () => once('tick', async () => {
      const dirty = await d.db.query<{ workspace_id: string; agent_id: string }>(
        `SELECT workspace_id, agent_id FROM agent_summaries WHERE dirty_at IS NOT NULL ORDER BY dirty_at, workspace_id, agent_id LIMIT $1`, [cap]);
      const by = new Map<string, string[]>();
      for (const r of dirty) { const l = by.get(r.workspace_id); if (l) l.push(r.agent_id); else by.set(r.workspace_id, [r.agent_id]); }
      let n = 0;
      for (const [ws, ids] of by) {
        try { n += await refreshIn(ws, ids); } catch (e) { log(`[summaries] refresh failed for ${ws}: ${String(e)}`); }
      }
      return n;
    }, 0).catch((e) => { log(`[summaries] tick failed: ${String(e)}`); return 0; }),
    /** Recomputes every agent of every workspace. Returns how many were recomputed. */
    reconcile: () => once('reconcile', async () => {
      const all = await d.db.query<{ workspace_id: string; ids: string[] }>(`SELECT workspace_id, array_agg(id ORDER BY id) AS ids FROM agents GROUP BY workspace_id ORDER BY workspace_id`);
      let n = 0;
      for (const w of all) {
        try { n += await refreshIn(w.workspace_id, w.ids); } catch (e) { log(`[summaries] reconcile failed for ${w.workspace_id}: ${String(e)}`); }
      }
      return n;
    }, 0).catch((e) => { log(`[summaries] reconcile failed: ${String(e)}`); return 0; }),
    async idle() { while (busy.tick || busy.reconcile) await Promise.all([busy.tick, busy.reconcile].map((p) => p?.catch(() => undefined))); },
  };
}
export type SummaryRefresher = ReturnType<typeof createSummaryRefresher>;
