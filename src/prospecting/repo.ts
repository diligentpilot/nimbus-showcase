import { randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import { getUsageSummary } from '../enrichment/repo.js';
import { DEFAULT_ENRICHMENT_SETTINGS, enrichmentWindows, readEnrichmentSettings } from '../enrichment/settings.js';
import type { Confidence } from '../enrichment/types.js';
import { scoped, type ScopedDb } from '../tenancy/scope.js';
import { assessCandidateContactability, summarizeContactability } from './contactability.js';
import { PROSPECT_HARD_MAX_RESULTS } from './places.js';
import type {
  ContactabilityAssessment,
  ContactabilitySummary,
  EvidenceBasis,
  ProspectMatchVerdict,
  ProspectSourceKind,
} from './types.js';

export const PROSPECTING_DAILY_SEARCHES_KEY = 'PROSPECTING_DAILY_CAP_SEARCHES';
export const PROSPECTING_DAILY_RESULTS_ADDED_KEY = 'PROSPECTING_DAILY_CAP_RESULTS_ADDED';

export const DEFAULT_PROSPECTING_DAILY_CAP_SEARCHES = 20;
export const DEFAULT_PROSPECTING_DAILY_CAP_RESULTS_ADDED = 200;
export const PROSPECT_SEARCH_TTL_DAYS = 7;

export interface ProspectingSettings {
  dailyCapSearches: number;
  dailyCapResultsAdded: number;
  dailyCapInr: number;
  monthlyCapInr: number;
  timezone: string;
}

export interface ProspectingUsage {
  dailySearches: number;
  dailyResultsAdded: number;
  dailyInr: number;
  monthlyInr: number;
  dayStart: string;
  monthStart: string;
  timezone: string;
}

export interface ProspectFilterState {
  mustHaveWebsite: boolean;
  includeMaybe: boolean;
  includeDuplicates: boolean;
  maxCount: number;
}

export interface ProspectSearchSourceSummary {
  source: ProspectSourceKind;
  totalFound: number;
  matchedCount: number;
  maybeCount: number;
  droppedCount: number;
  existingDuplicateCount: number;
  addedCount: number;
  filters: ProspectFilterState;
  /** The filter state of the original search; `reset` goes back to it. Written by the first refine. */
  baseFilters?: ProspectFilterState;
  note?: string;
}

export interface StoredProspectCandidate {
  id: string;
  searchId: string;
  rank: number;
  source: ProspectSourceKind;
  sourceId: string;
  sourceUrl: string | null;
  name: string;
  address: string | null;
  city: string | null;
  state: string | null;
  phone: string | null;
  website: string | null;
  categories: string[];
  match: ProspectMatchVerdict;
  matchReason: string;
  confidence: Confidence;
  evidenceBasis: EvidenceBasis;
  duplicateOfLeadId: string | null;
  selected: boolean;
  excluded: boolean;
  leadId: string | null;
  addedAt: string | null;
  email: string | null;
  contactability: ContactabilityAssessment;
  rating: number | null;
  /** Google review count (display field: null once the listing details expire). */
  reviewCount: number | null;
  displayExpiresAt: string;
  displayExpired: boolean;
}

export interface StoredProspectSearch {
  id: string;
  userId: string;
  query: string;
  location: string;
  status: 'open' | 'added' | 'expired';
  requestedCount: number;
  createdAt: string;
  expiresAt: string;
  costInr: number;
  sourceSummary: ProspectSearchSourceSummary;
}

export interface ProspectSearchSnapshot {
  search: StoredProspectSearch;
  candidates: StoredProspectCandidate[];
  selectedCandidates: StoredProspectCandidate[];
  contactability: ContactabilitySummary;
}

export interface RefineProspectFilters {
  mustHaveWebsite?: boolean;
  includeMaybe?: boolean;
  includeDuplicates?: boolean;
  dropCandidateIds?: string[];
  keepCandidateIds?: string[];
  dropFirstN?: number;
  count?: number;
  /** Start again from the full candidate list (clears every earlier narrowing) before applying the other filters of this call. */
  reset?: boolean;
  /** Structured filters (code only, no model). Terms inside one list are OR; different filters are AND. Case-insensitive substrings. */
  areaContains?: string[];
  excludeAreaContains?: string[];
  minRating?: number;
  minReviews?: number;
  mustHaveEmail?: boolean;
  mustHavePhone?: boolean;
  reachableBy?: 'whatsapp' | 'call' | 'email';
  nameContains?: string[];
  nameExcludes?: string[];
  categoryContains?: string[];
  matchAtLeast?: 'yes' | 'maybe';
}

export type ProspectFilterKey =
  | 'areaContains' | 'excludeAreaContains' | 'minRating' | 'minReviews' | 'mustHaveEmail' | 'mustHavePhone'
  | 'reachableBy' | 'nameContains' | 'nameExcludes' | 'categoryContains' | 'matchAtLeast';

export interface RefineProspectOutcome {
  snapshot: ProspectSearchSnapshot;
  /** People on the card before and after this call. */
  before: number;
  after: number;
  /** How many each filter removed (a person is counted once, at the first filter that removed them). Only filters that removed someone. */
  removed: Partial<Record<ProspectFilterKey, number>>;
  /** People that matched everything but were cut by the count limit. */
  trimmedToCount: number;
  reset: boolean;
}

const hay = (...parts: Array<string | null | undefined>) => parts.filter(Boolean).join(' | ').toLowerCase();
const anyTerm = (h: string, terms: string[]) => terms.some((t) => t.trim() && h.includes(t.trim().toLowerCase()));

/** The first structured filter that removes this candidate, or null when it passes all of them. Pure and deterministic. */
export function failedProspectFilter(c: StoredProspectCandidate, f: RefineProspectFilters): ProspectFilterKey | null {
  const area = hay(c.address, c.city, c.state);
  if (f.areaContains?.length && !anyTerm(area, f.areaContains)) return 'areaContains';
  if (f.excludeAreaContains?.length && anyTerm(area, f.excludeAreaContains)) return 'excludeAreaContains';
  if (f.minRating !== undefined && !(c.rating !== null && c.rating >= f.minRating)) return 'minRating';
  if (f.minReviews !== undefined && !(c.reviewCount !== null && c.reviewCount >= f.minReviews)) return 'minReviews';
  if (f.mustHaveEmail && !c.contactability.email) return 'mustHaveEmail';
  if (f.mustHavePhone && !c.phone) return 'mustHavePhone';
  if (f.reachableBy && !c.contactability[f.reachableBy]) return 'reachableBy';
  const name = c.name.toLowerCase();
  if (f.nameContains?.length && !anyTerm(name, f.nameContains)) return 'nameContains';
  if (f.nameExcludes?.length && anyTerm(name, f.nameExcludes)) return 'nameExcludes';
  if (f.categoryContains?.length && !anyTerm(hay(...c.categories), f.categoryContains)) return 'categoryContains';
  if (f.matchAtLeast === 'yes' && c.match !== 'yes') return 'matchAtLeast';
  return null;
}

export interface NewProspectCandidateInput {
  id?: string;
  rank: number;
  source: ProspectSourceKind;
  sourceId: string;
  sourceUrl: string | null;
  name: string;
  address: string | null;
  city: string | null;
  state: string | null;
  phone: string | null;
  website: string | null;
  categories: string[];
  match: ProspectMatchVerdict;
  matchReason: string;
  confidence: Confidence;
  evidenceBasis: EvidenceBasis;
  duplicateOfLeadId: string | null;
  selected: boolean;
  excluded?: boolean;
  email: string | null;
  contactability: ContactabilityAssessment;
  rating?: number | null;
  reviewCount?: number | null;
  displayExpiresAt: string;
}

function asScoped(db: Db | ScopedDb, workspaceId?: string): ScopedDb {
  if ('raw' in db && typeof db.workspaceId === 'string') return db;
  if (!workspaceId) throw new Error('workspaceId is required when passing unscoped Db');
  return scoped(db, workspaceId);
}

function parseNonNegInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function parseJsonObject<T extends Record<string, unknown>>(raw: unknown, fallback: T): T {
  if (!raw) return fallback;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as T) : fallback;
    } catch {
      return fallback;
    }
  }
  return typeof raw === 'object' ? (raw as T) : fallback;
}

function parseStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string');
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  }
  return [];
}

function defaultSummary(requestedCount: number): ProspectSearchSourceSummary {
  return {
    source: 'google_places',
    totalFound: 0,
    matchedCount: 0,
    maybeCount: 0,
    droppedCount: 0,
    existingDuplicateCount: 0,
    addedCount: 0,
    filters: {
      mustHaveWebsite: false,
      includeMaybe: true,
      includeDuplicates: false,
      maxCount: requestedCount,
    },
  };
}

function rowToSearch(r: Record<string, unknown>): StoredProspectSearch {
  const requestedCount = Number(r.requested_count ?? 20);
  const rawSummary = parseJsonObject<Partial<ProspectSearchSourceSummary>>(r.source_summary, {});
  const def = defaultSummary(requestedCount);
  return {
    id: String(r.id),
    userId: String(r.user_id),
    query: String(r.query),
    location: String(r.location),
    status: String(r.status) as StoredProspectSearch['status'],
    requestedCount,
    createdAt: new Date(String(r.created_at)).toISOString(),
    expiresAt: new Date(String(r.expires_at)).toISOString(),
    costInr: Number(r.cost_inr ?? 0),
    sourceSummary: {
      ...def,
      ...rawSummary,
      filters: { ...def.filters, ...(rawSummary.filters ?? {}) },
    },
  };
}

function rowToCandidate(r: Record<string, unknown>, nowMs: number): StoredProspectCandidate {
  const displayExpiresAt = new Date(String(r.display_expires_at)).toISOString();
  const displayExpired = Date.parse(displayExpiresAt) <= nowMs;
  const phone = displayExpired ? null : r.phone == null ? null : String(r.phone);
  const email = displayExpired ? null : r.email == null ? null : String(r.email);
  const rawContact = parseJsonObject<Partial<ContactabilityAssessment> & { reviewCount?: number }>(r.contactability, {});
  const contactability: ContactabilityAssessment =
    typeof rawContact.phoneKind === 'string' && !displayExpired
      ? {
          ...rawContact,
          phoneKind: rawContact.phoneKind,
          whatsapp: Boolean(rawContact.whatsapp),
          call: Boolean(rawContact.call),
          email: Boolean(rawContact.email),
          emailAddress: rawContact.emailAddress ?? email,
          channels: Array.isArray(rawContact.channels) ? rawContact.channels : [],
          isHeuristic: true,
        }
      : assessCandidateContactability({ phone }, { websiteEmail: email });

  const sourceId = String(r.source_id);
  const tail = sourceId.slice(-6) || String(r.id).slice(-6);
  return {
    id: String(r.id),
    searchId: String(r.search_id),
    rank: Number(r.rank ?? 0),
    source: String(r.source) as ProspectSourceKind,
    sourceId,
    sourceUrl: displayExpired ? null : r.source_url == null ? null : String(r.source_url),
    name: displayExpired ? `Expired listing (${tail})` : String(r.name),
    address: displayExpired ? null : r.address == null ? null : String(r.address),
    city: r.city == null ? null : String(r.city),
    state: r.state == null ? null : String(r.state),
    phone,
    website: displayExpired ? null : r.website == null ? null : String(r.website),
    categories: displayExpired ? [] : parseStringArray(r.categories),
    match: String(r.match) as ProspectMatchVerdict,
    matchReason: displayExpired ? 'Listing display details expired; run a fresh search to refresh.' : String(r.match_reason),
    confidence: String(r.confidence) as Confidence,
    evidenceBasis: String(r.evidence_basis) as EvidenceBasis,
    duplicateOfLeadId: r.duplicate_of_lead_id == null ? null : String(r.duplicate_of_lead_id),
    selected: Boolean(r.selected),
    excluded: Boolean(r.excluded),
    leadId: r.lead_id == null ? null : String(r.lead_id),
    addedAt: r.added_at == null ? null : new Date(String(r.added_at)).toISOString(),
    email,
    contactability,
    rating: displayExpired || r.rating == null ? null : Number(r.rating),
    // kept inside the contactability JSON (no new column): a display field, hidden once the listing details expire
    reviewCount: displayExpired || typeof rawContact.reviewCount !== 'number' ? null : rawContact.reviewCount,
    displayExpiresAt,
    displayExpired,
  };
}

export async function readProspectingSettings(db: Db, ws: string): Promise<ProspectingSettings> {
  const [enrich, rows] = await Promise.all([
    readEnrichmentSettings(db, ws),
    scoped(db, ws).query<{ key: string; value: string }>(
      `SELECT key, value FROM settings WHERE workspace_id = $WS AND key = ANY($1::text[])`,
      [[PROSPECTING_DAILY_SEARCHES_KEY, PROSPECTING_DAILY_RESULTS_ADDED_KEY]],
    ),
  ]);
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return {
    dailyCapSearches: parseNonNegInt(map.get(PROSPECTING_DAILY_SEARCHES_KEY), DEFAULT_PROSPECTING_DAILY_CAP_SEARCHES),
    dailyCapResultsAdded: parseNonNegInt(
      map.get(PROSPECTING_DAILY_RESULTS_ADDED_KEY),
      DEFAULT_PROSPECTING_DAILY_CAP_RESULTS_ADDED,
    ),
    dailyCapInr: enrich.dailyCapInr,
    monthlyCapInr: enrich.monthlyCapInr,
    timezone: enrich.timezone,
  };
}

export async function getProspectingUsage(
  db: Db | ScopedDb,
  now: Date,
  timezone?: string,
  workspaceId?: string,
): Promise<ProspectingUsage> {
  const s = asScoped(db, workspaceId);
  const { dayStart, monthStart, timezone: resolvedTz } = enrichmentWindows(now, timezone ?? DEFAULT_ENRICHMENT_SETTINGS.timezone);

  const [enrichUsage, searchRows, addedRows] = await Promise.all([
    getUsageSummary(s, now, resolvedTz),
    s.query<{ daily_searches: number; daily_inr: string; monthly_inr: string }>(
      `SELECT
         count(*) FILTER (WHERE created_at >= $1::timestamptz)::int AS daily_searches,
         coalesce(sum(cost_inr) FILTER (WHERE created_at >= $1::timestamptz), 0)::numeric AS daily_inr,
         coalesce(sum(cost_inr) FILTER (WHERE created_at >= $2::timestamptz), 0)::numeric AS monthly_inr
       FROM prospect_searches
       WHERE workspace_id = $WS`,
      [dayStart.toISOString(), monthStart.toISOString()],
    ),
    s.query<{ added_today: number }>(
      `SELECT count(*)::int AS added_today
       FROM prospect_candidates
       WHERE workspace_id = $WS AND lead_id IS NOT NULL AND added_at >= $1::timestamptz`,
      [dayStart.toISOString()],
    ),
  ]);

  const sr = searchRows[0];
  const ar = addedRows[0];
  return {
    dailySearches: Number(sr?.daily_searches ?? 0),
    dailyResultsAdded: Number(ar?.added_today ?? 0),
    dailyInr: Math.round((enrichUsage.dailyInr + Number(sr?.daily_inr ?? 0)) * 10000) / 10000,
    monthlyInr: Math.round((enrichUsage.monthlyInr + Number(sr?.monthly_inr ?? 0)) * 10000) / 10000,
    dayStart: dayStart.toISOString(),
    monthStart: monthStart.toISOString(),
    timezone: resolvedTz,
  };
}

export async function purgeExpiredProspectSearches(
  db: Db | ScopedDb,
  now: Date,
  workspaceId?: string,
): Promise<number> {
  const s = asScoped(db, workspaceId);
  const nowIso = now.toISOString();
  // Remove unlinked display rows for expired searches while keeping prospect_searches.cost_inr for monthly cap accounting.
  await s.query(
    `DELETE FROM prospect_candidates
     WHERE workspace_id = $WS
       AND lead_id IS NULL
       AND search_id IN (
         SELECT id FROM prospect_searches WHERE workspace_id = $WS AND expires_at <= $1::timestamptz
       )`,
    [nowIso],
  );
  const expired = await s.query<{ id: string }>(
    `UPDATE prospect_searches
     SET status = 'expired'
     WHERE workspace_id = $WS AND status <> 'expired' AND expires_at <= $1::timestamptz
     RETURNING id`,
    [nowIso],
  );
  return expired.length;
}

export async function createProspectSearch(
  db: Db | ScopedDb,
  opts: {
    id?: string;
    userId: string;
    query: string;
    location: string;
    requestedCount: number;
    now: Date;
    expiresAt?: Date;
    costInr: number;
    sourceSummary: ProspectSearchSourceSummary;
    candidates: NewProspectCandidateInput[];
  },
  workspaceId?: string,
): Promise<ProspectSearchSnapshot> {
  const s = asScoped(db, workspaceId);
  await purgeExpiredProspectSearches(s, opts.now);

  const searchId = opts.id ?? `psearch_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const requestedCount = Math.min(Math.max(1, Math.floor(opts.requestedCount)), PROSPECT_HARD_MAX_RESULTS);
  const expiresAt = opts.expiresAt ?? new Date(opts.now.getTime() + PROSPECT_SEARCH_TTL_DAYS * 86_400_000);

  await s.query(
    `INSERT INTO prospect_searches (
       workspace_id, id, user_id, query, location, status, requested_count,
       created_at, expires_at, cost_inr, source_summary
     ) VALUES ($WS, $1, $2, $3, $4, 'open', $5, $6::timestamptz, $7::timestamptz, $8::numeric, $9::jsonb)`,
    [
      searchId,
      opts.userId,
      opts.query,
      opts.location,
      requestedCount,
      opts.now.toISOString(),
      expiresAt.toISOString(),
      opts.costInr,
      JSON.stringify(opts.sourceSummary),
    ],
  );

  for (let i = 0; i < opts.candidates.length; i++) {
    const c = opts.candidates[i]!;
    const cid = c.id ?? `pc_${String(i + 1).padStart(3, '0')}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    await s.query(
      `INSERT INTO prospect_candidates (
         workspace_id, search_id, id, rank, source, source_id, source_url,
         name, address, city, state, phone, website, categories,
         match, match_reason, confidence, evidence_basis,
         duplicate_of_lead_id, selected, excluded, lead_id, added_at,
         email, contactability, rating, display_expires_at
       ) VALUES (
         $WS, $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10, $11, $12, $13::jsonb,
         $14, $15, $16, $17,
         $18, $19, $20, NULL, NULL,
         $21, $22::jsonb, $23, $24::timestamptz
       )`,
      [
        searchId,
        cid,
        c.rank,
        c.source,
        c.sourceId,
        c.sourceUrl,
        c.name,
        c.address,
        c.city,
        c.state,
        c.phone,
        c.website,
        JSON.stringify(c.categories ?? []),
        c.match,
        c.matchReason,
        c.confidence,
        c.evidenceBasis,
        c.duplicateOfLeadId,
        c.selected,
        Boolean(c.excluded),
        c.email,
        JSON.stringify({ ...c.contactability, ...(typeof c.reviewCount === 'number' ? { reviewCount: c.reviewCount } : {}) }),
        c.rating ?? null,
        c.displayExpiresAt,
      ],
    );
  }

  return (await getProspectSearch(s, searchId, opts.now))!;
}

export async function getProspectSearch(
  db: Db | ScopedDb,
  searchId: string,
  now: Date,
  workspaceId?: string,
): Promise<ProspectSearchSnapshot | null> {
  const s = asScoped(db, workspaceId);
  if (!searchId || searchId.length > 80) return null;
  await purgeExpiredProspectSearches(s, now);

  const sRows = await s.query(
    `SELECT * FROM prospect_searches WHERE workspace_id = $WS AND id = $1 AND expires_at > $2::timestamptz`,
    [searchId, now.toISOString()],
  );
  if (!sRows[0]) return null;

  const search = rowToSearch(sRows[0]);
  const cRows = await s.query(
    `SELECT * FROM prospect_candidates WHERE workspace_id = $WS AND search_id = $1 ORDER BY rank ASC, id ASC`,
    [searchId],
  );
  const nowMs = now.getTime();
  const candidates = cRows.map((r) => rowToCandidate(r, nowMs));
  const selectedCandidates = candidates.filter((c) => c.selected);
  return {
    search,
    candidates,
    selectedCandidates,
    contactability: summarizeContactability(selectedCandidates.map((c) => c.contactability)),
  };
}

export async function refineProspectSearch(
  db: Db | ScopedDb,
  searchId: string,
  filters: RefineProspectFilters,
  now: Date,
  workspaceId?: string,
): Promise<ProspectSearchSnapshot | null> {
  return (await refineProspectSearchDetailed(db, searchId, filters, now, workspaceId))?.snapshot ?? null;
}

const STRUCTURED_KEYS: ProspectFilterKey[] = [
  'areaContains', 'excludeAreaContains', 'minRating', 'minReviews', 'mustHaveEmail', 'mustHavePhone',
  'reachableBy', 'nameContains', 'nameExcludes', 'categoryContains', 'matchAtLeast',
];

/**
 * Narrow a search. Every call narrows the CURRENT selection (what the card shows); `reset: true` starts again from the full list.
 * Structured filters are applied in code; what they remove stays removed (excluded) so the next call composes on top of it.
 */
export async function refineProspectSearchDetailed(
  db: Db | ScopedDb,
  searchId: string,
  filters: RefineProspectFilters,
  now: Date,
  workspaceId?: string,
): Promise<RefineProspectOutcome | null> {
  const s = asScoped(db, workspaceId);
  const current = await getProspectSearch(s, searchId, now);
  if (!current) return null;

  const summary0 = current.search.sourceSummary;
  const baseFilters: ProspectFilterState = summary0.baseFilters ?? summary0.filters;
  const reset = filters.reset === true;
  const start: ProspectFilterState = reset ? { ...baseFilters } : summary0.filters;
  const before = current.selectedCandidates.length;

  const nextFilters: ProspectFilterState = {
    mustHaveWebsite: filters.mustHaveWebsite ?? start.mustHaveWebsite,
    includeMaybe: filters.includeMaybe ?? start.includeMaybe,
    includeDuplicates: filters.includeDuplicates ?? start.includeDuplicates,
    maxCount:
      filters.count !== undefined
        ? Math.min(Math.max(1, Math.floor(filters.count)), PROSPECT_HARD_MAX_RESULTS)
        : start.maxCount,
  };

  // working copy of the exclusions (a reset forgets them, except for people already added)
  const excluded = new Map<string, boolean>(current.candidates.map((c) => [c.id, reset && !c.leadId ? false : c.excluded]));

  const dropSet = new Set(filters.dropCandidateIds ?? []);
  const keepSet = filters.keepCandidateIds ? new Set(filters.keepCandidateIds) : null;
  if (filters.dropFirstN && filters.dropFirstN > 0) {
    let left = filters.dropFirstN;
    const shown = reset ? current.candidates.filter((c) => !excluded.get(c.id)) : current.selectedCandidates;
    for (const c of shown) {
      if (left <= 0) break;
      dropSet.add(c.id);
      left -= 1;
    }
  }

  const structured = STRUCTURED_KEYS.some((k) => {
    const v = filters[k];
    return Array.isArray(v) ? v.length > 0 : v !== undefined && v !== false;
  });

  // 1) who is allowed by the flags and the drop/keep lists, in rank order
  const eligible: StoredProspectCandidate[] = [];
  for (const c of current.candidates) {
    const ex = Boolean(excluded.get(c.id)) || dropSet.has(c.id) || (keepSet !== null && !keepSet.has(c.id));
    excluded.set(c.id, ex);
    const matchAllowed = c.match === 'yes' || (nextFilters.includeMaybe && c.match === 'maybe');
    const websiteAllowed = !nextFilters.mustHaveWebsite || Boolean(c.website);
    const dupAllowed = nextFilters.includeDuplicates || !c.duplicateOfLeadId;
    if (!ex && matchAllowed && websiteAllowed && dupAllowed) eligible.push(c);
  }

  // 2) the pool the structured filters work on: what the card shows now (or everything, when the count is being changed in this call)
  const pool = filters.count !== undefined || reset ? eligible : eligible.slice(0, nextFilters.maxCount);
  const poolIds = new Set(pool.map((c) => c.id));
  const removed: Partial<Record<ProspectFilterKey, number>> = {};
  const survivors: StoredProspectCandidate[] = [];
  for (const c of pool) {
    const failed = c.leadId ? null : failedProspectFilter(c, filters);
    if (failed) {
      removed[failed] = (removed[failed] ?? 0) + 1;
      excluded.set(c.id, true);
    } else survivors.push(c);
  }
  // people who were already cut by an earlier count do not come back behind a filter
  if (structured) for (const c of eligible) if (!poolIds.has(c.id)) excluded.set(c.id, true);

  const keptList = survivors.slice(0, nextFilters.maxCount);
  const keptIds = new Set(keptList.map((c) => c.id));
  const trimmedToCount = survivors.length - keptList.length;

  for (const c of current.candidates) {
    const selected = keptIds.has(c.id);
    const ex = Boolean(excluded.get(c.id));
    if (selected !== c.selected || ex !== c.excluded) {
      await s.query(
        `UPDATE prospect_candidates SET selected = $3, excluded = $4 WHERE workspace_id = $WS AND search_id = $1 AND id = $2`,
        [searchId, c.id, selected, ex],
      );
    }
  }

  const nextSummary: ProspectSearchSourceSummary = { ...summary0, filters: nextFilters, baseFilters };
  await s.query(
    `UPDATE prospect_searches SET source_summary = $2::jsonb WHERE workspace_id = $WS AND id = $1`,
    [searchId, JSON.stringify(nextSummary)],
  );

  const snapshot = (await getProspectSearch(s, searchId, now))!;
  return { snapshot, before, after: snapshot.selectedCandidates.length, removed, trimmedToCount, reset };
}

export async function markProspectsAdded(
  db: Db | ScopedDb,
  searchId: string,
  links: { candidateId: string; leadId: string }[],
  now: Date,
  workspaceId?: string,
): Promise<ProspectSearchSnapshot | null> {
  const s = asScoped(db, workspaceId);
  const current = await getProspectSearch(s, searchId, now);
  if (!current) return null;

  for (const link of links) {
    await s.query(
      `UPDATE prospect_candidates
       SET lead_id = $3, added_at = $4::timestamptz, selected = true
       WHERE workspace_id = $WS AND search_id = $1 AND id = $2`,
      [searchId, link.candidateId, link.leadId, now.toISOString()],
    );
  }

  const totalAddedRows = await s.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM prospect_candidates WHERE workspace_id = $WS AND search_id = $1 AND lead_id IS NOT NULL`,
    [searchId],
  );
  const addedCount = Number(totalAddedRows[0]?.n ?? 0);
  const nextSummary: ProspectSearchSourceSummary = {
    ...current.search.sourceSummary,
    addedCount,
  };

  await s.query(
    `UPDATE prospect_searches SET status = 'added', source_summary = $2::jsonb WHERE workspace_id = $WS AND id = $1`,
    [searchId, JSON.stringify(nextSummary)],
  );

  return getProspectSearch(s, searchId, now);
}
