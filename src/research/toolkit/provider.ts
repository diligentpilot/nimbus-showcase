import type { LLM } from '../../llm/types.js';
import { isBlockedHost, isSearchRedirectLink } from '../fetch.js';

export type SearchResult = { title: string; url: string; snippet: string };

export interface SearchProvider {
  id: string;
  search(query: string, o?: { place?: string; period?: string; signal?: AbortSignal }): Promise<SearchResult[]>;
}

export type SearchErrorCode = 'quota' | 'unavailable' | 'bad_request';

const MESSAGES: Record<SearchErrorCode, string> = {
  quota: 'Search is busy right now, try again in a little while.',
  unavailable: 'Search is not available right now, try again in a little while.',
  bad_request: 'That search could not be run. Try rewording it.',
};

export class SearchProviderError extends Error {
  readonly code: SearchErrorCode;
  constructor(code: SearchErrorCode) {
    super(MESSAGES[code]);
    this.name = 'SearchProviderError';
    this.code = code;
  }
}

const MAX_RESULTS = 10;

function classify(e: unknown): SearchErrorCode {
  const msg = e instanceof Error ? e.message : String(e);
  if (/(?:http|status)\s*:?\s*429\b|^\s*429\b|quota|RESOURCE_EXHAUSTED/i.test(msg)) return 'quota';
  if (/\bhttp 400\b/i.test(msg)) return 'bad_request';
  return 'unavailable';
}

const isRedirectHost = isSearchRedirectLink;

/** Redirect links hide the real site; its name is in the title, so a blocked site is spotted there. */
const SITE_NAMES = 'linkedin|facebook|instagram|twitter|x|tiktok|snapchat|truecaller|whatsapp|telegram';
const SITE_NAME_ONLY = new RegExp(`^(?:${SITE_NAMES})(?:\\.?com)?$`);
// Profile-style titles: "Acme | LinkedIn", "Jane Doe - Facebook", "acme (@acme) • Instagram photos and videos".
const PROFILE_TITLE = new RegExp(`(?:\\s[-|\u2013\u2022\u00b7]\\s+(?:${SITE_NAMES})(?:\\.?com)?|\\sinstagram photos and videos)$`);

/** Only pages ON these sites are dropped; articles that merely mention them are kept. */
function titleIsBlocked(title: string): boolean {
  const clean = (x: string) => x.replace(/:\d+$/, '').replace(/\.$/, '').replace(/^www\./, '');
  const t = clean(title.trim().toLowerCase());
  const first = clean(t.split(/[\s/]/)[0] ?? '');
  return isBlockedHost(t) || isBlockedHost(first) || SITE_NAME_ONLY.test(t) || PROFILE_TITLE.test(t);
}

function words(s: string): string[] {
  return s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3);
}

/** The sentence of the answer that shares the most words with the source title; empty when none does. */
function snippetFor(answer: string, title: string, url: string): string {
  const sentences = answer.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  const keys = new Set(words(title));
  try {
    for (const w of words(new URL(url).hostname.replace(/^www\./, '').split('.')[0] ?? '')) keys.add(w);
  } catch { /* url already validated by caller */ }
  let best = '';
  let bestScore = 0;
  for (const s of sentences) {
    const score = words(s).filter((w) => keys.has(w)).length;
    if (score > bestScore) { best = s; bestScore = score; }
  }
  return best.slice(0, 300);
}

/** Web search through Gemini's Google Search grounding: sources come from the citations. */
export class GeminiSearchProvider implements SearchProvider {
  readonly id = 'gemini';
  private readonly llm: LLM;

  constructor(opts: { llm: LLM }) {
    this.llm = opts.llm;
  }

  // `signal` is accepted for the interface; LLM.generate has no abort option yet.
  async search(query: string, o?: { place?: string; period?: string; signal?: AbortSignal }): Promise<SearchResult[]> {
    const parts = [query.trim()];
    if (o?.place) parts.push(`Place: ${o.place}`);
    if (o?.period) parts.push(`Period: ${o.period}`);
    let res;
    try {
      res = await this.llm.generate({
        system:
          'You answer a search question using Google Search. Answer briefly and cite your sources. Only use public business information; never look up private individuals or social profiles.',
        messages: [{ role: 'user', content: parts.join('\n') }],
        grounding: true,
        temperature: 0.1,
      });
    } catch (e) {
      throw new SearchProviderError(classify(e));
    }
    const seen = new Set<string>();
    const out: SearchResult[] = [];
    for (const c of res.citations ?? []) {
      if (!c || typeof c.url !== 'string') continue;
      let u: URL;
      try { u = new URL(c.url.trim()); } catch { continue; }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      if (u.username || u.password) continue;
      if (isBlockedHost(u.hostname.toLowerCase())) continue;
      const url = c.url.trim();
      const title = typeof c.title === 'string' ? c.title : '';
      if (titleIsBlocked(title)) continue;
      const key = isRedirectHost(u) && title.trim() ? `title:${title.trim().toLowerCase()}` : url;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ title, url, snippet: snippetFor(res.text ?? '', title, url) });
      if (out.length >= MAX_RESULTS) break;
    }
    return out;
  }
}
