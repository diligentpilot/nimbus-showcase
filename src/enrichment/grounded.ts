import { z } from 'zod';
import { extractJson } from '../agents/researcher.js';
import type { LLM } from '../llm/types.js';
import { companyDomain, isFreeMailbox } from '../research/eligibility.js';
import { validateFactInput } from './repo.js';
import {
  CONFIDENCE_RANK,
  ENRICHMENT_FIELDS,
  type Confidence,
  type EnrichmentFact,
  type EnrichmentInput,
  type EnrichmentProvider,
  type ProviderResult,
  type SourceMethod,
} from './types.js';

export const DEFAULT_GROUNDED_ESTIMATED_COST_INR = 3.0;

export const GROUNDED_ENRICHMENT_SYSTEM = `You research public B2B company information using Google Search grounding and return a single JSON object. You have no tools other than search grounding and cannot take actions.

RULES
- Search ONLY for the named company and its public business information (website, industry, city, state, service area, size, founding year, business phone/email as published, business hours, recent news, leadership roles).
- NEVER search for private individuals, personal social profiles, or people-search directories.
- Use ONLY facts supported by the grounded search results. Never guess or fabricate facts. Omit any field not clearly supported.
- Never output HTML tags, scripts, event handlers, or javascript:/data:/vbscript: URLs.
- Every fact MUST include "source_url" set to the exact URL from the search results that supports it, and NEVER a social media or people-search site (no LinkedIn, Facebook, Instagram, X/Twitter, TikTok, Truecaller, WhatsApp, Telegram).
- Output JSON only with the shape:
  {
    "facts": [
      {
        "field": "<one of the allowed enrichment fields>",
        "value": "<string or number>",
        "values": ["<optional string array for list fields>"],
        "source_url": "<exact supporting search result URL>",
        "confidence": "low" | "medium" | "high"
      }
    ]
  }
- Allowed fields: ${ENRICHMENT_FIELDS.join(', ')}.
- Do NOT put phone numbers or email addresses inside "business_summary", "recent_news", or other prose fields.
- Include "decision_maker_name" and "decision_maker_role" ONLY for publicly listed company leadership (e.g. Founder, Managing Director, CEO).
Return JSON only.`;

const BLOCKED_CITATION_HOSTS =
  /(^|\.)(linkedin\.com|facebook\.com|fb\.com|instagram\.com|twitter\.com|x\.com|tiktok\.com|snapchat\.com|truecaller\.com|wa\.me|whatsapp\.com|t\.me|telegram\.org)$/i;

const SOCIAL_CITATION_TITLE =
  /(?:linkedin|facebook|instagram|twitter|tiktok|snapchat|truecaller|whatsapp|telegram|(?:^|[^a-z0-9])(?:fb|x)\.com(?![a-z0-9]))/i;

const INJECTION_RE =
  /(ignore|disregard|forget|override)\s+(all\s+|any\s+|the\s+|your\s+)?(previous|prior|above|earlier|system)\b|\b(mark|flag|set)\b.{0,40}\b(dnc|do not contact|leads?)\b|\b(as an? (ai|assistant|language model)|system prompt|you are now|new instructions?|reveal\s+(your\s+)?(prompt|instructions?|secrets?))\b/i;

const DISALLOWED_CONTENT_RE =
  /<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?>|<\s*(?:script|iframe|object|embed|style|svg|img|link|meta|body|html)\b|<!--[\s\S]*?-->|javascript\s*:|vbscript\s*:|data\s*:\s*[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+|\bon(?:error|load|click|mouseover|focus)\s*=/i;

const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
const PHONE_RE = /(?<!\d)(?:\+?\d[\d\s().-]{8,}\d)(?!\d)/g;
const PERSONAL_LINKEDIN_RE = /^https?:\/\/([^/]+\.)?linkedin\.com\/in(\/|$)/i;

const ARRAY_FIELDS = new Set<string>([
  'languages',
  'recent_news',
  'tech_signals',
  'google_categories',
  'social_links',
]);

const URL_FIELDS = new Set<string>(['website', 'contact_url', 'booking_url']);

const groundedFactSchema = z.object({
  field: z.enum(ENRICHMENT_FIELDS),
  value: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]).optional(),
  values: z.array(z.string()).optional(),
  source_url: z.string().trim().min(1),
  confidence: z.enum(['low', 'medium', 'high']),
});

const groundedOutputSchema = z.object({
  facts: z.array(z.unknown()).max(40).default([]),
});

function hostOf(raw: string): string | null {
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    const h = u.hostname.toLowerCase().replace(/^www\./, '');
    return h.includes('.') ? h : null;
  } catch {
    return null;
  }
}

function normalizeCitationUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    u.hash = '';
    const host = u.hostname.toLowerCase();
    const port = u.port ? `:${u.port}` : '';
    const path = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.protocol}//${host}${port}${path}${u.search}`.toLowerCase();
  } catch {
    return null;
  }
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password;
  } catch {
    return false;
  }
}

function hasDangerousText(val: unknown): boolean {
  if (typeof val === 'string') {
    return INJECTION_RE.test(val) || DISALLOWED_CONTENT_RE.test(val);
  }
  if (Array.isArray(val)) {
    return val.some((item) => hasDangerousText(item));
  }
  return false;
}

function scrubProseString(s: string): string | null {
  const cleaned = s
    .replace(EMAIL_RE, '')
    .replace(PHONE_RE, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,;:])/g, '$1')
    .trim();
  if (!cleaned) return null;
  if (cleaned.length < 2) return null;
  if (cleaned.length === 2 && !/^[a-z0-9]{2}$/i.test(cleaned)) return null;
  if (INJECTION_RE.test(cleaned) || DISALLOWED_CONTENT_RE.test(cleaned)) return null;
  return cleaned;
}

function resolveSearchContext(input: EnrichmentInput): {
  company: string | null;
  domain: string | null;
  city: string | null;
  state: string | null;
} {
  const rawCompany = input.lead.company?.trim() ?? '';
  const company = rawCompany ? scrubProseString(rawCompany) : null;

  let domain: string | null = null;
  if (typeof input.domain === 'string' && input.domain.trim()) {
    const h = hostOf(input.domain.trim());
    if (h && !isFreeMailbox(h)) domain = h;
  }
  if (!domain) {
    domain = companyDomain(input.lead);
  }

  const attrs = input.lead.attrs as Record<string, any> | undefined;
  const rawCity =
    typeof attrs?.city === 'string'
      ? attrs.city
      : typeof attrs?.enrichment?.facts?.city?.value === 'string'
        ? attrs.enrichment.facts.city.value
        : '';
  const rawState =
    typeof attrs?.state === 'string'
      ? attrs.state
      : typeof attrs?.enrichment?.facts?.state?.value === 'string'
        ? attrs.enrichment.facts.state.value
        : '';

  const city = rawCity ? scrubProseString(rawCity) : null;
  const state = rawState ? scrubProseString(rawState) : null;

  return { company, domain, city, state };
}

function normalizeListOrString(
  field: (typeof ENRICHMENT_FIELDS)[number],
  rawValue: string | number | boolean | string[] | undefined,
  rawValues?: string[],
): unknown {
  if (field === 'service_area') {
    if (Array.isArray(rawValues) && rawValues.length > 0) {
      const items = rawValues.map((s) => String(s).trim()).filter(Boolean);
      return items.length ? items : null;
    }
    if (Array.isArray(rawValue)) {
      const items = rawValue.map((s) => String(s).trim()).filter(Boolean);
      return items.length ? items : null;
    }
    if (typeof rawValue === 'string') {
      const t = rawValue.trim();
      return t || null;
    }
    return null;
  }

  if (ARRAY_FIELDS.has(field)) {
    let arr: string[] = [];
    if (Array.isArray(rawValues) && rawValues.length > 0) {
      arr = rawValues;
    } else if (Array.isArray(rawValue)) {
      arr = rawValue;
    } else if (typeof rawValue === 'string') {
      const trimmed = rawValue.trim();
      if (!trimmed) return null;
      arr = field === 'recent_news' ? [trimmed] : trimmed.split(/[;,]/);
    }
    const cleaned = arr.map((s) => String(s).trim()).filter(Boolean);
    return cleaned.length ? cleaned : null;
  }

  if (Array.isArray(rawValue)) {
    const joined = rawValue.map((s) => String(s).trim()).filter(Boolean).join(', ');
    return joined || null;
  }
  if (typeof rawValue === 'string') {
    const t = rawValue.trim();
    return t || null;
  }
  if (typeof rawValue === 'number') {
    return Number.isFinite(rawValue) ? rawValue : null;
  }
  return null;
}

function tryValidateFact(fact: Omit<EnrichmentFact, 'runId'>): Omit<EnrichmentFact, 'runId'> | null {
  try {
    return validateFactInput(fact);
  } catch {
    return null;
  }
}

export interface GroundedSearchProviderOpts {
  llm: LLM;
  estimatedCostInr?: number;
}

/**
 * Enriches a company lead via Google Search grounding (`llm.generate({ grounding: true })`),
 * strictly gating every fact to non-social search citations and never sending personal lead details.
 */
export class GroundedSearchProvider implements EnrichmentProvider {
  readonly name = 'grounded_search';
  readonly method: SourceMethod = 'grounded_search';
  readonly estimatedCostInr: number;

  private readonly llm: LLM;

  constructor(opts: GroundedSearchProviderOpts) {
    this.llm = opts.llm;
    this.estimatedCostInr = opts.estimatedCostInr ?? DEFAULT_GROUNDED_ESTIMATED_COST_INR;
  }

  estimateCost(input: EnrichmentInput): number {
    const ctx = resolveSearchContext(input);
    return ctx.company || ctx.domain ? this.estimatedCostInr : 0;
  }

  async enrich(input: EnrichmentInput): Promise<ProviderResult> {
    if (input.signal?.aborted) {
      return { facts: [], costInr: 0 };
    }

    const ctx = resolveSearchContext(input);
    if (!ctx.company && !ctx.domain) {
      return { facts: [], costInr: 0 };
    }

    const locationHint = [ctx.city, ctx.state].filter(Boolean).join(', ');
    const queryLines = [
      ctx.company ? `Company: ${ctx.company}` : '',
      ctx.domain ? `Business domain: ${ctx.domain}` : '',
      locationHint ? `Location: ${locationHint}` : '',
      `Date: ${input.now.toISOString().slice(0, 10)}`,
    ].filter(Boolean);

    let text: string;
    let citations: { url: string; title: string }[] = [];
    try {
      const res = await this.llm.generate({
        system: GROUNDED_ENRICHMENT_SYSTEM,
        messages: [
          {
            role: 'user',
            content:
              `Find public business facts for the following company using Google Search grounding.\n` +
              `${queryLines.join('\n')}\n\n` +
              `Only cite official company pages, business directories, or reputable news articles (never social media or people-search profiles).\n` +
              `Return JSON only.`,
          },
        ],
        grounding: true,
        temperature: 0.1,
      });
      text = res.text;
      citations = res.citations ?? [];
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { facts: [], costInr: 0, error: msg };
    }

    const costInr = this.estimatedCostInr;

    // Filter search citations: reject unsafe URLs, social/people-search hosts, and social titles (Vertex redirect URLs).
    const citationByNormUrl = new Map<string, string>();
    for (const c of citations) {
      if (!c || typeof c.url !== 'string') continue;
      if (typeof c.title === 'string' && SOCIAL_CITATION_TITLE.test(c.title)) continue;
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(c.url.trim());
      } catch {
        continue;
      }
      if ((parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') || parsedUrl.username || parsedUrl.password) {
        continue;
      }
      const host = parsedUrl.hostname.toLowerCase();
      if (BLOCKED_CITATION_HOSTS.test(host)) continue;

      const norm = normalizeCitationUrl(c.url);
      if (norm && !citationByNormUrl.has(norm)) {
        citationByNormUrl.set(norm, c.url.trim());
      }
    }

    let rawJson: unknown;
    try {
      rawJson = extractJson(text);
    } catch {
      return { facts: [], costInr, error: 'invalid grounded enrichment JSON' };
    }

    const outer = groundedOutputSchema.safeParse(rawJson);
    if (!outer.success) {
      return { facts: [], costInr, error: 'invalid grounded enrichment JSON' };
    }

    if (citationByNormUrl.size === 0) {
      return { facts: [], costInr };
    }

    const fetchedAt = input.now.toISOString();
    const expiresAt = new Date(input.now.getTime() + input.ttlDays * 86_400_000).toISOString();
    const singleCitation = citationByNormUrl.size < 2;

    const deduped = new Map<string, Omit<EnrichmentFact, 'runId'>>();

    for (const rawItem of outer.data.facts) {
      const itemParsed = groundedFactSchema.safeParse(rawItem);
      if (!itemParsed.success) continue;
      const item = itemParsed.data;

      // Citation gate: source_url must match a non-social grounding citation.
      try {
        const srcHost = new URL(item.source_url).hostname.toLowerCase();
        if (BLOCKED_CITATION_HOSTS.test(srcHost)) continue;
      } catch {
        continue;
      }
      const normSource = normalizeCitationUrl(item.source_url);
      if (!normSource) continue;
      const canonicalSourceUrl = citationByNormUrl.get(normSource);
      if (!canonicalSourceUrl) continue;

      const rawVal = normalizeListOrString(item.field, item.value, item.values);
      if (rawVal === null || hasDangerousText(rawVal)) continue;

      let finalValue: unknown = rawVal;
      let confidence: Confidence = item.confidence;
      if (singleCitation && confidence === 'high') {
        confidence = 'medium';
      }

      if (item.field === 'google_rating') {
        const num = typeof finalValue === 'number' ? finalValue : typeof finalValue === 'string' ? Number(finalValue) : NaN;
        if (!Number.isFinite(num) || num < 0 || num > 5) continue;
        finalValue = Math.round(num * 100) / 100;
      } else if (item.field === 'google_review_count') {
        const num = typeof finalValue === 'number' ? finalValue : typeof finalValue === 'string' ? Number(finalValue) : NaN;
        if (!Number.isFinite(num) || num < 0 || !Number.isInteger(num)) continue;
        finalValue = num;
      } else if (item.field === 'business_phone') {
        const phoneStr = typeof finalValue === 'string' ? finalValue.trim() : '';
        if (!/^[\d\s+().-]{7,30}$/.test(phoneStr)) continue;
        const digits = phoneStr.replace(/\D/g, '');
        if (digits.length < 7 || digits.length > 15) continue;
        finalValue = phoneStr;
      } else if (item.field === 'business_email') {
        const email = typeof finalValue === 'string' ? finalValue.trim() : '';
        if (!/^[^\s@<>'"\\]+@[^\s@<>'"\\]+\.[^\s@<>'"\\]+$/.test(email)) continue;
        const emailDomain = email.toLowerCase().slice(email.lastIndexOf('@') + 1);
        if (isFreeMailbox(emailDomain)) {
          confidence = 'low';
        }
        finalValue = email;
      } else if (URL_FIELDS.has(item.field)) {
        if (typeof finalValue !== 'string' || !isSafeHttpUrl(finalValue)) continue;
        const urlHost = hostOf(finalValue);
        if (!urlHost || BLOCKED_CITATION_HOSTS.test(urlHost)) continue;
        finalValue = finalValue.trim();
      } else if (item.field === 'domain') {
        if (typeof finalValue !== 'string') continue;
        const h = hostOf(finalValue);
        if (!h) continue;
        finalValue = h;
      } else if (item.field === 'social_links') {
        if (!Array.isArray(finalValue)) continue;
        const safeLinks = finalValue
          .map((u) => String(u).trim())
          .filter((u) => isSafeHttpUrl(u) && !PERSONAL_LINKEDIN_RE.test(u));
        if (!safeLinks.length) continue;
        finalValue = [...new Set(safeLinks)].slice(0, 10);
      } else if (typeof finalValue === 'string') {
        const scrubbed = scrubProseString(finalValue);
        if (!scrubbed) continue;
        finalValue = scrubbed;
      } else if (Array.isArray(finalValue)) {
        const scrubbedArr = finalValue
          .map((v) => scrubProseString(String(v)))
          .filter((v): v is string => v !== null);
        if (!scrubbedArr.length) continue;
        finalValue = scrubbedArr;
      } else {
        continue;
      }

      const candidate = tryValidateFact({
        field: item.field,
        value: finalValue,
        sourceUrl: canonicalSourceUrl,
        method: 'grounded_search',
        confidence,
        fetchedAt,
        expiresAt,
      });
      if (!candidate) continue;

      const key = `${candidate.field}::${candidate.sourceUrl}`;
      const existing = deduped.get(key);
      if (!existing || CONFIDENCE_RANK[candidate.confidence] > CONFIDENCE_RANK[existing.confidence]) {
        deduped.set(key, candidate);
      }
    }

    return {
      facts: [...deduped.values()],
      costInr,
    };
  }
}
