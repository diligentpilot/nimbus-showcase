import { createHash } from 'node:crypto';
import type { PreflightChange, PreflightResult } from '../../agents/preflight.js';
import { preflight, verdictLine } from '../../agents/preflight.js';
import { whenWords } from '../../agents/schedule.js';
import { refused, type ToolContext } from './registry.js';

// Glue between the preflight shadow world (src/agents/preflight.ts) and the tools: a short-lived cache so the card and the approval run it
// once, the card's "check" section, and the plain refusal when something cannot work.

const TTL_MS = 90_000;
const cache = new Map<string, { at: number; result: Promise<PreflightResult> }>();
const keyOf = (ws: string, c: PreflightChange) => `${ws}|${createHash('sha1').update(JSON.stringify(c)).digest('hex')}`;

/** Runs preflight for this change (reusing a result less than 90 seconds old for the same change). Never throws: a failure becomes a deterministic result. */
export async function runPreflight(ctx: ToolContext, change: PreflightChange, o: { fresh?: boolean } = {}): Promise<PreflightResult> {
  const k = keyOf(ctx.workspaceId, change);
  const hit = cache.get(k);
  if (!o.fresh && hit && Date.now() - hit.at < TTL_MS) return hit.result;
  const result = preflight({ db: ctx.db, workspaceId: ctx.workspaceId, now: ctx.now, runtime: ctx.runtime, connected: { whatsapp: ctx.services.whatsappPairing?.(ctx.workspaceId) === 'connected' } }, change, { capMs: Number(process.env.PREFLIGHT_CAP_MS) > 0 ? Number(process.env.PREFLIGHT_CAP_MS) : undefined });
  cache.set(k, { at: Date.now(), result });
  for (const [key, v] of cache) if (Date.now() - v.at > TTL_MS * 4) cache.delete(key);
  return result;
}

export const isOverridable = (code: string) => /^channel_not_connected_/.test(code) || code === 'nothing_would_send';

/** The blockers the owner has not overridden. */
export const openBlockers = (r: PreflightResult, overridden: string[] = []) => r.blockers.filter((b) => !(isOverridable(b.code) && overridden.includes(b.code)));

/** The `check` section of the decision card. */
export function checkSection(r: PreflightResult, now: Date, overridden: string[] = []) {
  const open = openBlockers(r, overridden);
  const sends = r.sends.slice(0, 6).map((s) => ({ when: whenWords(s.at, now, r.tz), person: s.person.slice(0, 120), channel: s.channel === 'voice' ? 'call' : s.channel, text: s.text.slice(0, 300) }));
  const verdict = open.length ? 'will_not_work' as const : r.verdict === 'will_not_work' ? 'ready_with_heads_up' as const : r.verdict;
  return {
    verdict,
    line: (open.length ? verdictLine({ ...r, verdict: 'will_not_work', blockers: open }) : verdict === 'ready' ? verdictLine(r) : verdictLine({ ...r, verdict })).slice(0, 500),
    blockers: open.map((b) => b.message.slice(0, 300)),
    headsUps: [...r.blockers.filter((b) => !open.includes(b)).map((b) => `Starting anyway: ${b.message}`), ...r.headsUps].slice(0, 5).map((h) => h.slice(0, 300)),
    sends, ...(r.sends.length > 6 ? { moreSends: r.sends.length - 6 } : {}),
    fixes: r.autoFixes.slice(0, 4).map((f) => ({ id: f.id.slice(0, 40), label: f.label.slice(0, 80), ...(f.href ? { href: f.href } : {}) })),
    ...(r.degraded ? { note: r.degraded.slice(0, 300) } : {}),
  };
}

/** The refusal Nimbus relays: what cannot work, in words, and what to change. */
export function refusalFor(r: PreflightResult, open: PreflightResult['blockers']) {
  const fixes = r.autoFixes.map((f) => f.label).filter(Boolean);
  return refused(`I did not do this, because it would not work: ${open.map((b) => b.message).join(' ')}${fixes.length ? ` What to change: ${fixes.join('; ')}.` : ''} Tell the owner this plainly and offer the fix; if they want to go ahead anyway, call this tool again with overrideBlockers set to the codes (${open.filter((b) => isOverridable(b.code)).map((b) => b.code).join(', ') || 'none can be overridden'}).`);
}

/** What the model gets back about preflight (compact, no message text beyond the first lines). */
export function checkForModel(r: PreflightResult, now: Date) {
  return {
    verdict: r.verdict, mode: r.mode, ...(r.degraded ? { degraded: r.degraded } : {}),
    enrolled: r.enrolled.length, notEnrolled: r.notEnrolled.map((n) => `${n.name}: ${n.reason}`),
    sends: r.sends.slice(0, 6).map((s) => `${whenWords(s.at, now, r.tz)} ${s.channel} to ${s.person}`), blockers: r.blockers.map((b) => b.message), headsUps: r.headsUps, fixes: r.autoFixes.map((f) => f.label),
  };
}
