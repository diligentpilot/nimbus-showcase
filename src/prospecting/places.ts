import type { Db } from '../db.js';
import { SettingsStore } from '../settings/store.js';
import {
  ProspectSourceError,
  type ProspectCandidate,
  type ProspectSearchResult,
  type ProspectSource,
  type ProspectSourceKind,
} from './types.js';

export const PLACES_TEXT_SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';

/**
 * Narrowest field mask returning contact & listing attributes required for prospecting:
 * identity/location (`places.id`, `displayName`, `formattedAddress`, `addressComponents`, `googleMapsUri`),
 * categories (`types`, `primaryType`), Enterprise attributes (`websiteUri`, `nationalPhoneNumber`,
 * `internationalPhoneNumber`, `rating`, `userRatingCount`), and pagination (`nextPageToken`).
 */
export const PLACES_TEXT_SEARCH_FIELD_MASK =
  'places.id,places.displayName,places.formattedAddress,places.addressComponents,places.types,places.primaryType,places.googleMapsUri,places.websiteUri,places.nationalPhoneNumber,places.internationalPhoneNumber,places.rating,places.userRatingCount,nextPageToken';

export const PLACES_MAX_PAGE_SIZE = 20;
// Google's Text Search (New) returns at most 20 places per page and 60 in total for one query (its guide: "a maximum of 60 results across all pages", subject to change).
export const PROSPECT_HARD_MAX_RESULTS = 60;

/**
 * Requesting `websiteUri`, `nationalPhoneNumber`, `internationalPhoneNumber`, `rating`, and `userRatingCount`
 * places the call in the Google Places Text Search Enterprise SKU tier (~$35 / 1,000 requests in published
 * pricing, conservatively budgeted at 3.0 INR per page request). Live GCP Console billing tiering should be
 * verified before customer rollout.
 */
export const DEFAULT_PLACES_TEXT_SEARCH_COST_INR = 3.0;
export const DEFAULT_PLACES_DISPLAY_TTL_HOURS = 24;

const MAX_PAGES = Math.ceil(PROSPECT_HARD_MAX_RESULTS / PLACES_MAX_PAGE_SIZE);

interface PlacesAddressComponent {
  longText?: string;
  shortText?: string;
  types?: string[];
}

interface RawPlace {
  id?: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  addressComponents?: PlacesAddressComponent[];
  types?: string[];
  primaryType?: string;
  googleMapsUri?: string;
  websiteUri?: string;
  nationalPhoneNumber?: string;
  internationalPhoneNumber?: string;
  rating?: number;
  userRatingCount?: number;
  businessStatus?: string;
}

interface PlacesTextSearchResponse {
  places?: RawPlace[];
  nextPageToken?: string;
  error?: { message?: string; status?: string };
}

export interface GooglePlacesSourceOptions {
  apiKey?: string;
  fetchImpl?: typeof fetch;
  costPerRequestInr?: number;
  now?: () => Date;
  displayTtlHours?: number;
  regionCode?: string;
}

export function estimatePlacesSearchCostInr(
  limit: number,
  costPerRequestInr = DEFAULT_PLACES_TEXT_SEARCH_COST_INR,
): number {
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  const clamped = Math.min(Math.floor(limit), PROSPECT_HARD_MAX_RESULTS);
  const pages = Math.ceil(clamped / PLACES_MAX_PAGE_SIZE);
  return Math.round(pages * costPerRequestInr * 100) / 100;
}

export async function resolvePlacesApiKey(
  db: Db,
  workspaceId: string,
  env: Record<string, string | undefined>,
  warn?: (m: string) => void,
): Promise<{ apiKey: string; source: 'workspace' | 'server' } | null> {
  const store = new SettingsStore(db, env.SETTINGS_ENCRYPTION_KEY, warn, workspaceId);
  const loaded = await store.loadAll();
  const wsKey = loaded.get('GOOGLE_PLACES_API_KEY')?.value.trim();
  if (wsKey) return { apiKey: wsKey, source: 'workspace' };
  const serverKey = env.GOOGLE_PLACES_API_KEY?.trim();
  if (serverKey) return { apiKey: serverKey, source: 'server' };
  return null;
}

function redactSecret(text: string, secret: string): string {
  const s = secret.trim();
  if (!s) return text;
  return text.split(s).join('[REDACTED]');
}

function pickAddressComponent(components: PlacesAddressComponent[] | undefined, ...targetTypes: string[]): string | null {
  if (!Array.isArray(components)) return null;
  for (const target of targetTypes) {
    const match = components.find((c) => Array.isArray(c.types) && c.types.includes(target));
    const text = match?.longText?.trim() || match?.shortText?.trim();
    if (text) return text;
  }
  return null;
}

function mapPlaceToCandidate(place: RawPlace, fetchedAt: string, expiresAt: string): ProspectCandidate {
  const types = Array.isArray(place.types)
    ? place.types.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : [];
  const primaryType = typeof place.primaryType === 'string' && place.primaryType.trim() ? place.primaryType.trim() : null;
  const categories = types.length > 0 ? types : primaryType ? [primaryType] : [];
  const phone = place.internationalPhoneNumber?.trim() || place.nationalPhoneNumber?.trim() || null;

  return {
    name: place.displayName?.text?.trim() || 'Unknown business',
    address: place.formattedAddress?.trim() || null,
    city: pickAddressComponent(place.addressComponents, 'locality', 'administrative_area_level_2'),
    state: pickAddressComponent(place.addressComponents, 'administrative_area_level_1'),
    phone,
    website: place.websiteUri?.trim() || null,
    sourceId: typeof place.id === 'string' ? place.id.trim() : '',
    sourceUrl: place.googleMapsUri?.trim() || null,
    categories,
    ...(typeof place.rating === 'number' && Number.isFinite(place.rating) ? { rating: place.rating } : {}),
    rawMatchHints: {
      primaryType,
      types,
      userRatingCount: typeof place.userRatingCount === 'number' && Number.isFinite(place.userRatingCount) ? place.userRatingCount : null,
      businessStatus: typeof place.businessStatus === 'string' && place.businessStatus.trim() ? place.businessStatus.trim() : null,
      fetchedAt,
      durableIdOnly: true,
      expiresAt,
    },
  };
}

function mapHttpError(status: number, detail: string): ProspectSourceError {
  if (status === 401 || status === 403) {
    return new ProspectSourceError(
      'invalid_key',
      'Google Places rejected the API key. Check your key in settings or use Google Search instead.',
      { offerGroundedFallback: true, status, detail },
    );
  }
  if (status === 429) {
    return new ProspectSourceError(
      'quota_exceeded',
      'Google Places rate or quota limit reached. Try again shortly or use Google Search instead.',
      { offerGroundedFallback: true, status, detail },
    );
  }
  if (status === 400) {
    return new ProspectSourceError(
      'invalid_request',
      'The search query was rejected by Google Places. Please adjust the query or location.',
      { offerGroundedFallback: false, status, detail },
    );
  }
  return new ProspectSourceError(
    'upstream_error',
    'Google Places is temporarily unavailable. Try again or use Google Search instead.',
    { offerGroundedFallback: true, status, detail },
  );
}

export class GooglePlacesSource implements ProspectSource {
  readonly name = 'google_places';
  readonly source: ProspectSourceKind = 'google_places';
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly costPerRequestInr: number;
  private readonly now: () => Date;
  private readonly displayTtlHours: number;
  private readonly regionCode?: string;

  constructor(opts: GooglePlacesSourceOptions = {}) {
    this.apiKey = opts.apiKey?.trim() ?? '';
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.costPerRequestInr = opts.costPerRequestInr ?? DEFAULT_PLACES_TEXT_SEARCH_COST_INR;
    this.now = opts.now ?? (() => new Date());
    this.displayTtlHours = opts.displayTtlHours ?? DEFAULT_PLACES_DISPLAY_TTL_HOURS;
    this.regionCode = opts.regionCode?.trim() || undefined;
  }

  async search(
    query: string,
    location: string,
    limit: number,
    pageToken?: string,
    opts?: { signal?: AbortSignal },
  ): Promise<ProspectSearchResult> {
    if (!this.apiKey) {
      throw new ProspectSourceError(
        'missing_key',
        'No Google Places API key is set. Add one in settings or use Google Search instead.',
        { offerGroundedFallback: true },
      );
    }

    const q = query?.trim() ?? '';
    if (!q) {
      throw new ProspectSourceError('invalid_request', 'Search query cannot be empty.', {
        offerGroundedFallback: false,
      });
    }
    if (!Number.isFinite(limit) || Math.floor(limit) <= 0) {
      throw new ProspectSourceError('invalid_request', 'Result limit must be greater than zero.', {
        offerGroundedFallback: false,
      });
    }

    const targetCount = Math.min(Math.floor(limit), PROSPECT_HARD_MAX_RESULTS);
    const loc = location?.trim() ?? '';
    const textQuery = loc ? `${q} in ${loc}` : q;

    const candidates: ProspectCandidate[] = [];
    let currentPageToken: string | null = pageToken?.trim() || null;
    let pagesFetched = 0;

    while (candidates.length < targetCount && pagesFetched < MAX_PAGES) {
      const pageSize = Math.min(PLACES_MAX_PAGE_SIZE, targetCount - candidates.length);
      const body: Record<string, unknown> = {
        textQuery,
        pageSize,
        ...(this.regionCode ? { regionCode: this.regionCode } : {}),
        ...(currentPageToken ? { pageToken: currentPageToken } : {}),
      };

      let res: Response;
      try {
        res = await this.fetchImpl(PLACES_TEXT_SEARCH_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': this.apiKey,
            'X-Goog-FieldMask': PLACES_TEXT_SEARCH_FIELD_MASK,
          },
          body: JSON.stringify(body),
          signal: opts?.signal,
        });
      } catch (err) {
        const msg = redactSecret(err instanceof Error ? err.message : String(err), this.apiKey);
        throw new ProspectSourceError(
          'upstream_error',
          'Could not reach Google Places right now. Try again or use Google Search instead.',
          { offerGroundedFallback: true, cause: new Error(msg), detail: msg },
        );
      }

      if (!res.ok) {
        let rawErr = `Google Places returned HTTP ${res.status}`;
        try {
          const text = await res.text();
          if (text) rawErr = `${rawErr}: ${text.slice(0, 300)}`;
        } catch {
          // ignore body read error
        }
        throw mapHttpError(res.status, redactSecret(rawErr, this.apiKey));
      }

      let payload: PlacesTextSearchResponse;
      try {
        payload = (await res.json()) as PlacesTextSearchResponse;
      } catch (err) {
        const msg = redactSecret(err instanceof Error ? err.message : String(err), this.apiKey);
        throw new ProspectSourceError(
          'upstream_error',
          'Google Places returned an unreadable response.',
          { offerGroundedFallback: true, status: res.status, cause: new Error(msg), detail: msg },
        );
      }

      pagesFetched += 1;
      const nowDate = this.now();
      const fetchedAt = nowDate.toISOString();
      const expiresAt = new Date(nowDate.getTime() + this.displayTtlHours * 3_600_000).toISOString();

      const places = Array.isArray(payload?.places) ? payload.places : [];
      for (const p of places) {
        if (candidates.length >= targetCount) break;
        candidates.push(mapPlaceToCandidate(p, fetchedAt, expiresAt));
      }

      const next = typeof payload?.nextPageToken === 'string' && payload.nextPageToken.trim()
        ? payload.nextPageToken.trim()
        : null;
      if (places.length === 0) {
        currentPageToken = null;
        break;
      }
      currentPageToken = next;
      if (!currentPageToken) break;
    }

    return {
      candidates,
      nextPageToken: currentPageToken,
      costInr: Math.round(pagesFetched * this.costPerRequestInr * 100) / 100,
      pagesFetched,
      source: this.source,
    };
  }
}
