// How each kind of action turns into a usage record. Used both live and by `reconcile`, so the two always agree on the source ref.
import type { MeterInput } from './service.js';

export function sendUsage(i: { eventId: number | string; channel: 'email' | 'whatsapp'; sku?: string | undefined; leadId?: string | null; agentId?: string | null; at?: Date }): MeterInput {
  return {
    sku: i.channel === 'email' ? 'email.send' : i.sku ?? 'whatsapp.cloud', quantity: 1, sourceType: 'event', sourceRef: String(i.eventId),
    provider: i.channel, leadId: i.leadId ?? null, agentId: i.agentId ?? null, ...(i.at ? { at: i.at } : {}),
  };
}

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : undefined);

/** A finished call. Null when nothing is charged (unanswered or no connected time). */
export function callUsage(i: { eventId: number | string; answered: boolean; durationSec?: number | undefined; meta?: Record<string, unknown> | undefined; leadId?: string | null; at?: Date }): MeterInput | null {
  const seconds = Number(i.durationSec ?? 0);
  if (!i.answered || !Number.isFinite(seconds) || seconds <= 0) return null;
  const m = i.meta ?? {};
  const ref = text(m.attemptRef) ?? text(m.sarvamAttemptId) ?? text(m.executionId) ?? text(m.callId) ?? `event:${i.eventId}`;
  return { sku: 'voice.call', quantity: seconds, sourceType: 'call', sourceRef: ref, provider: 'voice', leadId: i.leadId ?? null, agentId: text(m.agentId) ?? null, ...(i.at ? { at: i.at } : {}) };
}

const ENRICH_SKU: Record<string, string> = { website: 'enrich.website', grounded_search: 'enrich.grounded' };

export function enrichmentUsage(i: { runId: string; method: string; leadId: string; at?: Date; meta?: Record<string, unknown> }): MeterInput {
  return {
    sku: ENRICH_SKU[i.method] ?? `enrich.${i.method}`, quantity: 1, sourceType: 'enrichment', sourceRef: `${i.runId}:${i.method}`,
    provider: 'enrichment', leadId: i.leadId, ...(i.meta ? { meta: i.meta } : {}), ...(i.at ? { at: i.at } : {}),
  };
}

export function searchUsage(i: { searchId: string; requests: number; ownKey?: boolean; at?: Date }): MeterInput {
  return { sku: 'search.places', quantity: i.requests, sourceType: 'search', sourceRef: i.searchId, provider: 'places', ...(i.ownKey ? { payer: 'customer' as const } : {}), ...(i.at ? { at: i.at } : {}) };
}
