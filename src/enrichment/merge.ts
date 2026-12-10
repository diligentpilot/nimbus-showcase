import {
  CONFIDENCE_RANK,
  type Confidence,
  type EnrichmentFact,
  type FactAlternative,
  type ResolvedFieldFacts,
  type SourceMethod,
} from './types.js';

const SOURCE_PREFERENCE: Record<SourceMethod, number> = {
  website: 4,
  google_places: 3,
  grounded_search: 2,
  fake: 1,
};

/** Returns true when a fact's `expiresAt` timestamp is at or before `now` (or invalid). */
export function isFactExpired(fact: Pick<EnrichmentFact, 'expiresAt'>, now: Date = new Date()): boolean {
  const expMs = Date.parse(fact.expiresAt);
  if (Number.isNaN(expMs)) return true;
  return expMs <= now.getTime();
}

function normalizeUrlComparison(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    u.hash = '';
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const port = u.port ? `:${u.port}` : '';
    const path = u.pathname.replace(/\/+$/, '') || '';
    return `${u.protocol.toLowerCase()}//${host}${port}${path}${u.search}`;
  } catch {
    return null;
  }
}

/**
 * Normalizes a fact value for conflict comparison so trivial casing, whitespace,
 * URL trailing-slash/www, phone punctuation, or array-ordering differences match.
 */
export function normalizeValueForComparison(value: unknown, field?: string): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);

  if (typeof value === 'string') {
    const collapsed = value.replace(/\s+/g, ' ').trim().toLowerCase();
    if (!collapsed) return '';

    if (/^https?:\/\//i.test(collapsed)) {
      const normUrl = normalizeUrlComparison(collapsed);
      if (normUrl) return normUrl;
    }

    if (field === 'domain') {
      return collapsed.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
    }

    if (field === 'business_phone' || (field === undefined && /^[\d+\s().-]{7,30}$/.test(collapsed))) {
      const digits = collapsed.replace(/\D/g, '');
      if (digits.length >= 7) return digits;
    }

    return collapsed;
  }

  if (Array.isArray(value)) {
    const normalizedItems = value
      .map((item) => normalizeValueForComparison(item, field))
      .filter((s) => s.length > 0);
    const uniqueSorted = [...new Set(normalizedItems)].sort();
    return JSON.stringify(uniqueSorted);
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k.toLowerCase(), normalizeValueForComparison(v)]);
    return JSON.stringify(entries);
  }

  return String(value);
}

/** Returns true when two enrichment values represent substantively different facts. */
export function valuesConflict(a: unknown, b: unknown, field?: string): boolean {
  return normalizeValueForComparison(a, field) !== normalizeValueForComparison(b, field);
}

function compareFactsForResolution(a: EnrichmentFact, b: EnrichmentFact): number {
  const confDiff = (CONFIDENCE_RANK[b.confidence] ?? 0) - (CONFIDENCE_RANK[a.confidence] ?? 0);
  if (confDiff !== 0) return confDiff;

  const aMs = Date.parse(a.fetchedAt);
  const bMs = Date.parse(b.fetchedAt);
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs) && aMs !== bMs) {
    return bMs - aMs;
  }
  const fetchedDiff = b.fetchedAt.localeCompare(a.fetchedAt);
  if (fetchedDiff !== 0) return fetchedDiff;

  const srcDiff = (SOURCE_PREFERENCE[b.method] ?? 0) - (SOURCE_PREFERENCE[a.method] ?? 0);
  if (srcDiff !== 0) return srcDiff;

  return a.sourceUrl.localeCompare(b.sourceUrl);
}

export interface MergeFactsOptions {
  now?: Date;
  includeExpired?: boolean;
  minConfidence?: Confidence;
}

/**
 * Filters, ranks, and merges enrichment facts per field, picking a deterministic
 * primary fact and preserving distinct conflicting alternatives side by side.
 */
export function resolveFactsByField(
  facts: EnrichmentFact[],
  opts: MergeFactsOptions = {},
): ResolvedFieldFacts[] {
  const now = opts.now ?? new Date();
  const minRank = opts.minConfidence ? CONFIDENCE_RANK[opts.minConfidence] : 0;

  const byField = new Map<string, EnrichmentFact[]>();
  for (const f of facts) {
    if (!opts.includeExpired && isFactExpired(f, now)) continue;
    if (minRank > 0 && (CONFIDENCE_RANK[f.confidence] ?? 0) < minRank) continue;
    const list = byField.get(f.field);
    if (list) list.push(f);
    else byField.set(f.field, [f]);
  }

  const resolved: ResolvedFieldFacts[] = [];
  for (const [field, group] of byField.entries()) {
    const sorted = [...group].sort(compareFactsForResolution);
    const primary = sorted[0]!;
    const primaryNorm = normalizeValueForComparison(primary.value, field);

    const seenNorms = new Set<string>([primaryNorm]);
    const alternatives: FactAlternative[] = [];
    for (const candidate of sorted.slice(1)) {
      const norm = normalizeValueForComparison(candidate.value, field);
      if (seenNorms.has(norm)) continue;
      seenNorms.add(norm);
      alternatives.push({
        value: candidate.value,
        confidence: candidate.confidence,
        sourceUrl: candidate.sourceUrl,
        method: candidate.method,
        fetchedAt: candidate.fetchedAt,
      });
    }

    resolved.push({
      field,
      primary,
      alternatives,
      hasConflict: alternatives.length > 0,
      all: sorted,
    });
  }

  return resolved;
}

export const mergeFacts = resolveFactsByField;
