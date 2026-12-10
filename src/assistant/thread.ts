import { redactSecrets } from './safety.js';

// The rolling summary of the Nimbus thread. Deterministic and extractive (no model call): older turns are condensed to one short line
// each, newest last, so the same history always gives the same summary. It reaches the model as context only (see turn.ts).

export interface FoldMsg { role: 'user' | 'assistant'; content: string; tools?: string[] }

export const SUMMARY_MAX_CHARS = 4000;
const HEADER = 'Condensed earlier turns (oldest first):';
const DROPPED = '(older turns were dropped from this summary)';

const flat = (s: string) => redactSecrets(s).replace(/<\/?untrusted_data[^>]*>/gi, '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
const firstSentence = (s: string, max: number) => {
  const t = flat(s);
  const m = /^(.+?[.!?])(\s|$)/.exec(t);
  const one = m && m[1]!.length >= 12 ? m[1]! : t;
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
};

/** One line per folded message. Assistant lines name the tools it used, because "what was done" matters more than its wording. */
export function summaryLine(m: FoldMsg): string {
  const who = m.role === 'user' ? 'Owner' : 'Nimbus';
  const body = firstSentence(m.content, m.role === 'user' ? 220 : 160);
  const tools = m.role === 'assistant' && m.tools?.length ? ` [used: ${[...new Set(m.tools)].slice(0, 5).join(', ')}]` : '';
  return body || tools ? `- ${who}: ${body}${tools}`.trimEnd() : '';
}

/** Append the folded messages to the previous summary; when it outgrows `maxChars` the oldest lines are dropped. */
export function extractiveSummary(prev: string, folded: FoldMsg[], maxChars = SUMMARY_MAX_CHARS): string {
  const lines = prev ? prev.split('\n').filter((l) => l.startsWith('- ')) : [];
  for (const m of folded) { const l = summaryLine(m); if (l) lines.push(l); }
  let dropped = prev.includes(DROPPED);
  const render = () => [HEADER, ...(dropped ? [DROPPED] : []), ...lines].join('\n');
  let out = render();
  while (out.length > maxChars && lines.length > 1) { lines.shift(); dropped = true; out = render(); }
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}

/**
 * How many of the oldest messages to fold: none while the live messages fit `budget` characters, otherwise enough to bring the rest down to
 * half the budget (so we do not fold on every turn). The newest `keepLast` messages are never folded.
 */
export function foldCount(sizes: number[], budget: number, keepLast = 4): number {
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total <= budget) return 0;
  let remaining = total, n = 0;
  const max = Math.max(0, sizes.length - keepLast);
  while (n < max && remaining > budget / 2) { remaining -= sizes[n]!; n++; }
  return n;
}
