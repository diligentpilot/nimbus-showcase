import type { Confidence } from '../enrichment/types.js';
import type { PhoneCandidate } from '../research/contacts.js';

export type ProspectSourceKind = 'google_places' | 'grounded_search' | 'fake';

export interface ProspectMatchHints {
  primaryType?: string | null;
  types?: string[];
  userRatingCount?: number | null;
  businessStatus?: string | null;
  fetchedAt: string;
  /** Under Google Maps Platform Terms, only place_id may be persisted durably; display fields carry an expiry. */
  durableIdOnly: boolean;
  expiresAt: string;
}

export interface ProspectCandidate {
  name: string;
  address: string | null;
  city: string | null;
  state: string | null;
  phone: string | null;
  website: string | null;
  sourceId: string;
  sourceUrl: string | null;
  categories: string[];
  rating?: number;
  rawMatchHints: ProspectMatchHints;
}

export interface ProspectSearchResult {
  candidates: ProspectCandidate[];
  nextPageToken: string | null;
  costInr: number;
  pagesFetched: number;
  source: ProspectSourceKind;
}

export interface ProspectSource {
  readonly name: string;
  readonly source: ProspectSourceKind;
  search(
    query: string,
    location: string,
    limit: number,
    pageToken?: string,
    opts?: { signal?: AbortSignal },
  ): Promise<ProspectSearchResult>;
}

export type ProspectSourceErrorCode =
  | 'missing_key'
  | 'invalid_key'
  | 'quota_exceeded'
  | 'invalid_request'
  | 'upstream_error';

export class ProspectSourceError extends Error {
  readonly code: ProspectSourceErrorCode;
  readonly userMessage: string;
  readonly offerGroundedFallback: boolean;
  readonly status?: number;

  constructor(
    code: ProspectSourceErrorCode,
    userMessage: string,
    opts: { offerGroundedFallback?: boolean; status?: number; cause?: unknown; detail?: string } = {},
  ) {
    super(opts.detail ?? userMessage, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'ProspectSourceError';
    this.code = code;
    this.userMessage = userMessage;
    this.offerGroundedFallback = opts.offerGroundedFallback ?? false;
    this.status = opts.status;
  }
}

export type ProspectMatchVerdict = 'yes' | 'maybe' | 'no';
export type EvidenceBasis = 'website_and_listing' | 'listing_only';

export interface EvaluatedProspect {
  candidate: ProspectCandidate;
  match: ProspectMatchVerdict;
  reason: string;
  confidence: Confidence;
  evidenceBasis: EvidenceBasis;
  websiteFetched: boolean;
  websiteEmail: string | null;
  /** How the email was published (free mailbox, mailto or text, page). Present when websiteEmail is. */
  websiteEmailInfo?: { freeMailbox: boolean; source: 'mailto' | 'page_text'; pageUrl: string };
  /** Phone and WhatsApp numbers the company publishes on its own site (strongest first). */
  websitePhones?: PhoneCandidate[];
}

export interface RelevanceCheckResult {
  yes: EvaluatedProspect[];
  maybe: EvaluatedProspect[];
  dropped: EvaluatedProspect[];
  all: EvaluatedProspect[];
  costInr: number;
  llmCalls: number;
}

export type DedupeMatchKey = 'place_id' | 'domain' | 'phone' | 'name_city';

export interface DedupedProspect<T = EvaluatedProspect> {
  item: T;
  duplicateKind: 'none' | 'existing_lead' | 'intra_batch';
  matchedBy: DedupeMatchKey | null;
  duplicateOfLeadId: string | null;
  duplicateOfSourceId: string | null;
}

export interface DedupeResult<T = EvaluatedProspect> {
  unique: Array<DedupedProspect<T>>;
  existingLeadDuplicates: Array<DedupedProspect<T>>;
  intraBatchDuplicates: Array<DedupedProspect<T>>;
  existingCount: number;
  intraBatchCount: number;
  summaryText: string | null;
}

export type IndiaPhoneKind = 'mobile' | 'landline' | 'other' | 'none';

export interface ContactabilityAssessment {
  /** Kind of `phone` (the number chosen for the person: the listing phone, else one from the website). */
  phoneKind: IndiaPhoneKind;
  /** The chosen phone, E.164 or as listed; null when there is none. */
  phone?: string | null;
  /** Where `phone` came from. */
  phoneSource?: 'listing' | 'website' | null;
  phoneMethod?: PhoneCandidate['source'] | null;
  phoneSourceUrl?: string | null;
  /** A WhatsApp number published on their site (wa.me / api.whatsapp.com link) is confirmed; the same number as the listing phone is confirmed too. */
  whatsappNumber?: string | null;
  whatsappConfirmed?: boolean;
  whatsappSourceUrl?: string | null;
  /** A second number (listing phone or website number) that was not chosen. */
  altPhone?: string | null;
  emailFreeMailbox?: boolean;
  emailSource?: 'website' | null;
  emailSourceUrl?: string | null;
  emailMethod?: 'mailto' | 'page_text' | null;
  whatsapp: boolean;
  call: boolean;
  email: boolean;
  emailAddress: string | null;
  channels: Array<'whatsapp' | 'call' | 'email'>;
  isHeuristic: true;
}

export interface ContactabilitySummary {
  total: number;
  whatsappCount: number;
  callCount: number;
  emailCount: number;
  mobileCount: number;
  landlineCount: number;
  unreachableCount: number;
  isHeuristic: true;
  note: string;
}

