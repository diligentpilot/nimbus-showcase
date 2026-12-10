import type { Lead } from '../types.js';

export const CONFIDENCE_LEVELS = ['low', 'medium', 'high'] as const;
export type Confidence = (typeof CONFIDENCE_LEVELS)[number];

export const CONFIDENCE_RANK: Record<Confidence, number> = {
  low: 1,
  medium: 2,
  high: 3,
};

export const SOURCE_METHODS = ['website', 'grounded_search', 'google_places', 'fake'] as const;
export type SourceMethod = (typeof SOURCE_METHODS)[number];

export const ENRICHMENT_FIELDS = [
  'website',
  'domain',
  'business_summary',
  'industry',
  'sub_category',
  'city',
  'state',
  'service_area',
  'size_band',
  'years_in_business',
  'business_phone',
  'business_email',
  'contact_url',
  'booking_url',
  'google_rating',
  'google_review_count',
  'google_categories',
  'business_hours',
  'languages',
  'social_links',
  'recent_news',
  'tech_signals',
  'decision_maker_name',
  'decision_maker_role',
] as const;
export type EnrichmentField = (typeof ENRICHMENT_FIELDS)[number];

export type EnrichmentRunStatus = 'running' | 'completed' | 'failed' | 'skipped' | 'capped';

export interface SourceAttempt {
  method: SourceMethod;
  ok: boolean;
  factsFound: number;
  costInr: number;
  error?: string;
}

export interface EnrichmentRun {
  workspaceId: string;
  id: string;
  leadId: string;
  status: EnrichmentRunStatus;
  startedAt: string;
  finishedAt: string | null;
  sourcesTried: SourceAttempt[];
  costInr: number;
  error: string | null;
}

export interface EnrichmentFact {
  field: string;
  value: unknown;
  sourceUrl: string;
  method: SourceMethod;
  confidence: Confidence;
  fetchedAt: string;
  expiresAt: string;
  runId?: string | null;
}

export interface EnrichmentSettings {
  enabled: boolean;
  confidenceThreshold: Confidence;
  dailyCapRuns: number;
  dailyCapInr: number;
  monthlyCapRuns: number;
  monthlyCapInr: number;
  allowedSources: SourceMethod[];
  ttlDays: number;
  timezone: string;
}

export interface EnrichmentUsage {
  dailyRuns: number;
  dailyInr: number;
  monthlyRuns: number;
  monthlyInr: number;
  dayStart: string;
  monthStart: string;
  timezone: string;
}

export interface FactAlternative {
  value: unknown;
  confidence: Confidence;
  sourceUrl: string;
  method: SourceMethod;
  fetchedAt: string;
}

export interface ResolvedFieldFacts {
  field: string;
  primary: EnrichmentFact;
  alternatives: FactAlternative[];
  hasConflict: boolean;
  all: EnrichmentFact[];
}

export interface LeadEnrichmentSummaryFact {
  value: unknown;
  confidence: Confidence;
  sourceUrl: string;
  method: SourceMethod;
  fetchedAt: string;
  conflicts?: FactAlternative[];
}

export interface LeadEnrichmentSummary {
  updatedAt: string;
  facts: Record<string, LeadEnrichmentSummaryFact>;
}

export interface EnrichmentInput {
  lead: Pick<Lead, 'id' | 'name' | 'company' | 'email' | 'phone' | 'attrs'>;
  domain: string | null;
  now: Date;
  ttlDays: number;
  signal?: AbortSignal;
}

export interface ProviderResult {
  facts: Omit<EnrichmentFact, 'runId'>[];
  costInr: number;
  error?: string;
}

export interface EnrichmentProvider {
  readonly name: string;
  readonly method: SourceMethod;
  readonly estimatedCostInr: number;
  estimateCost?(input: EnrichmentInput): number;
  enrich(input: EnrichmentInput): Promise<ProviderResult>;
}
