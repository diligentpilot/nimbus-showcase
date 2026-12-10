import type { Db } from '../../db.js';
import { summary } from '../../credits/service.js';

export const RESEARCH_SKUS = { search: 'research.search', page: 'research.page' } as const;

/** Credits per unit; must match migration 037_research_credits.sql. */
export const CREDITS_PER_SEARCH = 15;
export const CREDITS_PER_PAGE = 1;

/** Estimated credits for a piece of research, rounded up to a whole credit. */
export function estimateResearchCredits(a: { searches: number; pages: number; modelCredits?: number }): number {
  return Math.ceil(a.searches * CREDITS_PER_SEARCH + a.pages * CREDITS_PER_PAGE + (a.modelCredits ?? 0));
}

/** Whether the workspace's balance covers `credits`. Information only: the caller decides what to do. */
export async function researchAffordable(db: Db, workspaceId: string, credits: number): Promise<{ ok: boolean; balance: number }> {
  const today = new Date().toISOString().slice(0, 10);
  const { balance } = await summary(db, workspaceId, { from: today, to: today });
  return { ok: balance >= credits, balance };
}
