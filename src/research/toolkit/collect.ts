import type { ExtractedItem } from './extract.js';

export type ListEntry = { key: string; name: string; site?: string; sources: { url: string; quote: string }[] };

// Legal-form words only. Words like "jewels" or "jewellers" are part of brand names and stay.
const LEGAL = new Set(['ltd', 'limited', 'pvt', 'private', 'llp', 'inc', 'llc', 'co', 'corp', 'corporation']);
const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'ac', 'edu']);

export function nameKey(name: string): string {
  const words = name.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').split(' ').filter(Boolean);
  while (words.length > 1 && LEGAL.has(words[words.length - 1])) words.pop();
  return words.join(' ');
}

// Shared or aggregator hosts: many unrelated brands live here, so a matching domain proves nothing.
const SHARED_HOSTS = new Set([
  'blogspot.com', 'myshopify.com', 'github.io', 'wixsite.com', 'wordpress.com', 'weebly.com', 'squarespace.com', 'business.site',
  'justdial.com', 'indiamart.com', 'linktr.ee', 'amazon.in', 'amazon.co.in', 'amazon.com', 'flipkart.com', 'instagram.com',
  'facebook.com', 'linkedin.com',
]);
const finish = (d: string): string | undefined => (SHARED_HOSTS.has(d) ? undefined : d);

/** Registered domain of a site address (www removed; keeps three labels under co.in style endings). */
export function siteDomain(site: string | undefined): string | undefined {
  if (!site) return undefined;
  let host: string;
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(site.trim()) ? site.trim() : `https://${site.trim()}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':') || host.startsWith('[')) return undefined; // IP address
  const labels = host.replace(/\.$/, '').split('.').filter(Boolean);
  if (labels.length < 2) return undefined;
  if (labels[0] === 'www') labels.shift();
  const n = labels.length;
  if (n >= 3 && labels[n - 1].length === 2 && SECOND_LEVEL.has(labels[n - 2])) return labels.slice(-3).join('.');
  const reg = labels.slice(-2).join('.');
  return finish(reg);
}

/** Pure: returns new entries; inputs are not changed. Each source URL counts once per entry.
 *  Lookup is by name key first; a registered-domain match is used only when no name key matches. */
export function mergeIntoList(entries: ListEntry[], items: ExtractedItem[]): ListEntry[] {
  const out: ListEntry[] = entries.map((e) => ({ ...e, sources: e.sources.map((s) => ({ ...s })) }));
  const byKey = new Map<string, ListEntry>();
  const bySite = new Map<string, ListEntry>();
  for (const e of out) {
    if (!byKey.has(e.key)) byKey.set(e.key, e);
    if (e.site && !bySite.has(e.site)) bySite.set(e.site, e);
  }
  for (const it of items) {
    const key = nameKey(it.name);
    const site = siteDomain(it.site);
    if (!key && !site) continue;
    let entry = (key ? byKey.get(key) : undefined) ?? (site ? bySite.get(site) : undefined);
    if (!entry) {
      entry = { key: key || site!, name: it.name.trim(), sources: [] };
      if (site) entry.site = site;
      out.push(entry);
      if (!byKey.has(entry.key)) byKey.set(entry.key, entry);
      if (site && !bySite.has(site)) bySite.set(site, entry);
    } else if (site && !entry.site && !bySite.has(site)) {
      entry.site = site;
      bySite.set(site, entry);
    }
    if (!entry.sources.some((s) => s.url === it.sourceUrl)) entry.sources.push({ url: it.sourceUrl, quote: it.quote });
  }
  return out;
}
