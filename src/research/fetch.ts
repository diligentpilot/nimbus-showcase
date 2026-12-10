import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import type { Readable } from 'node:stream';

// Safe fetcher for public company websites. SSRF-hardened: http/https on 80/443 only, every resolved
// address is checked (including after each redirect, and again at connect time via a pinned IP),
// max 3 redirects, 8 s total per request, 500 KB body cap, text/html only, robots.txt honoured.

export const DEFAULT_UA = 'GtmResearchBot/1.0 (+company-research; business websites only)';
export const MAX_BYTES = 500 * 1024;
export const TIMEOUT_MS = 8000;
export const MAX_REDIRECTS = 3;
export const MAX_PAGES = 3;

// Domains we never fetch: personal social profiles / people-search. Business site only.
const BLOCKED_HOSTS = /(^|\.)(linkedin\.com|facebook\.com|fb\.com|instagram\.com|twitter\.com|x\.com|tiktok\.com|snapchat\.com|truecaller\.com|wa\.me|whatsapp\.com|t\.me|telegram\.org)$/i;

export function isBlockedHost(host: string): boolean {
  return BLOCKED_HOSTS.test(host);
}

export class FetchBlocked extends Error {}

/** A Google search result link (Gemini grounding) that only forwards to the real site. */
export function isSearchRedirectLink(u: URL): boolean {
  const h = u.hostname.toLowerCase();
  return h === 'vertexaisearch.cloud.google.com' || (h.endsWith('.google.com') && u.pathname.includes('grounding-api-redirect'));
}

function v4ToInt(ip: string): number {
  return ip.split('.').reduce((a, o) => a * 256 + Number(o), 0);
}
const V4_BLOCKS: [string, number][] = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
];

export function isPrivateIp(ip: string): boolean {
  const fam = net.isIP(ip);
  if (fam === 4) {
    const n = v4ToInt(ip);
    return V4_BLOCKS.some(([base, bits]) => {
      const size = 2 ** (32 - bits);
      const b = v4ToInt(base);
      return n >= b && n < b + size;
    });
  }
  if (fam === 6) {
    const s = ip.toLowerCase().split('%')[0]!;
    // IPv4-mapped / compatible forms: ::ffff:1.2.3.4 or ::ffff:7f00:1
    const dotted = /^(?:0{0,4}:){0,5}(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (dotted) return isPrivateIp(dotted[1]!);
    const hexMapped = /^(?:0{0,4}:){0,5}ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
    if (hexMapped) {
      const hi = parseInt(hexMapped[1]!, 16), lo = parseInt(hexMapped[2]!, 16);
      return isPrivateIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    const first = s.split(':')[0] || '0';
    const w = parseInt(first, 16);
    if (s === '::' || s === '::1') return true;
    if ((w & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((w & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((w & 0xff00) === 0xff00) return true; // multicast
    if (s.startsWith('64:ff9b:')) return true; // NAT64: could embed a private v4
    if (s.startsWith('2001:db8')) return true;
    if (s.startsWith('::')) return true; // other ::x forms (v4-compatible etc.)
    return false;
  }
  return true; // not an IP: treat as unsafe
}

export type Lookup = (host: string) => Promise<string[]>;
export const defaultLookup: Lookup = async (host) => (await dns.promises.lookup(host, { all: true })).map((a) => a.address);

export interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Readable;
  destroy(): void;
}
/** Connects to a PRE-VALIDATED ip (pinned: no second DNS lookup, so no rebinding window). */
export type Transport = (url: URL, ip: string, headers: Record<string, string>, signal: AbortSignal) => Promise<RawResponse>;

export const defaultTransport: Transport = (url, ip, headers, signal) =>
  new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        host: url.hostname, port: url.port || undefined, path: url.pathname + url.search, method: 'GET', headers, signal,
        servername: net.isIP(url.hostname) ? undefined : url.hostname,
        // Pinned: never re-resolves. Node's happy-eyeballs asks for `all: true` (array form).
        lookup: ((_h: string, o: { all?: boolean }, cb: (e: Error | null, a: unknown, f?: number) => void) =>
          o?.all ? cb(null, [{ address: ip, family: net.isIP(ip) }]) : cb(null, ip, net.isIP(ip))) as never,
      },
      (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res, destroy: () => res.destroy() }),
    );
    req.on('error', reject);
    req.end();
  });

export interface FetchDeps {
  lookup?: Lookup;
  transport?: Transport;
  userAgent?: string;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  includeFooter?: boolean;
  preferContactLinks?: boolean;
  extractLinks?: boolean;
}

export interface FetchedDoc {
  url: string; // final URL after redirects
  status: number;
  contentType: string;
  text: string; // raw decoded body (capped)
  truncated: boolean;
}

/** Throws FetchBlocked for anything we refuse to touch. */
export async function assertSafeUrl(u: URL, lookup: Lookup): Promise<string> {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new FetchBlocked(`scheme not allowed: ${u.protocol}`);
  if (u.username || u.password) throw new FetchBlocked('credentials in URL not allowed');
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  if (port !== 80 && port !== 443) throw new FetchBlocked(`port not allowed: ${port}`);
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan')) {
    throw new FetchBlocked(`host not allowed: ${host}`);
  }
  if (isBlockedHost(host)) throw new FetchBlocked(`social/personal profile hosts are never fetched: ${host}`);
  let ips: string[];
  if (net.isIP(host)) ips = [host];
  else {
    try { ips = await lookup(host); } catch (e) { throw new FetchBlocked(`dns failed for ${host}: ${String(e)}`); }
  }
  if (!ips.length) throw new FetchBlocked(`no address for ${host}`);
  for (const ip of ips) if (isPrivateIp(ip)) throw new FetchBlocked(`${host} resolves to a private/reserved address`);
  return ips[0]!;
}

async function readCapped(res: RawResponse, max: number, enc: string): Promise<{ buf: Buffer; truncated: boolean }> {
  let stream: Readable = res.body;
  const e = enc.toLowerCase();
  if (e === 'gzip' || e === 'x-gzip') stream = res.body.pipe(zlib.createGunzip());
  else if (e === 'deflate') stream = res.body.pipe(zlib.createInflate());
  else if (e === 'br') stream = res.body.pipe(zlib.createBrotliDecompress());
  const chunks: Buffer[] = [];
  let n = 0;
  let truncated = false;
  try {
    for await (const c of stream) {
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
      if (n + b.length > max) { chunks.push(b.subarray(0, max - n)); n = max; truncated = true; break; }
      chunks.push(b); n += b.length;
    }
  } finally {
    res.destroy();
    if (stream !== res.body) stream.destroy();
  }
  return { buf: Buffer.concat(chunks), truncated };
}

/** GET with SSRF checks on every hop. `accept` lists allowed content-type prefixes. */
export async function safeGet(rawUrl: string, deps: FetchDeps = {}, accept: string[] = ['text/html', 'application/xhtml+xml']): Promise<FetchedDoc> {
  const lookup = deps.lookup ?? defaultLookup;
  const transport = deps.transport ?? defaultTransport;
  const maxRedirects = deps.maxRedirects ?? MAX_REDIRECTS;
  const max = deps.maxBytes ?? MAX_BYTES;
  const signal = AbortSignal.timeout(deps.timeoutMs ?? TIMEOUT_MS);
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new FetchBlocked('invalid url'); }
  for (let hop = 0; ; hop++) {
    const ip = await assertSafeUrl(url, lookup);
    const res = await transport(url, ip, {
      'user-agent': deps.userAgent ?? DEFAULT_UA, accept: accept.join(','), 'accept-encoding': 'gzip, deflate, br', host: url.host,
    }, signal);
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      res.destroy();
      const loc = res.headers.location;
      if (!loc || typeof loc !== 'string') throw new Error('redirect without location');
      if (hop >= maxRedirects) throw new Error('too many redirects');
      url = new URL(loc, url);
      continue;
    }
    const ct = String(res.headers['content-type'] ?? '').toLowerCase();
    if (res.status >= 400 || !accept.some((a) => ct.startsWith(a))) {
      res.destroy();
      if (res.status < 400) throw new Error(`content-type not allowed: ${ct || 'none'}`);
      return { url: url.toString(), status: res.status, contentType: ct, text: '', truncated: false };
    }
    const timeout = new Promise<never>((_, rej) => signal.addEventListener('abort', () => { res.destroy(); rej(new Error('timeout')); }, { once: true }));
    const { buf, truncated } = await Promise.race([readCapped(res, max, String(res.headers['content-encoding'] ?? '')), timeout]);
    return { url: url.toString(), status: res.status, contentType: ct, text: buf.toString('utf8'), truncated };
  }
}

// ---------- robots.txt ----------
export interface RobotsRules { rules: { allow: boolean; path: string }[] }

export function parseRobots(txt: string, ua: string): RobotsRules {
  const token = ua.split(/[\/\s]/)[0]!.toLowerCase();
  const groups: { agents: string[]; rules: { allow: boolean; path: string }[] }[] = [];
  let cur: (typeof groups)[number] | null = null;
  let lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const k = m[1]!.toLowerCase(), v = m[2]!.trim();
    if (k === 'user-agent') {
      if (!cur || !lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(v.toLowerCase());
      lastWasAgent = true;
    } else if ((k === 'allow' || k === 'disallow') && cur) {
      lastWasAgent = false;
      if (v) cur.rules.push({ allow: k === 'allow', path: v });
    } else lastWasAgent = false;
  }
  const specific = groups.filter((g) => g.agents.some((a) => a !== '*' && token.includes(a)));
  const chosen = specific.length ? specific : groups.filter((g) => g.agents.includes('*'));
  return { rules: chosen.flatMap((g) => g.rules) };
}

function ruleMatches(path: string, pattern: string): boolean {
  const anchored = pattern.endsWith('$');
  const p = anchored ? pattern.slice(0, -1) : pattern;
  const re = new RegExp('^' + p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + (anchored ? '$' : ''));
  return re.test(path);
}

export function robotsAllows(r: RobotsRules, pathAndQuery: string): boolean {
  let best: { allow: boolean; len: number } | null = null;
  for (const rule of r.rules) {
    if (!ruleMatches(pathAndQuery, rule.path)) continue;
    const len = rule.path.length;
    if (!best || len > best.len || (len === best.len && rule.allow)) best = { allow: rule.allow, len };
  }
  return best ? best.allow : true;
}

// ---------- HTML -> text ----------
const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', hellip: '...', copy: '(c)' };
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1]!.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ' ';
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

export function htmlToText(
  html: string,
  opts?: { includeFooter?: boolean },
): { title: string; description: string; text: string } {
  const title = decodeEntities((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').replace(/\s+/g, ' ').trim()).slice(0, 200);
  const metaTag = /<meta\b[^>]*\b(?:name|property)\s*=\s*["'](?:description|og:description)["'][^>]*>/i.exec(html)?.[0] ?? '';
  const description = decodeEntities(/content\s*=\s*"([^"]*)"|content\s*=\s*'([^']*)'/i.exec(metaTag)?.slice(1).find(Boolean) ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
  const stripPattern = opts?.includeFooter
    ? /<(script|style|noscript|svg|template|iframe|head|nav)\b[\s\S]*?<\/\1\s*>/gi
    : /<(script|style|noscript|svg|template|iframe|head|nav|footer)\b[\s\S]*?<\/\1\s*>/gi;
  const body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(stripPattern, ' ')
    .replace(/<\/(p|div|li|h[1-6]|section|article|footer|tr|br)\s*>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, ' ');
  const text = decodeEntities(body)
    .split('\n').map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim()).filter(Boolean).join('\n')
    .replace(/\n{3,}/g, '\n\n');
  return { title, description, text };
}

const SKIP_EXT = /\.(pdf|jpe?g|png|gif|svg|webp|zip|docx?|xlsx?|pptx?|mp4|mp3|css|js|ico|xml)(\?|#|$)/i;
const WANT = /(about|company|who-?we|our-?story|products?|services?|solutions?|what-?we|offerings?|platform|industries)/i;
const WANT_CONTACT = /(about|company|who-?we|our-?story|products?|services?|solutions?|what-?we|offerings?|platform|industries|contact|reach|get-in-touch|team|leadership|founders?|book|appointment|demo)/i;

export function sameSite(a: string, b: string): boolean {
  const n = (h: string) => h.toLowerCase().replace(/^www\./, '');
  return n(a) === n(b);
}

/** Up to `limit` same-site pages (about/products/services...) linked from the homepage. */
export function pickLinks(html: string, base: string, limit = 2, opts?: { preferContactLinks?: boolean }): string[] {
  const baseUrl = new URL(base);
  const scored: { url: string; score: number }[] = [];
  const seen = new Set<string>([baseUrl.pathname.replace(/\/$/, '') || '/']);
  const want = opts?.preferContactLinks ? WANT_CONTACT : WANT;
  for (const m of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const href = (m[1] ?? m[2] ?? '').trim();
    if (!href || href.startsWith('#') || /^(mailto|tel|javascript):/i.test(href)) continue;
    let u: URL;
    try { u = new URL(href, baseUrl); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || !sameSite(u.hostname, baseUrl.hostname) || SKIP_EXT.test(u.pathname)) continue;
    const key = u.pathname.replace(/\/$/, '') || '/';
    if (seen.has(key) || !want.test(u.pathname)) continue;
    seen.add(key);
    const score = opts?.preferContactLinks
      ? (/contact|reach|get-in-touch/i.test(u.pathname)
          ? 5
          : /about|company|who-?we|story/i.test(u.pathname)
            ? 4
            : /team|leadership|founders?/i.test(u.pathname)
              ? 3
              : /product|service|solution|platform|book|appointment|demo/i.test(u.pathname)
                ? 2
                : 1)
      : (/about|company|who-?we|story/i.test(u.pathname) ? 3 : /product|service|solution|platform/i.test(u.pathname) ? 2 : 1);
    scored.push({ url: `${baseUrl.protocol}//${baseUrl.host}${u.pathname}`, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((s) => s.url);
}

export interface ExtractedLink {
  href: string;
  text: string;
  kind: 'tel' | 'mailto' | 'whatsapp' | 'booking' | 'social' | 'other';
}

const WHATSAPP_HOST_RE = /(^|\.)(wa\.me|api\.whatsapp\.com|chat\.whatsapp\.com)$/i;
const BOOKING_HOST_RE = /(^|\.)(cal\.com|calendly\.com|tidycal\.com|acuityscheduling\.com|topmate\.io|appointy\.com)$/i;
const SOCIAL_HOST_RE = /(^|\.)(facebook\.com|fb\.com|instagram\.com|twitter\.com|x\.com|youtube\.com|youtu\.be|github\.com)$/i;

/**
 * Well-known redirect wrappers (Google Sites wraps every external link in google.com/url?q=...). Returns the decoded target, or null when the URL is not a
 * wrapper. The wrapper is never fetched; only its href is read. Up to two levels are unwrapped by the caller.
 */
export function unwrapRedirect(u: URL): URL | null {
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  let raw: string | null = null;
  if (host === 'google.com' && u.pathname === '/url') raw = u.searchParams.get('q') ?? u.searchParams.get('url');
  else if ((host === 'l.facebook.com' || host === 'lm.facebook.com') && u.pathname === '/l.php') raw = u.searchParams.get('u');
  else if (host === 'l.instagram.com') raw = u.searchParams.get('u');
  if (!raw) return null;
  try { return new URL(raw); } catch { return null; }
}

/** Hosts a page link must never point at (the same private-address rules the fetcher applies, checked on the literal host). */
export function isDisallowedLinkHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  return net.isIP(h) !== 0 && isPrivateIp(h);
}

/** Extracts safe http/https, tel:, and mailto: anchor links, classifying WhatsApp, booking, and business social URLs. */
export function extractPageLinks(html: string, baseUrl: string): ExtractedLink[] {
  let base: URL;
  try { base = new URL(baseUrl); } catch { return []; }
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  const out: ExtractedLink[] = [];
  const byHref = new Map<string, number>();

  const pushLink = (entry: ExtractedLink) => {
    const key = entry.href.toLowerCase();
    const existingIdx = byHref.get(key);
    if (existingIdx !== undefined) {
      if (!out[existingIdx]!.text && entry.text) out[existingIdx]!.text = entry.text;
      return;
    }
    byHref.set(key, out.length);
    out.push(entry);
  };

  for (const m of cleaned.matchAll(/<a\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = m[1] ?? '';
    const hm = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    const rawHref = decodeEntities((hm?.[1] ?? hm?.[2] ?? hm?.[3] ?? '').trim());
    if (!rawHref || rawHref.startsWith('#')) continue;
    const compact = rawHref.replace(/[\s\u0000-\u001f]+/g, '').toLowerCase();
    if (/^(javascript|data|vbscript|file|about|blob):/i.test(compact)) continue;

    const text = decodeEntities((m[2] ?? '').replace(/<[^>]*>/g, ' '))
      .replace(/[ \t\r\n\u00a0]+/g, ' ')
      .trim()
      .slice(0, 200);

    if (/^tel:/i.test(compact)) {
      let rawTarget: string;
      try {
        const tu = new URL(rawHref);
        rawTarget = decodeURIComponent(tu.pathname);
      } catch {
        rawTarget = rawHref.replace(/^tel:\s*/i, '');
      }
      const target = rawTarget.replace(/[^+\d\s().-]/g, '').replace(/\s+/g, ' ').trim();
      const digits = target.replace(/\D/g, '');
      if (!target || digits.length < 3 || digits.length > 20) continue;
      pushLink({ href: `tel:${target}`, text, kind: 'tel' });
      continue;
    }

    if (/^mailto:/i.test(compact)) {
      let addr: string;
      try {
        const mu = new URL(rawHref);
        addr = decodeURIComponent(mu.pathname).trim();
      } catch {
        continue;
      }
      if (!addr || !/^[^\s@<>'"\\]+@[^\s@<>'"\\]+\.[^\s@<>'"\\]+$/.test(addr)) continue;
      pushLink({ href: `mailto:${addr}`, text, kind: 'mailto' });
      continue;
    }

    let u: URL;
    try { u = new URL(rawHref, base); } catch { continue; }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) continue;
    // unwrap redirect wrappers (google.com/url?q=...) and judge the TARGET by the same rules
    for (let depth = 0; depth < 2; depth++) {
      const inner = unwrapRedirect(u);
      if (!inner) break;
      u = inner;
    }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) continue;
    if (isDisallowedLinkHost(u.hostname)) continue;
    u.hash = '';
    const href = u.toString();
    const host = u.hostname.toLowerCase();

    let kind: ExtractedLink['kind'] = 'other';
    if (WHATSAPP_HOST_RE.test(host) || (/^(?:www\.)?whatsapp\.com$/i.test(host) && /^\/(?:send|message)/i.test(u.pathname))) {
      kind = 'whatsapp';
    } else if (BOOKING_HOST_RE.test(host)) {
      kind = 'booking';
    } else if (/(^|\.)linkedin\.com$/i.test(host)) {
      // Personal LinkedIn profiles (/in/...) are never classified as business social links.
      kind = /^\/in(\/|$)/i.test(u.pathname) ? 'other' : 'social';
    } else if (SOCIAL_HOST_RE.test(host)) {
      kind = 'social';
    }

    pushLink({ href, text, kind });
  }
  return out;
}

export interface SitePage {
  url: string;
  title: string;
  description: string;
  text: string;
  links?: ExtractedLink[];
}

/** Homepage plus up to 2 same-site pages, honouring robots.txt. Returns what could be fetched. */
export async function fetchSite(website: string, deps: FetchDeps = {}): Promise<SitePage[]> {
  const ua = deps.userAgent ?? DEFAULT_UA;
  let home: URL;
  try { home = new URL(/^https?:\/\//i.test(website) ? website : `https://${website}`); } catch { return []; }
  home.hash = '';
  let robots: RobotsRules = { rules: [] };
  try {
    const r = await safeGet(`${home.protocol}//${home.host}/robots.txt`, deps, ['text/plain', 'text/html']);
    if (r.status === 200) robots = parseRobots(r.text, ua);
  } catch (e) {
    if (e instanceof FetchBlocked) return []; // the host itself is not allowed
    /* robots unreachable: proceed */
  }
  const pages: SitePage[] = [];
  const grab = async (u: string): Promise<string | null> => {
    const p = new URL(u);
    if (!robotsAllows(robots, p.pathname + p.search)) return null;
    try {
      const d = await safeGet(u, deps);
      if (d.status >= 400 || !d.text) return null;
      const t = htmlToText(d.text, deps.includeFooter ? { includeFooter: true } : undefined);
      if (t.text.length < 40 && !t.description) return null;
      const page: SitePage = { url: d.url, title: t.title, description: t.description, text: t.text };
      if (deps.extractLinks) page.links = extractPageLinks(d.text, d.url);
      pages.push(page);
      return d.text;
    } catch {
      return null;
    }
  };
  const homeHtml = await grab(home.toString());
  if (homeHtml) {
    const finalHome = pages[0]!.url;
    const links = pickLinks(
      homeHtml,
      finalHome,
      MAX_PAGES - 1,
      deps.preferContactLinks ? { preferContactLinks: true } : undefined,
    );
    for (const l of links) {
      if (pages.length >= MAX_PAGES) break;
      await grab(l);
    }
  }
  return pages;
}
