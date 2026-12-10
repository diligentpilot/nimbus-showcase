// Finds actions that have no usage record (a crash, or a metering failure) and, on request, records them.
import type { Db } from '../db.js';
import { scoped } from '../tenancy/scope.js';
import { callUsage, enrichmentUsage, searchUsage, sendUsage } from './hooks.js';
import { meter, type MeterInput } from './service.js';

const PLACES_PAGE = 20;

export interface Missing { workspaceId: string; input: MeterInput }
export interface ReconcileResult { missing: Missing[]; recorded: number; applied: boolean }

async function candidates(db: Db, workspaceId: string, from: Date, to: Date): Promise<MeterInput[]> {
  const s = scoped(db, workspaceId);
  const p = [from.toISOString(), to.toISOString()];
  const out: MeterInput[] = [];
  const events = await s.query<any>(
    `SELECT id, lead_id, ts, kind, channel, payload FROM events
      WHERE workspace_id = $WS AND kind IN ('message_sent', 'call_ended') AND ts >= $1::timestamptz AND ts < $2::timestamptz
        AND coalesce(payload->>'dryRun', 'false') <> 'true' ORDER BY id`, p);
  for (const e of events) {
    const pl = e.payload ?? {};
    const at = new Date(e.ts);
    if (e.kind === 'message_sent') {
      if (e.channel !== 'email' && e.channel !== 'whatsapp') continue;
      out.push(sendUsage({ eventId: e.id, channel: e.channel, sku: pl.meterSku, leadId: e.lead_id, agentId: pl.agentId ?? null, at }));
    } else {
      const u = callUsage({ eventId: e.id, answered: pl.answered === true, durationSec: pl.durationSec, meta: pl, leadId: e.lead_id, at });
      if (u) out.push(u);
    }
  }
  const runs = await s.query<any>(
    `SELECT id, lead_id, started_at, sources_tried FROM enrichment_runs WHERE workspace_id = $WS AND status = 'completed' AND started_at >= $1::timestamptz AND started_at < $2::timestamptz`, p);
  for (const r of runs) {
    for (const a of Array.isArray(r.sources_tried) ? r.sources_tried : []) if (a?.ok) out.push(enrichmentUsage({ runId: r.id, method: a.method, leadId: r.lead_id, at: new Date(r.started_at) }));
  }
  const searches = await s.query<any>(
    `SELECT id, created_at, source_summary FROM prospect_searches WHERE workspace_id = $WS AND created_at >= $1::timestamptz AND created_at < $2::timestamptz`, p);
  for (const r of searches) {
    if (r.source_summary?.source !== 'google_places') continue;
    // The request count is not stored: estimated from the number of results (one request returns up to 20).
    out.push(searchUsage({ searchId: r.id, requests: Math.max(1, Math.ceil(Number(r.source_summary.totalFound ?? 0) / PLACES_PAGE)), at: new Date(r.created_at) }));
  }
  return out;
}

/** AI calls and search result checks cannot be rebuilt from stored data and are not covered. */
export async function reconcile(db: Db, o: { from: Date; to: Date; apply?: boolean; workspaceId?: string }): Promise<ReconcileResult> {
  const spaces = o.workspaceId ? [{ id: o.workspaceId }] : await db.query<{ id: string }>(`SELECT id FROM workspaces ORDER BY id`);
  const missing: Missing[] = [];
  let recorded = 0;
  for (const { id } of spaces) {
    for (const input of await candidates(db, id, o.from, o.to)) {
      const had = await scoped(db, id).query(`SELECT 1 FROM usage_events WHERE workspace_id = $WS AND sku = $1 AND source_type = $2 AND source_ref = $3`, [input.sku, input.sourceType, input.sourceRef]);
      if (had.length) continue;
      missing.push({ workspaceId: id, input });
      if (o.apply && (await meter(db, id, { ...input, meta: { ...(input.meta ?? {}), reconciled: true } }))) recorded += 1;
    }
  }
  return { missing, recorded, applied: !!o.apply };
}
