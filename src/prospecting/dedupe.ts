import type { Db } from '../db.js';
import { companyDomain, isFreeMailbox } from '../research/eligibility.js';
import { scoped } from '../tenancy/scope.js';
import type {
  DedupeMatchKey,
  DedupeResult,
  DedupedProspect,
  EvaluatedProspect,
  ProspectCandidate,
} from './types.js';

/** Hosts where one domain serves many unrelated businesses (never a business's own domain). */
const SHARED_HOSTS = /(^|\.)(sites\.google\.com|google\.com|business\.site|facebook\.com|fb\.com|instagram\.com|linkedin\.com|twitter\.com|x\.com|youtube\.com|linktr\.ee|justdial\.com|indiamart\.com|sulekha\.com|tradeindia\.com|hudle\.in|playo\.co|bookmyplayer\.com|wixsite\.com|wordpress\.com|blogspot\.com|weebly\.com|godaddysites\.com|carrd\.co|squarespace\.com|myshopify\.com|zoho\.com|zohosites\.com|notion\.site|canva\.site|webflow\.io|netlify\.app|vercel\.app|github\.io|pages\.dev)$/i;

export function normalizeDomain(raw: string | null | undefined): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (!host.includes('.') || isFreeMailbox(host)) return null;
    // Many different businesses share one host: social pages, booking and listing platforms, site builders and Google Sites.
    // The bare host would merge them all, so for these the key is the host PLUS the first path segment (their own page), or nothing.
    if (SHARED_HOSTS.test(host)) {
      const seg = u.pathname.split('/').filter(Boolean);
      // Google Sites: /view/<site-name>; a handle: /<handle>; a platform listing: /venues/<name> (so use up to two path parts)
      const own = host === 'sites.google.com' ? (seg[0] === 'view' ? seg[1] : seg[0]) : seg.slice(0, 2).join('/');
      return own ? `${host}/${own.toLowerCase()}` : null;
    }
    return host;
  } catch {
    return null;
  }
}

export function normalizePhoneKey(raw: string | null | undefined): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7) return null;

  // Normalize Indian mobile variants (10-digit, 0-prefixed, 91-prefixed, 091-prefixed) -> 91 + 10 digits.
  if (/^[6-9]\d{9}$/.test(digits)) return `91${digits}`;
  if (/^0[6-9]\d{9}$/.test(digits)) return `91${digits.slice(1)}`;
  if (/^91[6-9]\d{9}$/.test(digits)) return digits;
  if (/^091[6-9]\d{9}$/.test(digits)) return digits.slice(1);

  // Normalize Indian STD landline variants (e.g. 011-23456789 vs +91 11 23456789).
  if (/^0[1-9]\d{9}$/.test(digits)) return `91${digits.slice(1)}`;
  if (/^0[1-9]\d{8}$/.test(digits)) return `91${digits.slice(1)}`;
  if (/^0[1-9]\d{7}$/.test(digits)) return `91${digits.slice(1)}`;

  return digits;
}

export function normalizeNameCityKey(
  name: string | null | undefined,
  city: string | null | undefined,
): string | null {
  const norm = (v: string | null | undefined) =>
    (v ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const n = norm(name);
  const c = norm(city);
  if (!n || !c) return null;
  return `${n}::${c}`;
}

function getCandidate<T extends ProspectCandidate | EvaluatedProspect>(item: T): ProspectCandidate {
  return 'candidate' in item ? item.candidate : item;
}

function parseAttrs(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
}

function readEnrichmentFactString(attrs: Record<string, unknown>, field: string): string | null {
  const enrichment = attrs.enrichment;
  if (!enrichment || typeof enrichment !== 'object') return null;
  const facts = (enrichment as Record<string, unknown>).facts;
  if (!facts || typeof facts !== 'object') return null;
  const entry = (facts as Record<string, unknown>)[field];
  if (!entry || typeof entry !== 'object') return null;
  const val = (entry as Record<string, unknown>).value;
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

export async function dedupeProspects<T extends ProspectCandidate | EvaluatedProspect>(
  db: Db,
  workspaceId: string,
  items: T[],
): Promise<DedupeResult<T>> {
  const sdb = scoped(db, workspaceId);
  const rows = await sdb.query<{
    id: string;
    name: string | null;
    company: string | null;
    email: string | null;
    phone: string | null;
    attrs: unknown;
  }>('SELECT id, name, company, email, phone, attrs FROM leads WHERE workspace_id = $WS');

  const existingByPlaceId = new Map<string, string>();
  const existingByDomain = new Map<string, string>();
  const existingByPhone = new Map<string, string>();
  const existingByNameCity = new Map<string, string>();

  const setIfMissing = (map: Map<string, string>, key: string | null, leadId: string) => {
    if (key && !map.has(key)) map.set(key, leadId);
  };

  for (const row of rows) {
    const attrs = parseAttrs(row.attrs);
    const placeId = typeof attrs.place_id === 'string' ? attrs.place_id.trim() : '';
    setIfMissing(existingByPlaceId, placeId || null, row.id);

    const domains = [
      typeof attrs.website === 'string' ? attrs.website : null,
      readEnrichmentFactString(attrs, 'domain'),
      readEnrichmentFactString(attrs, 'website'),
      companyDomain({ email: row.email, attrs }),
    ];
    for (const d of domains) setIfMissing(existingByDomain, normalizeDomain(d), row.id);

    const phones = [row.phone, readEnrichmentFactString(attrs, 'business_phone')];
    for (const p of phones) setIfMissing(existingByPhone, normalizePhoneKey(p), row.id);

    const leadCompanyOrName = row.company?.trim() || row.name?.trim() || null;
    const leadCity =
      (typeof attrs.city === 'string' && attrs.city.trim()) ||
      readEnrichmentFactString(attrs, 'city') ||
      null;
    setIfMissing(existingByNameCity, normalizeNameCityKey(leadCompanyOrName, leadCity), row.id);
  }

  const seenPlaceIds = new Map<string, string>();
  const seenDomains = new Map<string, string>();
  const seenPhones = new Map<string, string>();
  const seenNameCities = new Map<string, string>();

  const unique: Array<DedupedProspect<T>> = [];
  const existingLeadDuplicates: Array<DedupedProspect<T>> = [];
  const intraBatchDuplicates: Array<DedupedProspect<T>> = [];

  for (const item of items) {
    const cand = getCandidate(item);
    const placeKey = cand.sourceId.trim() || null;
    const domainKey = normalizeDomain(cand.website);
    const phoneKey = normalizePhoneKey(cand.phone);
    const nameCityKey = normalizeNameCityKey(cand.name, cand.city);

    let matchedBy: DedupeMatchKey | null = null;
    let duplicateOfLeadId: string | null = null;
    if (placeKey && existingByPlaceId.has(placeKey)) {
      matchedBy = 'place_id';
      duplicateOfLeadId = existingByPlaceId.get(placeKey)!;
    } else if (domainKey && existingByDomain.has(domainKey)) {
      matchedBy = 'domain';
      duplicateOfLeadId = existingByDomain.get(domainKey)!;
    } else if (phoneKey && existingByPhone.has(phoneKey)) {
      matchedBy = 'phone';
      duplicateOfLeadId = existingByPhone.get(phoneKey)!;
    } else if (nameCityKey && existingByNameCity.has(nameCityKey)) {
      matchedBy = 'name_city';
      duplicateOfLeadId = existingByNameCity.get(nameCityKey)!;
    }

    if (duplicateOfLeadId) {
      existingLeadDuplicates.push({
        item,
        duplicateKind: 'existing_lead',
        matchedBy,
        duplicateOfLeadId,
        duplicateOfSourceId: null,
      });
      continue;
    }

    let intraMatchedBy: DedupeMatchKey | null = null;
    let duplicateOfSourceId: string | null = null;
    if (placeKey && seenPlaceIds.has(placeKey)) {
      intraMatchedBy = 'place_id';
      duplicateOfSourceId = seenPlaceIds.get(placeKey)!;
    } else if (domainKey && seenDomains.has(domainKey)) {
      intraMatchedBy = 'domain';
      duplicateOfSourceId = seenDomains.get(domainKey)!;
    } else if (phoneKey && seenPhones.has(phoneKey)) {
      intraMatchedBy = 'phone';
      duplicateOfSourceId = seenPhones.get(phoneKey)!;
    } else if (nameCityKey && seenNameCities.has(nameCityKey)) {
      intraMatchedBy = 'name_city';
      duplicateOfSourceId = seenNameCities.get(nameCityKey)!;
    }

    if (duplicateOfSourceId) {
      intraBatchDuplicates.push({
        item,
        duplicateKind: 'intra_batch',
        matchedBy: intraMatchedBy,
        duplicateOfLeadId: null,
        duplicateOfSourceId,
      });
      continue;
    }

    const batchRef = placeKey ?? cand.name;
    if (placeKey && !seenPlaceIds.has(placeKey)) seenPlaceIds.set(placeKey, batchRef);
    if (domainKey && !seenDomains.has(domainKey)) seenDomains.set(domainKey, batchRef);
    if (phoneKey && !seenPhones.has(phoneKey)) seenPhones.set(phoneKey, batchRef);
    if (nameCityKey && !seenNameCities.has(nameCityKey)) seenNameCities.set(nameCityKey, batchRef);

    unique.push({
      item,
      duplicateKind: 'none',
      matchedBy: null,
      duplicateOfLeadId: null,
      duplicateOfSourceId: null,
    });
  }

  const existingCount = existingLeadDuplicates.length;
  const intraBatchCount = intraBatchDuplicates.length;
  const summaryText = existingCount > 0 ? `${existingCount} already in your people` : null;

  return {
    unique,
    existingLeadDuplicates,
    intraBatchDuplicates,
    existingCount,
    intraBatchCount,
    summaryText,
  };
}
