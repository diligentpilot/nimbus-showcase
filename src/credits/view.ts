// What one workspace is shown about its own credits (unit 11.3). View only. Credits only: no rupee costs and no message text.
import type { Db } from '../db.js';
import { scoped } from '../tenancy/scope.js';
import { MILLI, summary } from './service.js';
import { skuOf } from './skus.js';

export interface CreditsView {
  days: number; from: string; to: string;
  balance: number; added: number; corrected: number; usedEver: number; usedInPeriod: number;
  items: { sku: string; label: string; unit: string; count: number; quantity: number; credits: number; paidBy: 'credits' | 'you' | 'not_charged' }[];
  agents: { name: string; credits: number }[];
  daily: { day: string; credits: number }[];
  history: { at: string; kind: 'added' | 'correction' | 'refund'; credits: number; note: string }[];
  /** Things recorded in the period that have no price yet (charged nothing). */
  notPriced: number;
}

const PAID_BY = { platform: 'credits', customer: 'you', internal: 'not_charged' } as const;
const HISTORY_KIND = { grant: 'added', adjust: 'correction', refund: 'refund' } as const;
const dayIn = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const exact = (n: number) => Math.round(n * MILLI) / MILLI;

export async function creditsView(db: Db, workspaceId: string, o: { days: number; now: Date }): Promise<CreditsView> {
  const to = dayIn(o.now);
  const from = dayIn(new Date(o.now.getTime() - (o.days - 1) * 86_400_000));
  const t = await summary(db, workspaceId, { from, to });
  const s = scoped(db, workspaceId);
  const names = new Map((await s.query<{ id: string; name: string }>(`SELECT id, name FROM agents WHERE workspace_id=$WS`)).map((a) => [a.id, a.name]));
  const byName = new Map<string, number>();
  for (const a of t.byAgent) {
    const name = a.agentId === null ? 'Not from an agent' : names.get(a.agentId) ?? 'A deleted agent';
    byName.set(name, exact((byName.get(name) ?? 0) + a.credits));
  }
  const daily = (await s.query<{ day: string; mc: number }>(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, sum(millicredits)::float AS mc FROM credit_usage_daily
      WHERE workspace_id=$WS AND day BETWEEN $1::date AND $2::date GROUP BY day ORDER BY day`, [from, to])).map((r) => ({ day: r.day, credits: Number(r.mc) / MILLI }));
  const history = (await s.query<{ kind: keyof typeof HISTORY_KIND; mc: number; reason: string; created_at: string }>(
    `SELECT kind, millicredits::float AS mc, reason, created_at FROM credit_ledger
      WHERE workspace_id=$WS AND kind IN ('grant','adjust','refund') ORDER BY created_at DESC, id LIMIT 50`))
    .map((r) => ({ at: new Date(r.created_at).toISOString(), kind: HISTORY_KIND[r.kind], credits: Number(r.mc) / MILLI, note: r.reason.slice(0, 200) }));
  const items = t.bySku
    .map((i) => ({ sku: i.sku, label: skuOf(i.sku)?.label ?? 'Other activity', unit: skuOf(i.sku)?.unit ?? 'item', count: i.events, quantity: i.quantity, credits: i.credits, paidBy: PAID_BY[i.payer] }))
    .sort((a, b) => b.credits - a.credits);
  return {
    days: o.days, from, to, balance: t.balance, added: t.granted, corrected: t.adjusted, usedEver: t.used,
    usedInPeriod: exact(items.reduce((n, i) => n + i.credits, 0)),
    items, daily, history,
    agents: [...byName].map(([name, credits]) => ({ name, credits })).sort((a, b) => b.credits - a.credits),
    notPriced: t.unpriced.reduce((n, u) => n + u.events, 0),
  };
}
