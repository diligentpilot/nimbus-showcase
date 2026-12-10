// Wires the research service into the server (Task 8): one factory per server, used by Nimbus and by agents alike, and the daily
// purge of saved copies older than 30 days. Search runs through Gemini's Google Search grounding on the same fast model enrichment uses.
import type { Db } from '../../db.js';
import type { LLM } from '../../llm/types.js';
import type { FetchDeps } from '../fetch.js';
import { GeminiSearchProvider, type SearchProvider } from './provider.js';
import { createResearchService, type ResearchService } from './service.js';
import { ResearchStore, SAVED_PURGE_DAYS } from './store.js';

export interface ResearchServices {
  /** The research service for one workspace; pass the agent's id so its spend shows against it in the credits view. */
  create: (workspaceId: string, o?: { agentId?: string }) => ResearchService;
}

/**
 * The research factory, or undefined when no model is configured (the research tools then say research is not switched on).
 * Who pays follows the service's default: the business's credits for customer workspaces, not charged for `default`.
 */
export function buildResearchServices(deps: { db: Db; llm: LLM | undefined; provider?: SearchProvider; fetchDeps?: FetchDeps; now?: () => Date }): ResearchServices | undefined {
  const { db, llm } = deps;
  if (!llm) return undefined;
  const provider = deps.provider ?? new GeminiSearchProvider({ llm });
  return {
    create: (workspaceId, o = {}) => createResearchService({
      db, workspaceId, llm, provider,
      ...(deps.fetchDeps ? { fetchDeps: deps.fetchDeps } : {}),
      ...(deps.now ? { now: deps.now } : {}),
      ...(o.agentId ? { agentId: o.agentId } : {}),
    }),
  };
}

/** Deletes saved research copies older than 30 days in every workspace, one workspace at a time through its own scoped store. */
export async function purgeResearchSaved(db: Db, now: Date): Promise<number> {
  let removed = 0;
  for (const { id } of await db.query<{ id: string }>(`SELECT id FROM workspaces`)) {
    try { removed += await new ResearchStore(db, id).purgeOlderThan(SAVED_PURGE_DAYS, now); }
    catch (e) { console.error(`[research] purge failed for ${id}:`, e instanceof Error ? e.message : String(e)); }
  }
  return removed;
}

/** For the server's background loop: runs the purge at most once a day (the first call runs it). Cheap when nothing is due. */
export function researchPurgeScheduler(db: Db, o: { now?: () => Date } = {}): () => Promise<void> {
  const now = o.now ?? (() => new Date());
  let last = 0;
  let running = false;
  return async () => {
    if (running || now().getTime() - last < 86_400_000) return;
    running = true;
    try { await purgeResearchSaved(db, now()); last = now().getTime(); } finally { running = false; }
  };
}
