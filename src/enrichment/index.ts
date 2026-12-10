import { bundled } from '../credits/context.js';
import { enrichmentUsage } from '../credits/hooks.js';
import { meterSoon } from '../credits/service.js';
import type { Db } from '../db.js';
import { geminiFromEnv } from '../llm/gemini.js';
import type { LLM } from '../llm/types.js';
import { researchEligibility } from '../research/eligibility.js';
import type { FetchDeps, fetchSite } from '../research/fetch.js';
import { scoped } from '../tenancy/scope.js';
import type { Lead } from '../types.js';
import { GroundedSearchProvider } from './grounded.js';
import {
  claimRunIfUnderCap,
  finishRun,
  getUsageSummary,
  projectLeadSummary,
  recordTerminalRun,
  upsertFacts,
} from './repo.js';
import { checkCap, readEnrichmentSettings } from './settings.js';
import type {
  EnrichmentFact,
  EnrichmentInput,
  EnrichmentProvider,
  EnrichmentRun,
  EnrichmentUsage,
  SourceAttempt,
} from './types.js';
import { WebsiteEnrichmentProvider } from './website.js';

export * from './types.js';
export * from './settings.js';
export * from './merge.js';
export * from './repo.js';
export * from './fake.js';
export * from './website.js';
export * from './grounded.js';

function plainEligibilityReason(lead: Pick<Lead, 'attrs'>, rawReason: string): string {
  if (lead.attrs?.lead_type === 'consumer' || rawReason.includes('consumer')) {
    return 'personal contact only — we only look up business information';
  }
  return 'no company name or business website to look up';
}

export interface EnrichLeadResult {
  status: 'completed' | 'failed' | 'skipped' | 'capped';
  run: EnrichmentRun;
  facts: EnrichmentFact[];
  reason?: string;
}

/**
 * Runs company enrichment for a single lead within a workspace:
 * checks workspace master switch, research eligibility, allowed sources, and atomic daily/monthly caps
 * before invoking any provider.
 */
export async function enrichLead(
  db: Db,
  workspaceId: string,
  lead: Pick<Lead, 'id' | 'name' | 'company' | 'email' | 'phone' | 'attrs'>,
  providers: EnrichmentProvider[],
  opts: { now?: Date; signal?: AbortSignal } = {},
): Promise<EnrichLeadResult> {
  const sdb = scoped(db, workspaceId);
  const now = opts.now ?? new Date();
  const settings = await readEnrichmentSettings(db, workspaceId);

  if (!settings.enabled) {
    const reason = 'enrichment is turned off for this workspace';
    const run = await recordTerminalRun(sdb, { leadId: lead.id, status: 'skipped', now, error: reason });
    return { status: 'skipped', run, facts: [], reason };
  }

  const eligibility = researchEligibility(lead);
  if (!eligibility.ok) {
    const reason = plainEligibilityReason(lead, eligibility.reason);
    const run = await recordTerminalRun(sdb, { leadId: lead.id, status: 'skipped', now, error: reason });
    return { status: 'skipped', run, facts: [], reason };
  }

  const allowedSet = new Set(settings.allowedSources);
  const activeProviders = providers.filter((p) => allowedSet.has(p.method));
  if (!activeProviders.length) {
    const reason = 'no allowed enrichment sources are enabled';
    const run = await recordTerminalRun(sdb, { leadId: lead.id, status: 'skipped', now, error: reason });
    return { status: 'skipped', run, facts: [], reason };
  }

  const input: EnrichmentInput = {
    lead,
    domain: eligibility.domain,
    now,
    ttlDays: settings.ttlDays,
    signal: opts.signal,
  };

  const estimatedCostInr = activeProviders.reduce(
    (sum, p) => sum + (p.estimateCost ? p.estimateCost(input) : p.estimatedCostInr),
    0,
  );

  const claim = await claimRunIfUnderCap(sdb, {
    leadId: lead.id,
    now,
    settings,
    estimatedCostInr,
  });

  if (!claim.ok) {
    const run = await recordTerminalRun(sdb, { leadId: lead.id, status: 'capped', now, error: claim.reason });
    return { status: 'capped', run, facts: [], reason: claim.reason };
  }

  const runId = claim.run.id;
  const sourcesTried: SourceAttempt[] = [];
  const collected: Omit<EnrichmentFact, 'runId'>[] = [];
  let totalCostInr = 0;
  const errors: string[] = [];
  const aiTokens = new Map<string, Record<string, unknown>>(); // covered by the lookup's own price, kept for comparison with bills

  for (const p of activeProviders) {
    try {
      const { result: res, tokens } = await bundled(() => p.enrich(input));
      if (tokens.calls) aiTokens.set(p.method, { ai: tokens });
      totalCostInr += res.costInr;
      collected.push(...res.facts);
      sourcesTried.push({
        method: p.method,
        ok: !res.error,
        factsFound: res.facts.length,
        costInr: res.costInr,
        ...(res.error ? { error: res.error } : {}),
      });
      if (res.error) errors.push(`${p.name}: ${res.error}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      errors.push(`${p.name}: ${msg}`);
      sourcesTried.push({ method: p.method, ok: false, factsFound: 0, costInr: 0, error: msg });
    }
  }

  let stored: EnrichmentFact[] = [];
  let status: 'completed' | 'failed' = errors.length > 0 && collected.length === 0 ? 'failed' : 'completed';
  let finalError: string | null = errors.length ? errors.join('; ') : null;

  try {
    if (collected.length) {
      stored = await upsertFacts(sdb, lead.id, runId, collected);
    }
    await projectLeadSummary(sdb, lead.id, { now, minConfidence: settings.confidenceThreshold });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    status = 'failed';
    finalError = finalError ? `${finalError}; ${msg}` : msg;
  }

  const finished = (await finishRun(sdb, runId, {
    status,
    finishedAt: new Date(now.getTime()),
    sourcesTried,
    costInr: totalCostInr,
    error: finalError,
  }))!;

  if (status === 'completed') {
    for (const a of sourcesTried) {
      if (a.ok) meterSoon(db, workspaceId, enrichmentUsage({ runId, method: a.method, leadId: lead.id, at: now, ...(aiTokens.has(a.method) ? { meta: aiTokens.get(a.method)! } : {}) }));
    }
  }

  return {
    status,
    run: finished,
    facts: stored,
    ...(finalError ? { reason: finalError } : {}),
  };
}

/**
 * Builds the default enrichment provider stack (`website` + `grounded_search`) when an LLM is configured.
 * Returns `[]` when no LLM credentials/backend are available.
 */
export function buildEnrichmentProviders(
  env: Record<string, string | undefined>,
  opts: { llm?: LLM; fetchSite?: typeof fetchSite; fetchDeps?: FetchDeps } = {},
): EnrichmentProvider[] {
  const llm = opts.llm ?? geminiFromEnv(env as NodeJS.ProcessEnv, 'fast');
  if (!llm) return [];
  return [
    new WebsiteEnrichmentProvider({
      llm,
      ...(opts.fetchSite ? { fetchSite: opts.fetchSite } : {}),
      ...(opts.fetchDeps ? { fetchDeps: opts.fetchDeps } : {}),
    }),
    new GroundedSearchProvider({ llm }),
  ];
}

export interface EnrichmentPreviewResult {
  eligibleCount: number;
  skippedCount: number;
  skippedReasons: { leadId: string; name: string; reason: string }[];
  estimatedCostInr: number;
  usage: EnrichmentUsage;
  caps: {
    dailyCapRuns: number;
    dailyCapInr: number;
    monthlyCapRuns: number;
    monthlyCapInr: number;
  };
  wouldExceedCap: boolean;
}

/** Estimates batch eligibility, skip reasons, INR cost, and cap headroom without calling any provider. */
export async function previewEnrichmentBatch(
  db: Db,
  workspaceId: string,
  leads: Pick<Lead, 'id' | 'name' | 'company' | 'email' | 'phone' | 'attrs'>[],
  providers: EnrichmentProvider[],
  opts: { now?: Date } = {},
): Promise<EnrichmentPreviewResult> {
  const now = opts.now ?? new Date();
  const sdb = scoped(db, workspaceId);
  const settings = await readEnrichmentSettings(db, workspaceId);
  const usage = await getUsageSummary(sdb, now, settings.timezone);
  const allowedSet = new Set(settings.allowedSources);
  const activeProviders = providers.filter((p) => allowedSet.has(p.method));

  let eligibleCount = 0;
  let estimatedCostInr = 0;
  const skippedReasons: { leadId: string; name: string; reason: string }[] = [];

  for (const lead of leads) {
    if (!settings.enabled) {
      skippedReasons.push({ leadId: lead.id, name: lead.name, reason: 'enrichment is turned off for this workspace' });
      continue;
    }
    const el = researchEligibility(lead);
    if (!el.ok) {
      skippedReasons.push({ leadId: lead.id, name: lead.name, reason: plainEligibilityReason(lead, el.reason) });
      continue;
    }
    if (!activeProviders.length) {
      skippedReasons.push({ leadId: lead.id, name: lead.name, reason: 'no allowed enrichment sources are configured' });
      continue;
    }
    eligibleCount++;
    const input: EnrichmentInput = { lead, domain: el.domain, now, ttlDays: settings.ttlDays };
    const perLead = activeProviders.reduce(
      (sum, p) => sum + (p.estimateCost ? p.estimateCost(input) : p.estimatedCostInr),
      0,
    );
    estimatedCostInr += perLead;
  }

  estimatedCostInr = Math.round(estimatedCostInr * 10_000) / 10_000;
  const caps = {
    dailyCapRuns: settings.dailyCapRuns,
    dailyCapInr: settings.dailyCapInr,
    monthlyCapRuns: settings.monthlyCapRuns,
    monthlyCapInr: settings.monthlyCapInr,
  };

  let wouldExceedCap = false;
  if (settings.enabled && eligibleCount > 0) {
    wouldExceedCap =
      usage.dailyRuns + eligibleCount > settings.dailyCapRuns ||
      usage.monthlyRuns + eligibleCount > settings.monthlyCapRuns ||
      !checkCap(settings, usage, estimatedCostInr).allowed;
  }

  return {
    eligibleCount,
    skippedCount: skippedReasons.length,
    skippedReasons,
    estimatedCostInr,
    usage,
    caps,
    wouldExceedCap,
  };
}
