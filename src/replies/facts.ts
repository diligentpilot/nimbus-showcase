// A check in code, not in the model: money, percentages and links in a reply must appear in something the owner provided.
import type { ReplySources } from './decide.js';

const plain = (t: string) => t.replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966));
const NUM = String.raw`\d[\d,]*(?:\.\d+)?`;
const UNIT = String.raw`(?:\s?(k|lakhs?|lacs?|crores?)\b)?`;
const MONEY = [
  new RegExp(String.raw`(?:₹|\$|€|£|\brs\.?|\binr\b|\busd\b)\s?(${NUM})${UNIT}`, 'gi'),
  new RegExp(String.raw`(${NUM})${UNIT}\s?(?:\/-|(?:rupees?|rs\b|inr\b|usd\b|dollars?\b)|रुप)`, 'gi'),
  new RegExp(String.raw`(${NUM})\s?(lakhs?|lacs?|crores?)\b`, 'gi'),
];
const PERCENT = new RegExp(String.raw`(${NUM})\s?(?:%|percent\b|per cent\b|प्रतिशत)`, 'gi');
const LINK = /(?<![@\w.-])(?:https?:\/\/[^\s<>"')\]]+|(?:www\.)?[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:com|in|io|co|net|org|ai|app|shop|store)\b(?:\/[^\s<>"')\]]*)?)/gi;

function amount(n: string, unit: string | undefined): number {
  const v = Number(n.replace(/,/g, ''));
  const u = (unit ?? '').toLowerCase();
  return v * (u === 'k' ? 1e3 : /^la/.test(u) ? 1e5 : /^cr/.test(u) ? 1e7 : 1);
}
function money(t: string): { text: string; value: number }[] {
  return MONEY.flatMap((re) => [...t.matchAll(re)].map((m) => ({ text: m[0].trim(), value: amount(m[1]!, m[2]) })));
}
const percents = (t: string) => [...t.matchAll(PERCENT)].map((m) => ({ text: m[0].trim(), value: Number(m[1]!.replace(/,/g, '')) }));
const tidy = (l: string) => l.replace(/[.,;:!?]+$/, '').replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '').toLowerCase();
const links = (t: string) => [...t.matchAll(LINK)].map((m) => ({ text: m[0].replace(/[.,;:!?]+$/, ''), value: tidy(m[0]) }));

export function unsupportedClaims(body: string, s: ReplySources): string[] {
  const text = plain(body);
  const known = plain([s.playbook, ...s.ownerFacts, s.instructions, s.bookingLink ?? '', s.ownerNote ?? ''].join('\n'));
  // A price written without a currency ("Basic: 4999") still counts when the number is at least 100.
  const amounts = new Set([...money(known).map((m) => m.value), ...[...known.matchAll(new RegExp(NUM, 'g'))].map((m) => amount(m[0], undefined)).filter((v) => v >= 100)]);
  const pct = new Set(percents(known).map((p) => p.value));
  const urls = new Set(links(known).map((l) => l.value));
  const bad = [
    ...money(text).filter((m) => !amounts.has(m.value)),
    ...percents(text).filter((p) => !pct.has(p.value)),
    ...links(text).filter((l) => !urls.has(l.value)),
  ].map((c) => c.text);
  return [...new Set(bad)];
}
