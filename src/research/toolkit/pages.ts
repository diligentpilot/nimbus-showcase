import {
  DEFAULT_UA, FetchBlocked, TIMEOUT_MS, assertSafeUrl, defaultLookup, defaultTransport, extractPageLinks, htmlToText,
  isSearchRedirectLink, parseRobots, robotsAllows, safeGet, type FetchDeps,
} from '../fetch.js';

// Reads ONE public page or ONE feed (no crawling) on top of the SSRF-hardened fetcher.
// Whatever the page says is returned as plain text data; nothing here interprets it.

export type PageRead = { url: string; title: string; text: string; links: { url: string; text: string }[]; fetchedAt: string };
export type FeedItem = { title: string; url: string; summary: string; published?: string };

const DEFAULT_MAX_CHARS = 12000;
const DEFAULT_MAX_ITEMS = 50;
const MAX_LINKS = 100;
const FEED_TYPES = ['application/rss+xml', 'application/atom+xml', 'application/xml', 'text/xml'];

async function assertRobotsAllow(rawUrl: string, deps: FetchDeps): Promise<void> {
  let u: URL;
  try { u = new URL(rawUrl); } catch { throw new FetchBlocked('invalid url'); }
  let rules = { rules: [] as { allow: boolean; path: string }[] };
  try {
    const r = await safeGet(`${u.protocol}//${u.host}/robots.txt`, deps, ['text/plain', 'text/html']);
    if (r.status === 200) rules = parseRobots(r.text, deps.userAgent ?? DEFAULT_UA);
  } catch (e) {
    if (e instanceof FetchBlocked) throw e; // the host itself is not allowed
    /* robots unreachable: proceed */
  }
  if (!robotsAllows(rules, u.pathname + u.search)) throw new FetchBlocked('this site asks robots not to read that page');
}

/**
 * Gemini search results are Google redirect links that only forward to the real site. Google's robots.txt disallows them, so they
 * are not read: one request asks where the link leads (nothing from Google is read), and the real address is then read with the
 * usual checks (public address, blocked sites, robots.txt of that site).
 */
async function followSearchLink(url: string, deps: FetchDeps): Promise<string> {
  let u: URL;
  try { u = new URL(url); } catch { throw new FetchBlocked('invalid url'); }
  if (!isSearchRedirectLink(u)) return url;
  const lookup = deps.lookup ?? defaultLookup;
  const transport = deps.transport ?? defaultTransport;
  const ip = await assertSafeUrl(u, lookup);
  const res = await transport(u, ip, { 'user-agent': deps.userAgent ?? DEFAULT_UA, accept: 'text/html', host: u.host }, AbortSignal.timeout(deps.timeoutMs ?? TIMEOUT_MS));
  res.destroy();
  const loc = res.headers.location;
  if (![301, 302, 303, 307, 308].includes(res.status) || typeof loc !== 'string' || !loc) {
    throw new Error('That search link has expired or does not lead to a website.');
  }
  let target: URL;
  try { target = new URL(loc, u); } catch { throw new FetchBlocked('invalid url'); }
  if (!/^https?:$/.test(target.protocol)) throw new FetchBlocked('invalid url');
  if (isSearchRedirectLink(target)) throw new Error('That search link has expired or does not lead to a website.');
  return target.toString();
}

export async function readPage(url: string, deps: FetchDeps & { now?: () => Date; maxChars?: number } = {}): Promise<PageRead> {
  url = await followSearchLink(url, deps);
  await assertRobotsAllow(url, deps);
  const d = await safeGet(url, deps);
  if (d.url !== new URL(url).toString()) await assertRobotsAllow(d.url, deps); // redirected: recheck the final host and path
  if (d.status >= 400) throw new Error(`page could not be read (status ${d.status})`);
  const t = htmlToText(d.text);
  const links = extractPageLinks(d.text, d.url)
    .filter((l) => /^https?:/i.test(l.href))
    .slice(0, MAX_LINKS)
    .map((l) => ({ url: l.href, text: l.text }));
  return {
    url: d.url,
    title: t.title,
    text: t.text.slice(0, deps.maxChars ?? DEFAULT_MAX_CHARS),
    links,
    fetchedAt: (deps.now ?? (() => new Date()))().toISOString(),
  };
}

// ---------- feeds ----------
const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1]!.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ' ';
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}
function plain(raw: string): string {
  // Entities are decoded exactly once; CDATA content is already literal. Any HTML left over is stripped.
  // Every step is a single forward pass: a "<" with no later ">" is plain text.
  let joined = '';
  let i = 0;
  while (i < raw.length) {
    const c = raw.indexOf('<![CDATA[', i);
    if (c < 0) { joined += decode(raw.slice(i)); break; }
    const end = raw.indexOf(']]>', c + 9);
    if (end < 0) { joined += decode(raw.slice(i)); break; }
    joined += decode(raw.slice(i, c)) + raw.slice(c + 9, end);
    i = end + 3;
  }
  let out = '';
  i = 0;
  while (i < joined.length) {
    const lt = joined.indexOf('<', i);
    if (lt < 0) { out += joined.slice(i); break; }
    const gt = joined.indexOf('>', lt);
    if (gt < 0) { out += joined.slice(i); break; } // no later ">" anywhere: the rest is plain text
    out += joined.slice(i, lt) + ' ';
    i = gt + 1;
  }
  return out.replace(/\s+/g, ' ').trim();
}
/** Index of the next `<name` at or after `from` that is a real tag start (not `<names`), or -1. */
function nextOpen(lower: string, name: string, from: number): number {
  const open = `<${name.toLowerCase()}`;
  let pos = from;
  for (;;) {
    const o = lower.indexOf(open, pos);
    if (o < 0) return -1;
    const after = lower[o + open.length];
    if (after === undefined || /[\s>\/]/.test(after)) return o;
    pos = o + open.length;
  }
}
function tag(block: string, name: string): string | undefined {
  const lower = block.toLowerCase();
  const o = nextOpen(lower, name, 0);
  if (o < 0) return undefined;
  const gt = lower.indexOf('>', o);
  if (gt < 0) return undefined;
  if (lower[gt - 1] === '/') return '';
  const c = lower.indexOf(`</${name.toLowerCase()}`, gt);
  if (c < 0) return undefined;
  return block.slice(gt + 1, c);
}
function linkOf(block: string): string {
  const text = tag(block, 'link');
  if (text && plain(text)) return plain(text);
  const lower = block.toLowerCase();
  const tags: string[] = [];
  let pos = 0;
  while (tags.length < 20) {
    const o = nextOpen(lower, 'link', pos);
    if (o < 0) break;
    const gt = lower.indexOf('>', o);
    if (gt < 0) break;
    tags.push(block.slice(o + 5, Math.min(gt, o + 2005)));
    pos = gt + 1;
  }
  const pick = tags.find((a) => /rel\s*=\s*["']alternate["']/i.test(a)) ?? tags.find((a) => !/rel\s*=/i.test(a)) ?? tags[0];
  const href = pick ? /href\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(pick) : null;
  return decode((href?.[1] ?? href?.[2] ?? '').trim());
}
function httpUrl(raw: string, base: string): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw, base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
  } catch { return null; }
}
/** Forward-only scan for <name ...>...</name> blocks; stops at the first missing closing tag. */
function* scanBlocks(text: string, name: string): Generator<string> {
  const lower = text.toLowerCase();
  const close = `</${name}`;
  let pos = 0;
  for (;;) {
    const o = nextOpen(lower, name, pos);
    if (o < 0) return;
    const gt = lower.indexOf('>', o);
    if (gt < 0) return;
    const c = lower.indexOf(close, gt);
    if (c < 0) return;
    yield text.slice(gt + 1, c);
    pos = c + close.length;
  }
}

export async function readFeed(url: string, deps: FetchDeps & { now?: () => Date; maxItems?: number } = {}): Promise<FeedItem[]> {
  await assertRobotsAllow(url, deps);
  const d = await safeGet(url, deps, FEED_TYPES);
  if (d.url !== new URL(url).toString()) await assertRobotsAllow(d.url, deps); // redirected: recheck the final host and path
  if (d.status >= 400) throw new Error(`feed could not be read (status ${d.status})`);
  const maxItems = deps.maxItems ?? DEFAULT_MAX_ITEMS;
  const collect = maxItems * 4; // bounded work before sorting
  const isSitemap = /<urlset\b/i.test(d.text);
  if (!isSitemap && !/<(rss|feed|rdf:rdf)\b/i.test(d.text)) throw new Error('That address is not a feed or sitemap.');
  const rows: { item: FeedItem; ms: number; idx: number }[] = [];
  const add = (item: FeedItem | null, published: string) => {
    if (!item) return;
    const ms = published ? Date.parse(published) : NaN;
    if (published) item.published = Number.isNaN(ms) ? published : new Date(ms).toISOString();
    rows.push({ item, ms: Number.isNaN(ms) ? -Infinity : ms, idx: rows.length });
  };
  if (isSitemap) {
    for (const b of scanBlocks(d.text, 'url')) {
      if (rows.length >= collect) break;
      const loc = httpUrl(plain(tag(b, 'loc') ?? ''), d.url);
      if (!loc) continue;
      const seg = new URL(loc).pathname.split('/').filter(Boolean).pop() ?? '';
      let last = seg;
      try { last = decodeURIComponent(seg); } catch { /* malformed percent sequence: keep the raw segment */ }
      last = last.slice(0, 300);
      add({ title: last || loc, url: loc, summary: '' }, plain(tag(b, 'lastmod') ?? ''));
    }
  } else {
    const blocks = function* () { yield* scanBlocks(d.text, 'item'); yield* scanBlocks(d.text, 'entry'); };
    for (const b of blocks()) {
      if (rows.length >= collect) break; // only kept items count toward the cap
      const link = httpUrl(linkOf(b), d.url);
      if (!link) continue;
      const pub = tag(b, 'pubDate') ?? tag(b, 'published') ?? tag(b, 'updated') ?? tag(b, 'dc:date');
      add({
        title: plain(tag(b, 'title') ?? '').slice(0, 300),
        url: link,
        summary: plain(tag(b, 'description') ?? tag(b, 'summary') ?? tag(b, 'content:encoded') ?? tag(b, 'content') ?? '').slice(0, 1000),
      }, pub ? plain(pub) : '');
    }
  }
  rows.sort((a, b) => b.ms - a.ms || a.idx - b.idx); // newest first; undated keep order, after dated
  return rows.slice(0, maxItems).map((x) => x.item);
}
