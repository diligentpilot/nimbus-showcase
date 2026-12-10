import { randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import { scoped, type ScopedDb } from '../tenancy/scope.js';
import { resolveFactsByField } from './merge.js';
import { checkCap, enrichmentWindows } from './settings.js';
import {
  CONFIDENCE_LEVELS,
  CONFIDENCE_RANK,
  SOURCE_METHODS,
  type Confidence,
  type EnrichmentFact,
  type EnrichmentRun,
  type EnrichmentRunStatus,
  type EnrichmentSettings,
  type EnrichmentUsage,
  type LeadEnrichmentSummary,
  type ResolvedFieldFacts,
  type SourceAttempt,
  type SourceMethod,
} from './types.js';

export class EnrichmentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnrichmentValidationError';
  }
}

export const MAX_FACT_JSON_BYTES = 2048;
export const MAX_FACT_STRING_CHARS = 500;
export const MAX_SOURCE_URL_CHARS = 2048;

const FIELD_RE = /^[a-z0-9_]{1,64}$/;
const METHOD_RE = /^[a-z0-9_-]{1,64}$/;
// Rejects HTML/script tags and dangerous URI schemes so untrusted web markup is never stored as fact values.
const HTML_TAG_RE = /<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?>|<\s*(?:script|iframe|object|embed|style|svg|img|link|meta|body|html)\b|<!--[\s\S]*?-->|javascript\s*:/i;

// Per-workspace async mutex so concurrent enrichment starts serialize cleanly before/around the atomic SQL check.
const workspaceLocks = new Map<string, Promise<unknown>>();

export async function withWorkspaceEnrichmentLock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
  const prev = workspaceLocks.get(workspaceId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const chained = prev.catch(() => undefined).then(() => gate);
  workspaceLocks.set(workspaceId, chained);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (workspaceLocks.get(workspaceId) === chained) workspaceLocks.delete(workspaceId);
  }
}

export function validateSourceUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw new EnrichmentValidationError('source_url must be a string');
  const trimmed = raw.trim();
  if (!trimmed) throw new EnrichmentValidationError('source_url is required');
  if (trimmed.length > MAX_SOURCE_URL_CHARS) {
    throw new EnrichmentValidationError(`source_url exceeds ${MAX_SOURCE_URL_CHARS} characters`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new EnrichmentValidationError('source_url must be a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new EnrichmentValidationError('source_url must use http or https');
  }
  return trimmed;
}

function checkPlainString(s: string, path: string): string {
  if (s.length > MAX_FACT_STRING_CHARS) {
    throw new EnrichmentValidationError(`${path} exceeds ${MAX_FACT_STRING_CHARS} characters`);
  }
  if (HTML_TAG_RE.test(s)) {
    throw new EnrichmentValidationError(`${path} contains disallowed HTML or script content`);
  }
  return s;
}

function walkValue(val: unknown, path: string, depth: number): unknown {
  if (depth > 6) throw new EnrichmentValidationError(`${path} nesting depth exceeds limit`);
  if (val === null) return null;
  if (typeof val === 'string') return checkPlainString(val, path);
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) throw new EnrichmentValidationError(`${path} must be a finite number`);
    return val;
  }
  if (Array.isArray(val)) return val.map((item, i) => walkValue(item, `${path}[${i}]`, depth + 1));
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v === undefined) continue;
      checkPlainString(k, `${path}.<key>`);
      out[k] = walkValue(v, `${path}.${k}`, depth + 1);
    }
    return out;
  }
  throw new EnrichmentValidationError(`${path} has unsupported value type ${typeof val}`);
}

export function validateFactValue(value: unknown): unknown {
  if (value === undefined) throw new EnrichmentValidationError('fact value is required');
  const clean = walkValue(value, 'value', 0);
  const serialized = JSON.stringify(clean);
  if (serialized === undefined) throw new EnrichmentValidationError('fact value is not JSON-serializable');
  if (Buffer.byteLength(serialized, 'utf8') > MAX_FACT_JSON_BYTES) {
    throw new EnrichmentValidationError(`fact value exceeds ${MAX_FACT_JSON_BYTES} bytes`);
  }
  return clean;
}

export function validateFactInput(fact: Omit<EnrichmentFact, 'runId'>): Omit<EnrichmentFact, 'runId'> {
  if (typeof fact.field !== 'string' || !FIELD_RE.test(fact.field)) {
    throw new EnrichmentValidationError(`invalid enrichment field: ${String(fact.field)}`);
  }
  if (typeof fact.method !== 'string' || !METHOD_RE.test(fact.method)) {
    throw new EnrichmentValidationError(`invalid enrichment method: ${String(fact.method)}`);
  }
  if (!(CONFIDENCE_LEVELS as readonly string[]).includes(fact.confidence)) {
    throw new EnrichmentValidationError(`invalid confidence: ${String(fact.confidence)}`);
  }
  const sourceUrl = validateSourceUrl(fact.sourceUrl);
  const value = validateFactValue(fact.value);
  const fetchedAt = new Date(fact.fetchedAt);
  const expiresAt = new Date(fact.expiresAt);
  if (Number.isNaN(fetchedAt.getTime()) || Number.isNaN(expiresAt.getTime())) {
    throw new EnrichmentValidationError('fetchedAt and expiresAt must be valid timestamps');
  }
  return {
    field: fact.field,
    value,
    sourceUrl,
    method: fact.method,
    confidence: fact.confidence,
    fetchedAt: fetchedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
}

const iso = (v: unknown) => new Date(v as string | number | Date).toISOString();

function rowToRun(r: any): EnrichmentRun {
  return {
    workspaceId: String(r.workspace_id),
    id: String(r.id),
    leadId: String(r.lead_id),
    status: r.status as EnrichmentRunStatus,
    startedAt: iso(r.started_at),
    finishedAt: r.finished_at ? iso(r.finished_at) : null,
    sourcesTried: Array.isArray(r.sources_tried) ? r.sources_tried : [],
    costInr: Number(r.cost_inr ?? 0),
    error: r.error ?? null,
  };
}

function rowToFact(r: any): EnrichmentFact {
  const method = (SOURCE_METHODS as readonly string[]).includes(r.method) ? (r.method as SourceMethod) : 'fake';
  return {
    field: String(r.field),
    value: r.value,
    sourceUrl: String(r.source_url),
    method,
    confidence: r.confidence as Confidence,
    fetchedAt: iso(r.fetched_at),
    expiresAt: iso(r.expires_at),
    runId: r.run_id ? String(r.run_id) : null,
  };
}

const asScoped = (db: Db | ScopedDb, ws?: string): ScopedDb => {
  const already = db as Partial<ScopedDb>;
  if (already.workspaceId !== undefined) return db as ScopedDb;
  if (!ws) throw new Error('workspaceId is required when passing an unscoped Db');
  return scoped(db, ws);
};

export async function getUsageSummary(db: ScopedDb, now: Date, tz: string): Promise<EnrichmentUsage> {
  const { dayStart, monthStart, timezone } = enrichmentWindows(now, tz);
  const rows = await db.query<{
    daily_runs: number;
    daily_inr: string | number;
    monthly_runs: number;
    monthly_inr: string | number;
  }>(
    `SELECT
       count(*) FILTER (WHERE started_at >= $1::timestamptz)::int AS daily_runs,
       coalesce(sum(cost_inr) FILTER (WHERE started_at >= $1::timestamptz), 0)::numeric AS daily_inr,
       count(*) FILTER (WHERE started_at >= $2::timestamptz)::int AS monthly_runs,
       coalesce(sum(cost_inr) FILTER (WHERE started_at >= $2::timestamptz), 0)::numeric AS monthly_inr
     FROM enrichment_runs
     WHERE workspace_id = $WS
       AND status IN ('running', 'completed', 'failed')`,
    [dayStart.toISOString(), monthStart.toISOString()],
  );
  const r = rows[0];
  return {
    dailyRuns: Number(r?.daily_runs ?? 0),
    dailyInr: Number(r?.daily_inr ?? 0),
    monthlyRuns: Number(r?.monthly_runs ?? 0),
    monthlyInr: Number(r?.monthly_inr ?? 0),
    dayStart: dayStart.toISOString(),
    monthStart: monthStart.toISOString(),
    timezone,
  };
}

export type ClaimRunResult =
  | { ok: true; run: EnrichmentRun }
  | { ok: false; reason: string; usage: EnrichmentUsage };

/**
 * Atomically checks daily/monthly run and INR caps (including `'running'` runs and `estimatedCostInr`)
 * and creates the `'running'` run row in one step so concurrent requests cannot race past the cap.
 */
export async function claimRunIfUnderCap(
  db: ScopedDb,
  opts: {
    id?: string;
    leadId: string;
    now: Date;
    settings: Pick<EnrichmentSettings, 'dailyCapRuns' | 'dailyCapInr' | 'monthlyCapRuns' | 'monthlyCapInr' | 'timezone'>;
    estimatedCostInr: number;
    sourcesTried?: SourceAttempt[];
  },
): Promise<ClaimRunResult> {
  if (!Number.isFinite(opts.estimatedCostInr) || opts.estimatedCostInr < 0) {
    throw new EnrichmentValidationError('estimatedCostInr must be a non-negative finite number');
  }
  return withWorkspaceEnrichmentLock(db.workspaceId, async () => {
    const id = opts.id ?? `erun_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const { dayStart, monthStart, timezone } = enrichmentWindows(opts.now, opts.settings.timezone);
    const inserted = await db.query(
      `WITH usage AS (
         SELECT
           count(*) FILTER (WHERE started_at >= $2::timestamptz)::int AS daily_runs,
           coalesce(sum(cost_inr) FILTER (WHERE started_at >= $2::timestamptz), 0)::numeric AS daily_inr,
           count(*) FILTER (WHERE started_at >= $3::timestamptz)::int AS monthly_runs,
           coalesce(sum(cost_inr) FILTER (WHERE started_at >= $3::timestamptz), 0)::numeric AS monthly_inr
         FROM enrichment_runs
         WHERE workspace_id = $WS
           AND status IN ('running', 'completed', 'failed')
       )
       INSERT INTO enrichment_runs (workspace_id, id, lead_id, status, started_at, sources_tried, cost_inr)
       SELECT $WS, $1, $4, 'running', $5::timestamptz, $6::jsonb, $7::numeric
       FROM usage
       WHERE usage.daily_runs < $8::int
         AND usage.monthly_runs < $9::int
         AND (usage.daily_inr + $7::numeric) <= ($10::numeric + 0.000001)
         AND (usage.monthly_inr + $7::numeric) <= ($11::numeric + 0.000001)
       RETURNING *`,
      [
        id,
        dayStart.toISOString(),
        monthStart.toISOString(),
        opts.leadId,
        opts.now.toISOString(),
        JSON.stringify(opts.sourcesTried ?? []),
        opts.estimatedCostInr,
        opts.settings.dailyCapRuns,
        opts.settings.monthlyCapRuns,
        opts.settings.dailyCapInr,
        opts.settings.monthlyCapInr,
      ],
    );
    if (inserted[0]) {
      return { ok: true, run: rowToRun(inserted[0]) };
    }
    const usage = await getUsageSummary(db, opts.now, timezone);
    const cap = checkCap(opts.settings, usage, opts.estimatedCostInr);
    return {
      ok: false,
      reason: cap.allowed ? 'Enrichment limit reached.' : cap.reason,
      usage,
    };
  });
}

export async function recordTerminalRun(
  db: ScopedDb,
  opts: {
    id?: string;
    leadId: string;
    status: 'skipped' | 'capped';
    now: Date;
    error: string;
    sourcesTried?: SourceAttempt[];
  },
): Promise<EnrichmentRun> {
  const id = opts.id ?? `erun_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const rows = await db.query(
    `INSERT INTO enrichment_runs (workspace_id, id, lead_id, status, started_at, finished_at, sources_tried, cost_inr, error)
     VALUES ($WS, $1, $2, $3, $4::timestamptz, $4::timestamptz, $5::jsonb, 0, $6)
     RETURNING *`,
    [id, opts.leadId, opts.status, opts.now.toISOString(), JSON.stringify(opts.sourcesTried ?? []), opts.error],
  );
  return rowToRun(rows[0]);
}

export async function finishRun(
  db: ScopedDb,
  runId: string,
  opts: {
    status: 'completed' | 'failed';
    finishedAt: Date;
    sourcesTried: SourceAttempt[];
    costInr: number;
    error?: string | null;
  },
): Promise<EnrichmentRun | null> {
  const rows = await db.query(
    `UPDATE enrichment_runs
     SET status = $2, finished_at = $3::timestamptz, sources_tried = $4::jsonb, cost_inr = $5::numeric, error = $6
     WHERE workspace_id = $WS AND id = $1
     RETURNING *`,
    [runId, opts.status, opts.finishedAt.toISOString(), JSON.stringify(opts.sourcesTried), opts.costInr, opts.error ?? null],
  );
  return rows[0] ? rowToRun(rows[0]) : null;
}

export async function getRun(db: ScopedDb, runId: string): Promise<EnrichmentRun | null> {
  const rows = await db.query(`SELECT * FROM enrichment_runs WHERE workspace_id = $WS AND id = $1`, [runId]);
  return rows[0] ? rowToRun(rows[0]) : null;
}

export async function listRuns(db: ScopedDb, opts: { leadId?: string; limit?: number } = {}): Promise<EnrichmentRun[]> {
  const limit = Math.min(Math.max(1, opts.limit ?? 50), 200);
  const rows = opts.leadId
    ? await db.query(
        `SELECT * FROM enrichment_runs WHERE workspace_id = $WS AND lead_id = $1 ORDER BY started_at DESC, id DESC LIMIT $2`,
        [opts.leadId, limit],
      )
    : await db.query(
        `SELECT * FROM enrichment_runs WHERE workspace_id = $WS ORDER BY started_at DESC, id DESC LIMIT $1`,
        [limit],
      );
  return rows.map(rowToRun);
}

export async function upsertFacts(
  db: ScopedDb,
  leadId: string,
  runId: string | null,
  facts: Omit<EnrichmentFact, 'runId'>[],
): Promise<EnrichmentFact[]> {
  const out: EnrichmentFact[] = [];
  for (const raw of facts) {
    const f = validateFactInput(raw);
    const rows = await db.query(
      `INSERT INTO enrichment_facts (workspace_id, lead_id, field, value, source_url, method, confidence, fetched_at, expires_at, run_id)
       VALUES ($WS, $1, $2, $3::jsonb, $4, $5, $6, $7::timestamptz, $8::timestamptz, $9)
       ON CONFLICT (workspace_id, lead_id, field, source_url) DO UPDATE SET
         value = EXCLUDED.value,
         method = EXCLUDED.method,
         confidence = EXCLUDED.confidence,
         fetched_at = EXCLUDED.fetched_at,
         expires_at = EXCLUDED.expires_at,
         run_id = EXCLUDED.run_id
       RETURNING *`,
      [leadId, f.field, JSON.stringify(f.value), f.sourceUrl, f.method, f.confidence, f.fetchedAt, f.expiresAt, runId],
    );
    out.push(rowToFact(rows[0]));
  }
  return out;
}

export async function getFacts(
  db: ScopedDb,
  leadId: string,
  opts: { now?: Date; includeExpired?: boolean; minConfidence?: Confidence } = {},
): Promise<EnrichmentFact[]> {
  const nowIso = (opts.now ?? new Date()).toISOString();
  const rows = opts.includeExpired
    ? await db.query(
        `SELECT * FROM enrichment_facts WHERE workspace_id = $WS AND lead_id = $1 ORDER BY fetched_at DESC, field, source_url`,
        [leadId],
      )
    : await db.query(
        `SELECT * FROM enrichment_facts WHERE workspace_id = $WS AND lead_id = $1 AND expires_at > $2::timestamptz ORDER BY fetched_at DESC, field, source_url`,
        [leadId, nowIso],
      );
  const facts = rows.map(rowToFact);
  if (!opts.minConfidence) return facts;
  const minRank = CONFIDENCE_RANK[opts.minConfidence];
  return facts.filter((f) => CONFIDENCE_RANK[f.confidence] >= minRank);
}

/** Returns non-expired (or all) enrichment facts resolved per field with primary + conflicting alternatives. */
export async function getResolvedFacts(
  db: ScopedDb,
  leadId: string,
  opts: { now?: Date; includeExpired?: boolean; minConfidence?: Confidence } = {},
): Promise<ResolvedFieldFacts[]> {
  const facts = await getFacts(db, leadId, opts);
  return resolveFactsByField(facts, opts);
}

const SUMMARY_PRIORITY = [
  'business_summary',
  'industry',
  'city',
  'state',
  'website',
  'size_band',
  'years_in_business',
  'booking_url',
  'business_phone',
  'business_email',
];

/**
 * Projects a compact summary of top non-expired facts meeting `minConfidence` onto `leads.attrs.enrichment`.
 */
export async function projectLeadSummary(
  db: ScopedDb,
  leadId: string,
  opts: { now: Date; minConfidence: Confidence; maxFields?: number },
): Promise<LeadEnrichmentSummary | null> {
  const resolved = await getResolvedFacts(db, leadId, { now: opts.now, minConfidence: opts.minConfidence });

  const maxFields = opts.maxFields ?? 8;
  const ordered = [...resolved].sort((a, b) => {
    const ai = SUMMARY_PRIORITY.indexOf(a.field);
    const bi = SUMMARY_PRIORITY.indexOf(b.field);
    if (ai >= 0 && bi >= 0) return ai - bi;
    if (ai >= 0) return -1;
    if (bi >= 0) return 1;
    const c = CONFIDENCE_RANK[b.primary.confidence] - CONFIDENCE_RANK[a.primary.confidence];
    return c !== 0 ? c : b.primary.fetchedAt.localeCompare(a.primary.fetchedAt);
  }).slice(0, maxFields);

  if (!ordered.length) {
    await db.query(`UPDATE leads SET attrs = attrs - 'enrichment' WHERE workspace_id = $WS AND id = $1`, [leadId]);
    return null;
  }

  const summary: LeadEnrichmentSummary = {
    updatedAt: opts.now.toISOString(),
    facts: Object.fromEntries(
      ordered.map((r) => [
        r.field,
        {
          value: r.primary.value,
          confidence: r.primary.confidence,
          sourceUrl: r.primary.sourceUrl,
          method: r.primary.method,
          fetchedAt: r.primary.fetchedAt,
          ...(r.alternatives.length > 0 ? { conflicts: r.alternatives.slice(0, 2) } : {}),
        },
      ]),
    ),
  };
  await db.query(
    `UPDATE leads SET attrs = jsonb_set(coalesce(attrs, '{}'::jsonb), '{enrichment}', $2::jsonb, true) WHERE workspace_id = $WS AND id = $1`,
    [leadId, JSON.stringify(summary)],
  );
  return summary;
}

/** Deletes all enriched facts for a lead and clears the lead's `attrs.enrichment` projection. */
export async function deleteFactsForLead(db: Db | ScopedDb, leadId: string, workspaceId?: string): Promise<void> {
  const s = asScoped(db, workspaceId);
  await s.query(`DELETE FROM enrichment_facts WHERE workspace_id = $WS AND lead_id = $1`, [leadId]);
  await s.query(`UPDATE leads SET attrs = attrs - 'enrichment' WHERE workspace_id = $WS AND id = $1`, [leadId]);
}

/** Deletes all enrichment facts, run history, and `attrs.enrichment` projection for a lead. */
export async function deleteEnrichmentForLead(db: Db | ScopedDb, leadId: string, workspaceId?: string): Promise<void> {
  const s = asScoped(db, workspaceId);
  await s.query(`DELETE FROM enrichment_facts WHERE workspace_id = $WS AND lead_id = $1`, [leadId]);
  await s.query(`DELETE FROM enrichment_runs WHERE workspace_id = $WS AND lead_id = $1`, [leadId]);
  await s.query(`UPDATE leads SET attrs = attrs - 'enrichment' WHERE workspace_id = $WS AND id = $1`, [leadId]);
}
