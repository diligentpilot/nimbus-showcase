import type { Db } from '../db.js';
import { ws } from '../tenancy/scope.js';
import { checkWhatsappHealth, inWindow, whatsappDailyCap, type PolicyConfig } from '../policy.js';
import type { Lead } from '../types.js';

export interface WhatsappHealth {
  warmupStart: string | null; // null = WHATSAPP_WARMUP_START not set (treated as a brand new number)
  warmupDay: number; // 1-based
  dailyCap: number;
  sentLast24h: number;
  sentLast7d: number;
  repliesLast7d: number;
  errorsLastHour: number;
  minGapSeconds: number;
  maxPerLead: number;
  insideContactWindow: boolean;
  gate: { ok: true } | { ok: false; reason: string; retryAt?: string };
}

// Read-only account-health snapshot. The "gate" reuses the policy's own WhatsApp check (with a lead id that has
// no history), so it reports exactly what the engine would decide for the account right now.
export async function whatsappHealth(db: Db, cfg: PolicyConfig, now: Date): Promise<WhatsappHealth> {
  db = ws(db);
  const iso = (ms: number) => new Date(now.getTime() - ms).toISOString();
  const n = async (sql: string, p: unknown[]) => Number((await db.query(sql, p))[0].n);
  const age = cfg.whatsappWarmupStart
    ? Math.max(0, Math.floor((now.getTime() - new Date(cfg.whatsappWarmupStart).getTime()) / 86400000))
    : 0;
  const gate = await checkWhatsappHealth(db, { id: '__account__' } as Lead, now, cfg);
  return {
    warmupStart: cfg.whatsappWarmupStart ?? null,
    warmupDay: (Number.isFinite(age) ? age : 0) + 1,
    dailyCap: whatsappDailyCap(cfg, now),
    sentLast24h: await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_sent' AND channel='whatsapp' AND ts >= $1::timestamptz`, [iso(86400000)]),
    sentLast7d: await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_sent' AND channel='whatsapp' AND ts >= $1::timestamptz`, [iso(7 * 86400000)]),
    repliesLast7d: await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_received' AND channel='whatsapp' AND ts >= $1::timestamptz`, [iso(7 * 86400000)]),
    errorsLastHour: await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='error' AND channel='whatsapp' AND ts >= $1::timestamptz`, [iso(3600 * 1000)]),
    minGapSeconds: cfg.whatsappMinGapSeconds,
    maxPerLead: cfg.whatsappMaxPerLead,
    insideContactWindow: inWindow(now, cfg),
    gate: gate.ok ? { ok: true } : { ok: false, reason: gate.reason, ...(gate.retryAt ? { retryAt: gate.retryAt } : {}) },
  };
}
