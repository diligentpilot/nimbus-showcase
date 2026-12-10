import type { Db } from '../db.js';
import { DEFAULT_TZ, validTz } from '../agents/model.js';
import { localYmd, startOfLocalDay } from '../ops/ui-api.js';
import { scoped } from '../tenancy/scope.js';
import {
  CONFIDENCE_LEVELS,
  SOURCE_METHODS,
  type Confidence,
  type EnrichmentSettings,
  type EnrichmentUsage,
  type SourceMethod,
} from './types.js';

// Stored as plain rows in the workspace `settings` table (not whitelisted in src/settings/schema.ts), matching src/sending.ts.
export const ENRICHMENT_ENABLED_KEY = 'ENRICHMENT_ENABLED';
export const ENRICHMENT_CONFIDENCE_KEY = 'ENRICHMENT_CONFIDENCE_THRESHOLD';
export const ENRICHMENT_DAILY_RUNS_KEY = 'ENRICHMENT_DAILY_CAP_RUNS';
export const ENRICHMENT_DAILY_INR_KEY = 'ENRICHMENT_DAILY_CAP_INR';
export const ENRICHMENT_MONTHLY_RUNS_KEY = 'ENRICHMENT_MONTHLY_CAP_RUNS';
export const ENRICHMENT_MONTHLY_INR_KEY = 'ENRICHMENT_MONTHLY_CAP_INR';
export const ENRICHMENT_ALLOWED_SOURCES_KEY = 'ENRICHMENT_ALLOWED_SOURCES';
export const ENRICHMENT_TTL_DAYS_KEY = 'ENRICHMENT_TTL_DAYS';
export const ENRICHMENT_TIMEZONE_KEY = 'ENRICHMENT_TIMEZONE';

/**
 * Default workspace enrichment configuration.
 * `enabled` defaults to `true` as a master switch because enrichment runs only start when the owner asks (Phase 4),
 * never automatically when contacts are imported.
 */
export const DEFAULT_ENRICHMENT_SETTINGS: EnrichmentSettings = {
  enabled: true,
  confidenceThreshold: 'medium',
  dailyCapRuns: 50,
  dailyCapInr: 100,
  monthlyCapRuns: 500,
  monthlyCapInr: 1000,
  allowedSources: ['website', 'grounded_search'],
  ttlDays: 30,
  timezone: DEFAULT_TZ,
};

function parseNonNegNumber(raw: string | undefined, fallback: number, intOnly = false): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  if (intOnly && !Number.isInteger(n)) return fallback;
  return n;
}

function parseConfidence(raw: string | undefined, fallback: Confidence): Confidence {
  return (CONFIDENCE_LEVELS as readonly string[]).includes(raw ?? '') ? (raw as Confidence) : fallback;
}

function parseSources(raw: string | undefined, fallback: SourceMethod[]): SourceMethod[] {
  if (!raw) return [...fallback];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...fallback];
    const valid = parsed.filter((s): s is SourceMethod => typeof s === 'string' && (SOURCE_METHODS as readonly string[]).includes(s));
    return [...new Set(valid)];
  } catch {
    return [...fallback];
  }
}

export async function readEnrichmentSettings(db: Db, ws: string): Promise<EnrichmentSettings> {
  const s = scoped(db, ws);
  const rows = await s.query<{ key: string; value: string }>(
    `SELECT key, value FROM settings WHERE workspace_id = $WS AND key = ANY($1::text[])`,
    [[
      ENRICHMENT_ENABLED_KEY,
      ENRICHMENT_CONFIDENCE_KEY,
      ENRICHMENT_DAILY_RUNS_KEY,
      ENRICHMENT_DAILY_INR_KEY,
      ENRICHMENT_MONTHLY_RUNS_KEY,
      ENRICHMENT_MONTHLY_INR_KEY,
      ENRICHMENT_ALLOWED_SOURCES_KEY,
      ENRICHMENT_TTL_DAYS_KEY,
      ENRICHMENT_TIMEZONE_KEY,
      'TZ',
    ]],
  );
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const rawTz = map.get(ENRICHMENT_TIMEZONE_KEY) ?? map.get('TZ');
  const timezone = validTz(rawTz) ? rawTz : DEFAULT_ENRICHMENT_SETTINGS.timezone;

  return {
    enabled: map.get(ENRICHMENT_ENABLED_KEY) === 'false' ? false : DEFAULT_ENRICHMENT_SETTINGS.enabled,
    confidenceThreshold: parseConfidence(map.get(ENRICHMENT_CONFIDENCE_KEY), DEFAULT_ENRICHMENT_SETTINGS.confidenceThreshold),
    dailyCapRuns: parseNonNegNumber(map.get(ENRICHMENT_DAILY_RUNS_KEY), DEFAULT_ENRICHMENT_SETTINGS.dailyCapRuns, true),
    dailyCapInr: parseNonNegNumber(map.get(ENRICHMENT_DAILY_INR_KEY), DEFAULT_ENRICHMENT_SETTINGS.dailyCapInr),
    monthlyCapRuns: parseNonNegNumber(map.get(ENRICHMENT_MONTHLY_RUNS_KEY), DEFAULT_ENRICHMENT_SETTINGS.monthlyCapRuns, true),
    monthlyCapInr: parseNonNegNumber(map.get(ENRICHMENT_MONTHLY_INR_KEY), DEFAULT_ENRICHMENT_SETTINGS.monthlyCapInr),
    allowedSources: parseSources(map.get(ENRICHMENT_ALLOWED_SOURCES_KEY), DEFAULT_ENRICHMENT_SETTINGS.allowedSources),
    ttlDays: Math.max(1, parseNonNegNumber(map.get(ENRICHMENT_TTL_DAYS_KEY), DEFAULT_ENRICHMENT_SETTINGS.ttlDays, true)),
    timezone,
  };
}

export async function writeEnrichmentSettings(db: Db, ws: string, patch: Partial<EnrichmentSettings>): Promise<EnrichmentSettings> {
  const s = scoped(db, ws);
  const pairs: [string, string][] = [];

  if (patch.enabled !== undefined) {
    pairs.push([ENRICHMENT_ENABLED_KEY, patch.enabled ? 'true' : 'false']);
  }
  if (patch.confidenceThreshold !== undefined) {
    if (!(CONFIDENCE_LEVELS as readonly string[]).includes(patch.confidenceThreshold)) {
      throw new Error(`Invalid confidence threshold: ${String(patch.confidenceThreshold)}`);
    }
    pairs.push([ENRICHMENT_CONFIDENCE_KEY, patch.confidenceThreshold]);
  }
  const numChecks: [keyof EnrichmentSettings, string, boolean][] = [
    ['dailyCapRuns', ENRICHMENT_DAILY_RUNS_KEY, true],
    ['dailyCapInr', ENRICHMENT_DAILY_INR_KEY, false],
    ['monthlyCapRuns', ENRICHMENT_MONTHLY_RUNS_KEY, true],
    ['monthlyCapInr', ENRICHMENT_MONTHLY_INR_KEY, false],
    ['ttlDays', ENRICHMENT_TTL_DAYS_KEY, true],
  ];
  for (const [prop, key, intOnly] of numChecks) {
    const val = patch[prop];
    if (val === undefined) continue;
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || (intOnly && !Number.isInteger(val))) {
      throw new Error(`Invalid ${prop}: ${String(val)}`);
    }
    if (prop === 'ttlDays' && val < 1) throw new Error('ttlDays must be at least 1');
    pairs.push([key, String(val)]);
  }
  if (patch.allowedSources !== undefined) {
    const valid = patch.allowedSources.filter((src) => (SOURCE_METHODS as readonly string[]).includes(src));
    if (valid.length !== patch.allowedSources.length) {
      throw new Error('Invalid allowedSources entry');
    }
    pairs.push([ENRICHMENT_ALLOWED_SOURCES_KEY, JSON.stringify([...new Set(valid)])]);
  }
  if (patch.timezone !== undefined) {
    if (!validTz(patch.timezone)) throw new Error(`Invalid timezone: ${String(patch.timezone)}`);
    pairs.push([ENRICHMENT_TIMEZONE_KEY, patch.timezone]);
  }

  for (const [key, value] of pairs) {
    await s.query(
      `INSERT INTO settings (workspace_id, key, value, is_secret, updated_at)
       VALUES ($WS, $1, $2, false, now())
       ON CONFLICT (workspace_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [key, value],
    );
    await s.query(`INSERT INTO settings_audit (workspace_id, key, action) VALUES ($WS, $1, 'set')`, [key]);
  }
  return readEnrichmentSettings(db, ws);
}

/** Local calendar day and calendar month starts (UTC instants) in the workspace's timezone. */
export function enrichmentWindows(now: Date, tz: string): { dayStart: Date; monthStart: Date; timezone: string } {
  const safeTz = validTz(tz) ? tz : DEFAULT_TZ;
  const [y, m, d] = localYmd(now, safeTz);
  return {
    dayStart: startOfLocalDay(y, m, d, safeTz),
    monthStart: startOfLocalDay(y, m, 1, safeTz),
    timezone: safeTz,
  };
}

export type CapDecision = { allowed: true } | { allowed: false; reason: string };

/**
 * Checks daily and monthly run counts and INR caps before starting a run.
 * Takes `estimatedCostInr` so a run whose estimate alone would exceed an INR cap is refused upfront.
 */
export function checkCap(
  settings: Pick<EnrichmentSettings, 'dailyCapRuns' | 'dailyCapInr' | 'monthlyCapRuns' | 'monthlyCapInr'>,
  usage: Pick<EnrichmentUsage, 'dailyRuns' | 'dailyInr' | 'monthlyRuns' | 'monthlyInr'>,
  estimatedCostInr: number,
): CapDecision {
  if (!Number.isFinite(estimatedCostInr) || estimatedCostInr < 0) {
    return { allowed: false, reason: 'Invalid estimated cost for enrichment.' };
  }
  if (usage.dailyRuns >= settings.dailyCapRuns) {
    return { allowed: false, reason: 'Daily enrichment limit reached.' };
  }
  if (usage.monthlyRuns >= settings.monthlyCapRuns) {
    return { allowed: false, reason: 'Monthly enrichment limit reached.' };
  }
  if (usage.dailyInr + estimatedCostInr > settings.dailyCapInr + 1e-9) {
    return { allowed: false, reason: 'Daily enrichment spend limit would be exceeded.' };
  }
  if (usage.monthlyInr + estimatedCostInr > settings.monthlyCapInr + 1e-9) {
    return { allowed: false, reason: 'Monthly enrichment spend limit would be exceeded.' };
  }
  return { allowed: true };
}
