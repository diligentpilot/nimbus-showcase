// Credit metering (unit 10.1): record every billable action, block nothing. A metering failure never reaches the caller.
import { randomUUID } from 'node:crypto';
import { IncidentStore } from '../assistant/incidents.js';
import type { Db } from '../db.js';
import { scoped } from '../tenancy/scope.js';
import { skuChain, skuOf } from './skus.js';

export const MILLI = 1000;
export const INR_PER_CREDIT = 0.1;
export const STANDARD_CARD = 'standard';
/** Workspace settings written only by the operator CLI; the customer settings API does not accept these keys. */
export const RATE_CARD_KEY = 'CREDITS_RATE_CARD';
export const payerKey = (provider: string) => `CREDITS_PAYER_${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
export const PAYERS = ['platform', 'customer', 'internal'] as const;
export type Payer = (typeof PAYERS)[number];
export const GRANT_SOURCES = ['manual', 'trial', 'plan', 'topup'] as const;
export type GrantSource = (typeof GRANT_SOURCES)[number];
// Same id as CANARY_WS in src/ops/canary.ts (not imported: canary imports the engine, which imports this module).
const INTERNAL_WORKSPACES = new Set(['ws_canary']);
const DAY_TZ = 'Asia/Kolkata';

export interface MeterInput {
  sku: string;
  quantity: number;
  sourceType: string;
  sourceRef: string;
  provider?: string;
  payer?: Payer;
  /** Actual provider cost in US dollars, for `cost_plus` rates (AI). */
  actualUsd?: number;
  agentId?: string | null;
  leadId?: string | null;
  meta?: Record<string, unknown>;
  at?: Date;
}
export interface MeterResult { id: string; millicredits: number; payer: Payer; priced: boolean }

export interface Rate { id: string; mode: 'per_unit' | 'cost_plus'; millicreditsPerUnit: number; multiplier: number; fx: number }

const newId = (p: string) => `${p}_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
const dayOf = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: DAY_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

/** The rate in force at `at`: the most specific SKU first, the named card before the standard one. Reads only (usable for estimates). */
export async function findRate(db: Db, sku: string, at: Date, card = STANDARD_CARD): Promise<Rate | null> {
  for (const c of card === STANDARD_CARD ? [STANDARD_CARD] : [card, STANDARD_CARD]) {
    for (const code of skuChain(sku)) {
      const r = (await db.query<any>(
        `SELECT * FROM credit_rates WHERE rate_card = $1 AND sku = $2 AND effective_from <= $3::timestamptz ORDER BY effective_from DESC, id DESC LIMIT 1`,
        [c, code, at.toISOString()],
      ))[0];
      if (r) return { id: r.id, mode: r.mode, millicreditsPerUnit: Number(r.millicredits_per_unit ?? 0), multiplier: Number(r.multiplier ?? 0), fx: Number(r.fx_inr_per_usd ?? 0) };
    }
  }
  return null;
}

/** What a quantity costs under a rate. `charge` is millicredits; `costInr` is the estimated cost without any buffer. */
export function price(rate: Rate, quantity: number, actualUsd?: number): { charge: number; costInr: number } | null {
  if (rate.mode === 'per_unit') {
    const mc = quantity * rate.millicreditsPerUnit;
    return { charge: Math.round(mc), costInr: (mc / MILLI) * INR_PER_CREDIT };
  }
  if (actualUsd === undefined || !Number.isFinite(actualUsd)) return null;
  const costInr = actualUsd * rate.fx;
  return { charge: Math.round((costInr / INR_PER_CREDIT) * MILLI * rate.multiplier), costInr };
}

async function setting(db: Db, workspaceId: string, key: string): Promise<string | undefined> {
  return (await scoped(db, workspaceId).query<{ value: string }>(`SELECT value FROM settings WHERE workspace_id = $WS AND key = $1`, [key]))[0]?.value;
}

async function payerFor(db: Db, workspaceId: string, i: MeterInput): Promise<Payer> {
  if (INTERNAL_WORKSPACES.has(workspaceId)) return 'internal';
  if (i.payer) return i.payer;
  if (!i.provider) return 'platform';
  const v = await setting(db, workspaceId, payerKey(i.provider));
  return (PAYERS as readonly string[]).includes(v ?? '') ? (v as Payer) : 'platform';
}

async function write(db: Db, workspaceId: string, i: MeterInput): Promise<MeterResult | null> {
  if (!Number.isFinite(i.quantity) || i.quantity < 0) throw new Error(`bad quantity for ${i.sku}`);
  if (!i.sourceRef) throw new Error(`missing source ref for ${i.sku}`);
  const at = i.at ?? new Date();
  const payer = await payerFor(db, workspaceId, i);
  const rate = await findRate(db, i.sku, at, (await setting(db, workspaceId, RATE_CARD_KEY)) || STANDARD_CARD);
  const priced = rate ? price(rate, i.quantity, i.actualUsd) : null;
  const millicredits = priced && payer === 'platform' ? priced.charge : 0;
  const id = newId('use');
  // One statement, so the event, the charge and the daily total are written together or not at all (also on a connection pool).
  const rows = await scoped(db, workspaceId).query<{ id: string }>(
    `WITH ev AS (
       INSERT INTO usage_events (workspace_id, id, sku, quantity, unit, payer, provider, estimated_cost_inr, millicredits, rate_id, source_type, source_ref, agent_id, lead_id, meta, occurred_at)
       VALUES ($WS, $1, $2, $3::numeric, $4, $5, $6, $7::numeric, $8::bigint, $9, $10, $11, $12, $13, $14::jsonb, $15::timestamptz)
       ON CONFLICT (workspace_id, sku, source_type, source_ref) DO NOTHING
       RETURNING *
     ), led AS (
       INSERT INTO credit_ledger (workspace_id, id, kind, millicredits, usage_event_id, reason, created_at)
       SELECT ev.workspace_id, $16, 'charge', -ev.millicredits, ev.id, ev.sku, ev.occurred_at FROM ev WHERE ev.millicredits > 0
     ), roll AS (
       INSERT INTO credit_usage_daily AS d (workspace_id, day, sku, payer, quantity, estimated_cost_inr, millicredits, events)
       SELECT ev.workspace_id, $17::date, ev.sku, ev.payer, ev.quantity, ev.estimated_cost_inr, ev.millicredits, 1 FROM ev
       ON CONFLICT (workspace_id, day, sku, payer) DO UPDATE SET quantity = d.quantity + EXCLUDED.quantity,
         estimated_cost_inr = d.estimated_cost_inr + EXCLUDED.estimated_cost_inr, millicredits = d.millicredits + EXCLUDED.millicredits, events = d.events + 1
     )
     SELECT id FROM ev`,
    [id, i.sku, i.quantity, skuOf(i.sku)?.unit ?? 'unit', payer, i.provider ?? null, priced?.costInr ?? 0, millicredits, priced ? rate!.id : null,
      i.sourceType, i.sourceRef, i.agentId ?? null, i.leadId ?? null, JSON.stringify(i.meta ?? {}), at.toISOString(), newId('led'), dayOf(at)],
  );
  return rows.length ? { id, millicredits, payer, priced: !!priced } : null;
}

/** Records one billable action. Idempotent on (sku, source type, source ref): a repeat returns null and changes nothing. Never throws. */
export async function meter(db: Db, workspaceId: string, input: MeterInput): Promise<MeterResult | null> {
  try {
    return await write(db, workspaceId, input);
  } catch (e) {
    const note = `${input.sku} ${input.sourceType}:${input.sourceRef}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500);
    console.error('[credits] metering failed:', note);
    try {
      await new IncidentStore(db, workspaceId).record({
        kind: 'metering_failed', conversationId: 'credits', blocker: input.sku,
        context: { steps: [], tools: [], turn: { reason: 'metering_failed', steps: 0, textChars: 0, model: '' }, messages: [], note },
      });
    } catch { /* the log line above is the last resort */ }
    return null;
  }
}

const pending = new Set<Promise<unknown>>();
/** Meter in the background, so a send or a reply is never delayed. Anything lost in a crash is found by `reconcile`. */
export function meterSoon(db: Db, workspaceId: string, input: MeterInput): void {
  const at = input.at ?? new Date();
  const p: Promise<unknown> = meter(db, workspaceId, { ...input, at }).finally(() => pending.delete(p));
  pending.add(p);
}
/** Waits for background metering (shutdown and tests). */
export async function drainMetering(): Promise<void> {
  while (pending.size) await Promise.allSettled([...pending]);
}

// ------------------------------------------------------------------------------------------------------------ grants and totals
export interface GrantInput { source: GrantSource; credits: number; reason: string; actor?: string; expiresAt?: Date | null; externalRef?: string | null; at?: Date }

/** Gives credits. With an `externalRef` (a payment id) a repeat changes nothing and returns null. */
export async function grant(db: Db, workspaceId: string, g: GrantInput): Promise<{ id: string; millicredits: number } | null> {
  const millicredits = Math.round(g.credits * MILLI);
  if (!Number.isFinite(millicredits) || millicredits <= 0) throw new Error('credits must be a positive number');
  if (!g.reason.trim()) throw new Error('a reason is required');
  if (!(GRANT_SOURCES as readonly string[]).includes(g.source)) throw new Error(`source must be one of ${GRANT_SOURCES.join(', ')}`);
  const id = newId('grant');
  const rows = await scoped(db, workspaceId).query(
    `WITH g AS (
       INSERT INTO credit_grants (workspace_id, id, source, millicredits, expires_at, external_ref, created_at)
       VALUES ($WS, $1, $2, $3::bigint, $4::timestamptz, $5, $6::timestamptz)
       ON CONFLICT (workspace_id, external_ref) WHERE external_ref IS NOT NULL DO NOTHING
       RETURNING *
     ), led AS (
       INSERT INTO credit_ledger (workspace_id, id, kind, millicredits, grant_id, reason, actor, created_at)
       SELECT g.workspace_id, $7, 'grant', g.millicredits, g.id, $8, $9, g.created_at FROM g
     )
     SELECT id FROM g`,
    [id, g.source, millicredits, g.expiresAt?.toISOString() ?? null, g.externalRef ?? null, (g.at ?? new Date()).toISOString(), newId('led'), g.reason.trim(), g.actor ?? 'operator'],
  );
  return rows.length ? { id, millicredits } : null;
}

/** A correction: a new ledger row (positive gives back, negative takes away). Nothing is ever edited. */
export async function adjust(db: Db, workspaceId: string, a: { credits: number; reason: string; kind?: 'adjust' | 'refund'; actor?: string; at?: Date }): Promise<{ id: string; millicredits: number }> {
  const millicredits = Math.round(a.credits * MILLI);
  if (!Number.isFinite(millicredits) || millicredits === 0) throw new Error('credits must be a non-zero number');
  if (!a.reason.trim()) throw new Error('a reason is required');
  const id = newId('led');
  await scoped(db, workspaceId).query(
    `INSERT INTO credit_ledger (workspace_id, id, kind, millicredits, reason, actor, created_at) VALUES ($WS, $1, $2, $3::bigint, $4, $5, $6::timestamptz)`,
    [id, a.kind ?? 'adjust', millicredits, a.reason.trim(), a.actor ?? 'operator', (a.at ?? new Date()).toISOString()],
  );
  return { id, millicredits };
}

export interface Summary {
  workspaceId: string;
  bySku: { sku: string; payer: Payer; events: number; quantity: number; costInr: number; credits: number }[];
  byAgent: { agentId: string | null; credits: number; costInr: number }[];
  /** All time. Grant expiry is recorded but NOT yet applied to the balance. The balance may be negative. */
  granted: number; adjusted: number; used: number; balance: number;
  unpriced: { sku: string; events: number }[];
}

/** Totals for one workspace; `from` and `to` are days (YYYY-MM-DD, India time), both included. */
export async function summary(db: Db, workspaceId: string, range: { from: string; to: string }): Promise<Summary> {
  const s = scoped(db, workspaceId);
  const p = [range.from, range.to];
  const inRange = (col: string) => `${col} >= ($1::date::timestamp AT TIME ZONE '${DAY_TZ}') AND ${col} < (($2::date + 1)::timestamp AT TIME ZONE '${DAY_TZ}')`;
  const bySku = (await s.query<any>(
    `SELECT sku, payer, sum(events)::int AS events, sum(quantity)::float AS quantity, sum(estimated_cost_inr)::float AS cost, sum(millicredits)::float AS mc
       FROM credit_usage_daily WHERE workspace_id = $WS AND day BETWEEN $1::date AND $2::date GROUP BY sku, payer ORDER BY sku, payer`, p,
  )).map((r) => ({ sku: r.sku, payer: r.payer as Payer, events: Number(r.events), quantity: Number(r.quantity), costInr: Number(r.cost), credits: Number(r.mc) / MILLI }));
  const byAgent = (await s.query<any>(
    `SELECT agent_id, sum(millicredits)::float AS mc, sum(estimated_cost_inr)::float AS cost FROM usage_events WHERE workspace_id = $WS AND ${inRange('occurred_at')} GROUP BY agent_id ORDER BY mc DESC`, p,
  )).map((r) => ({ agentId: r.agent_id ?? null, credits: Number(r.mc) / MILLI, costInr: Number(r.cost) }));
  const unpriced = (await s.query<any>(
    `SELECT sku, count(*)::int AS n FROM usage_events WHERE workspace_id = $WS AND rate_id IS NULL AND ${inRange('occurred_at')} GROUP BY sku ORDER BY sku`, p,
  )).map((r) => ({ sku: r.sku, events: Number(r.n) }));
  const t = (await s.query<any>(
    `SELECT coalesce(sum(millicredits) FILTER (WHERE kind = 'grant'), 0)::float AS granted,
            coalesce(sum(millicredits) FILTER (WHERE kind IN ('adjust', 'refund')), 0)::float AS adjusted,
            coalesce(-sum(millicredits) FILTER (WHERE kind = 'charge'), 0)::float AS used,
            coalesce(sum(millicredits), 0)::float AS balance
       FROM credit_ledger WHERE workspace_id = $WS`,
  ))[0];
  return { workspaceId, bySku, byAgent, unpriced, granted: Number(t.granted) / MILLI, adjusted: Number(t.adjusted) / MILLI, used: Number(t.used) / MILLI, balance: Number(t.balance) / MILLI };
}
