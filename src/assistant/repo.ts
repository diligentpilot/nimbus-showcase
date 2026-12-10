import type { Db } from '../db.js';
import type { Engine } from '../engine.js';
import { rowToEvent, rowToLead } from '../engine.js';
import type { Action, Handoff, Lead, LeadEvent } from '../types.js';
import { rowToHandoff } from '../engine.js';
import { AGENT_DEFAULTS_VERSION } from '../agents/model.js';

// The ONLY module in src/assistant that touches tenant tables. Every query is filtered by workspace.
//
// Every tenant table carries `workspace_id` (migration 002/004). Child tables (events, approvals, handoffs, wakeups,
// deferred_sends, bookings) are reached through a join on leads filtered by the lead's workspace_id, and composite foreign
// keys (workspace_id, lead_id) guarantee a child row can never point at another workspace's lead. Every write sets workspace_id.
export const LEAD_SCOPE_COLUMN = 'workspace_id';
export const MAX_MEMORY_ITEMS = 500;

const likeEsc = (s: string) => s.replace(/[\\%_]/g, (c) => '\\' + c);
export const LEAD_STATUSES = ['NEW', 'ACTIVE', 'BOOKED', 'DNC', 'COMPLETED'] as const;

export interface LeadListItem extends Lead { lastEventAt: string | null }
export interface ApprovalRow {
  id: number; leadId: string; leadName: string; leadCompany: string | null; action: Action; draft: { subject?: string; body: string } | null;
  status: 'pending' | 'approved' | 'rejected'; createdAt: string;
}

export class GtmRepo {
  constructor(readonly db: Db, readonly workspaceId: string) {
    if (!workspaceId) throw new Error('GtmRepo requires a workspaceId');
  }

  private ws = () => this.workspaceId;
  private S = LEAD_SCOPE_COLUMN;

  // ---------- leads ----------
  async getLead(id: string): Promise<Lead | null> {
    if (typeof id !== 'string' || !id || id.length > 80) return null;
    const r = await this.db.query(`SELECT * FROM leads WHERE id=$1 AND ${this.S}=$2`, [id, this.ws()]);
    return r[0] ? rowToLead(r[0]) : null;
  }

  async listLeads(o: { q?: string; status?: string; limit?: number; offset?: number; ids?: string[] } = {}): Promise<{ total: number; leads: LeadListItem[] }> {
    const params: unknown[] = [this.ws()];
    const where: string[] = [`l.${this.S} = $1`];
    if (o.status) { params.push(o.status); where.push(`l.status = $${params.length}`); }
    if (o.ids?.length) { params.push(o.ids); where.push(`l.id = ANY($${params.length}::text[])`); }
    const search = (o.q ?? '').trim().slice(0, 100);
    if (search) {
      params.push(`%${likeEsc(search.toLowerCase())}%`);
      const i = params.length;
      let cond = `lower(l.name) LIKE $${i} OR lower(coalesce(l.company,'')) LIKE $${i} OR lower(coalesce(l.email,'')) LIKE $${i}`;
      const digits = search.replace(/\D/g, '');
      if (digits.length >= 3) { params.push(`%${digits}%`); cond += ` OR replace(coalesce(l.phone,''),'+','') LIKE $${params.length}`; }
      where.push(`(${cond})`);
    }
    const w = `WHERE ${where.join(' AND ')}`;
    const total = Number((await this.db.query(`SELECT count(*)::int AS n FROM leads l ${w}`, params))[0].n);
    const limit = Math.min(Math.max(o.limit ?? 20, 1), 100);
    const rows = await this.db.query(
      `SELECT l.*, (SELECT max(ts) FROM events e WHERE e.lead_id = l.id) AS last_event_at FROM leads l ${w}
       ORDER BY l.created_at DESC, l.id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, Math.max(o.offset ?? 0, 0)],
    );
    return { total, leads: rows.map((r) => ({ ...rowToLead(r), lastEventAt: r.last_event_at ? new Date(r.last_event_at).toISOString() : null })) };
  }

  async leadEvents(leadId: string, limit = 40): Promise<LeadEvent[]> {
    const rows = await this.db.query(
      `SELECT * FROM (SELECT e.* FROM events e JOIN leads l ON l.id = e.lead_id WHERE l.${this.S}=$1 AND e.lead_id=$2 ORDER BY e.ts DESC, e.id DESC LIMIT $3) t ORDER BY ts ASC, id ASC`,
      [this.ws(), leadId, Math.min(limit, 200)],
    );
    return rows.map(rowToEvent);
  }

  async policyBlocks(leadId: string, limit = 5): Promise<LeadEvent[]> {
    const rows = await this.db.query(
      `SELECT e.* FROM events e JOIN leads l ON l.id = e.lead_id WHERE l.${this.S}=$1 AND e.lead_id=$2 AND e.kind='policy_block' ORDER BY e.ts DESC, e.id DESC LIMIT $3`,
      [this.ws(), leadId, limit],
    );
    return rows.map(rowToEvent);
  }

  /** Leads that replied positively (interested) and are still open: the "showed interest" audience. */
  async interestedLeads(limit = 50): Promise<LeadListItem[]> {
    const rows = await this.db.query(
      `SELECT l.*, (SELECT max(ts) FROM events e WHERE e.lead_id = l.id) AS last_event_at FROM leads l
       WHERE l.${this.S}=$1 AND l.status NOT IN ('DNC','COMPLETED')
         AND EXISTS (SELECT 1 FROM events e WHERE e.lead_id=l.id AND e.kind IN ('message_received','call_ended') AND e.payload->>'intent' = 'interested')
       ORDER BY l.created_at DESC LIMIT $2`,
      [this.ws(), Math.min(limit, 100)],
    );
    return rows.map((r) => ({ ...rowToLead(r), lastEventAt: r.last_event_at ? new Date(r.last_event_at).toISOString() : null }));
  }

  async hasPendingWake(leadId: string): Promise<boolean> {
    const r = await this.db.query(`SELECT 1 FROM wakeups w JOIN leads l ON l.id=w.lead_id WHERE l.${this.S}=$1 AND w.lead_id=$2 AND w.status='pending' LIMIT 1`, [this.ws(), leadId]);
    return r.length > 0;
  }

  async deferredFor(leadId: string): Promise<{ channel: string; runAt: string; reason: string | null }[]> {
    const r = await this.db.query(
      `SELECT d.channel, d.run_at, d.reason FROM deferred_sends d JOIN leads l ON l.id=d.lead_id WHERE l.${this.S}=$1 AND d.lead_id=$2 AND d.status IN ('pending','running')`,
      [this.ws(), leadId],
    );
    return r.map((x) => ({ channel: x.channel, runAt: new Date(x.run_at).toISOString(), reason: x.reason }));
  }

  // ---------- pipeline ----------
  async pipeline(range?: { from?: Date; to?: Date }): Promise<{
    byStatus: Record<string, number>; total: number;
    funnel: { leads: number; contacted: number; replied: number; interested: number; booked: number; dnc: number };
    pendingApprovals: number; openHandoffs: number; policyBlocks: number;
  }> {
    const rows = await this.db.query(`SELECT status, count(*)::int AS n FROM leads WHERE ${this.S}=$1 GROUP BY status`, [this.ws()]);
    const byStatus: Record<string, number> = Object.fromEntries(LEAD_STATUSES.map((s) => [s, 0]));
    for (const r of rows) byStatus[r.status] = Number(r.n);
    const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
    const tsConds: string[] = [];
    const p: unknown[] = [this.ws()];
    if (range?.from) { p.push(range.from.toISOString()); tsConds.push(`e.ts >= $${p.length}::timestamptz`); }
    if (range?.to) { p.push(range.to.toISOString()); tsConds.push(`e.ts < $${p.length}::timestamptz`); }
    const tc = tsConds.length ? ' AND ' + tsConds.join(' AND ') : '';
    const cnt = async (cond: string) =>
      Number((await this.db.query(`SELECT count(DISTINCT e.lead_id)::int AS n FROM events e JOIN leads l ON l.id=e.lead_id WHERE l.${this.S}=$1 AND (${cond})${tc}`, p))[0].n);
    const contacted = await cnt(`e.kind IN ('message_sent','call_placed')`);
    const replied = await cnt(`e.kind = 'message_received' OR (e.kind='call_ended' AND e.payload->>'answered'='true')`);
    const interested = await cnt(`e.kind = 'booked' OR (e.kind IN ('message_received','call_ended') AND e.payload->>'intent'='interested')`);
    const booked = byStatus.BOOKED ?? 0;
    const one = async (sql: string) => Number((await this.db.query(sql, [this.ws()]))[0].n);
    return {
      byStatus, total, funnel: { leads: total, contacted, replied, interested, booked, dnc: byStatus.DNC ?? 0 },
      pendingApprovals: await one(`SELECT count(*)::int AS n FROM approvals a JOIN leads l ON l.id=a.lead_id WHERE l.${this.S}=$1 AND a.status='pending'`),
      openHandoffs: await one(`SELECT count(*)::int AS n FROM handoffs h JOIN leads l ON l.id=h.lead_id WHERE l.${this.S}=$1 AND h.status='open'`),
      policyBlocks: await one(`SELECT count(*)::int AS n FROM events e JOIN leads l ON l.id=e.lead_id WHERE l.${this.S}=$1 AND e.kind='policy_block'`),
    };
  }

  /** Counts only, for the workspace snapshot (a handful of cheap queries; no names, no message text). */
  async snapshotCounts(now: Date = new Date()): Promise<{
    byStatus: Record<string, number>; total: number; pendingDrafts: number; openHandoffs: number; lastActivityAt: string | null; heldMessages: number; testContacts: number;
    agents: { status: string; autonomy: string; n: number }[];
  }> {
    const byStatus: Record<string, number> = Object.fromEntries(LEAD_STATUSES.map((s) => [s, 0]));
    for (const r of await this.db.query(`SELECT status, count(*)::int AS n FROM leads WHERE ${this.S}=$1 GROUP BY status`, [this.ws()])) byStatus[r.status] = Number(r.n);
    const one = async (sql: string) => (await this.db.query(sql, [this.ws()]))[0];
    const last = (await one(`SELECT max(e.ts) AS t FROM events e JOIN leads l ON l.id=e.lead_id WHERE l.${this.S}=$1`)).t;
    return {
      byStatus, total: Object.values(byStatus).reduce((a, b) => a + b, 0),
      pendingDrafts: Number((await one(`SELECT count(*)::int AS n FROM approvals a JOIN leads l ON l.id=a.lead_id WHERE l.${this.S}=$1 AND a.status='pending'`)).n),
      openHandoffs: Number((await one(`SELECT count(*)::int AS n FROM handoffs h JOIN leads l ON l.id=h.lead_id WHERE l.${this.S}=$1 AND h.status='open'`)).n),
      lastActivityAt: last ? new Date(last).toISOString() : null,
      // people whose next agent message a sending rule is holding until later (the latest block since their last step, next run still ahead)
      heldMessages: Number((await this.db.query(
        `SELECT count(*)::int AS n FROM agent_enrollments n WHERE n.workspace_id=$1 AND n.state='active' AND n.pending_approval_id IS NULL AND n.next_run_at > $2::timestamptz
           AND EXISTS (SELECT 1 FROM events e WHERE e.workspace_id=$1 AND e.lead_id=n.lead_id AND e.kind='policy_block' AND e.payload->>'agentId'=n.agent_id AND e.ts >= coalesce(n.last_step_at, n.enrolled_at))`, [this.ws(), now.toISOString()]))[0].n),
      testContacts: Number((await this.db.query(`SELECT count(*)::int AS n FROM leads WHERE ${this.S}=$1 AND attrs->>'test_contact'='true'`, [this.ws()]))[0].n),
      agents: (await this.db.query(`SELECT status, autonomy, count(*)::int AS n FROM agents WHERE workspace_id=$1 GROUP BY status, autonomy ORDER BY status, autonomy`, [this.ws()])).map((r) => ({ status: String(r.status), autonomy: String(r.autonomy), n: Number(r.n) })),
    };
  }

  // ---------- handoffs / approvals ----------
  async openHandoffs(limit = 30): Promise<(Handoff & { leadName: string; leadCompany: string | null })[]> {
    const rows = await this.db.query(
      `SELECT h.*, l.name AS lead_name, l.company AS lead_company FROM handoffs h JOIN leads l ON l.id=h.lead_id
       WHERE l.${this.S}=$1 AND h.status='open' ORDER BY h.created_at, h.id LIMIT $2`,
      [this.ws(), Math.min(limit, 100)],
    );
    return rows.map((r) => ({ ...rowToHandoff(r), leadName: r.lead_name, leadCompany: r.lead_company }));
  }

  async openHandoffFor(leadId: string): Promise<Handoff | null> {
    const rows = await this.db.query(`SELECT h.* FROM handoffs h JOIN leads l ON l.id=h.lead_id WHERE l.${this.S}=$1 AND h.lead_id=$2 AND h.status='open'`, [this.ws(), leadId]);
    return rows[0] ? rowToHandoff(rows[0]) : null;
  }

  private mapApproval(r: any): ApprovalRow {
    return {
      id: Number(r.id), leadId: r.lead_id, leadName: r.lead_name, leadCompany: r.lead_company ?? null,
      action: r.action as Action, draft: (r.draft as ApprovalRow['draft']) ?? null, status: r.status, createdAt: new Date(r.created_at).toISOString(),
    };
  }

  async listApprovals(status: 'pending' | 'approved' | 'rejected' = 'pending', limit = 50): Promise<ApprovalRow[]> {
    const rows = await this.db.query(
      `SELECT a.*, l.name AS lead_name, l.company AS lead_company FROM approvals a JOIN leads l ON l.id=a.lead_id
       WHERE l.${this.S}=$1 AND a.status=$2 ORDER BY a.id LIMIT $3`,
      [this.ws(), status, Math.min(limit, 200)],
    );
    return rows.map((r) => this.mapApproval(r));
  }

  async getApproval(id: number): Promise<ApprovalRow | null> {
    if (!Number.isInteger(id)) return null;
    const rows = await this.db.query(
      `SELECT a.*, l.name AS lead_name, l.company AS lead_company FROM approvals a JOIN leads l ON l.id=a.lead_id WHERE l.${this.S}=$1 AND a.id=$2`,
      [this.ws(), id],
    );
    return rows[0] ? this.mapApproval(rows[0]) : null;
  }

  /** Same row shape the engine writes in Engine.deliver (approvals.action / approvals.draft). */
  async insertApproval(lead: Lead, action: Action, draft: { subject?: string; body: string } | null): Promise<number> {
    if (!(await this.getLead(lead.id))) throw new Error('lead not in this workspace');
    const r = await this.db.query(`INSERT INTO approvals (workspace_id, lead_id, action, draft) VALUES ($1,$2,$3::jsonb,$4::jsonb) RETURNING id`, [this.ws(), lead.id, JSON.stringify(action), JSON.stringify(draft)]);
    return Number(r[0].id);
  }

  async hasPendingApprovalFor(leadId: string, channel: string): Promise<boolean> {
    const r = await this.db.query(
      `SELECT 1 FROM approvals a JOIN leads l ON l.id=a.lead_id WHERE l.${this.S}=$1 AND a.lead_id=$2 AND a.status='pending' AND a.action->>'channel'=$3 LIMIT 1`,
      [this.ws(), leadId, channel],
    );
    return r.length > 0;
  }

  // ---------- import ----------
  /** Which of these identifiers already exist in THIS workspace (never reveals other workspaces). */
  async existingIdentifiers(emails: string[], phones: string[]): Promise<{ emails: Set<string>; phones: Set<string> }> {
    const out = { emails: new Set<string>(), phones: new Set<string>() };
    if (emails.length) for (const r of await this.db.query(`SELECT lower(email) AS e FROM leads WHERE ${this.S}=$1 AND lower(email) = ANY($2::text[])`, [this.ws(), emails])) out.emails.add(r.e);
    if (phones.length) for (const r of await this.db.query(`SELECT phone FROM leads WHERE ${this.S}=$1 AND phone = ANY($2::text[])`, [this.ws(), phones])) out.phones.add(r.phone);
    return out;
  }

  async suppressedIdentifiers(ids: string[]): Promise<Set<string>> {
    if (!ids.length) return new Set();
    // Suppression is per workspace (migration 004): another workspace's opt-outs are neither applied nor revealed here.
    const r = await this.db.query(`SELECT identifier FROM suppression WHERE workspace_id=$1 AND identifier = ANY($2::text[])`, [this.ws(), ids]);
    return new Set(r.map((x) => x.identifier));
  }

  /** Create a lead in this workspace with NO wake-up (nothing is contacted until start_outreach is approved). */
  async createLead(engine: Engine, input: { name: string; company?: string; email?: string; phone?: string; consent: 'cold' | 'existing_contact' | 'owner_provided'; attrs: Record<string, unknown> }): Promise<Lead> {
    if (engine.workspaceId !== this.ws()) throw new Error('engine belongs to another workspace');
    const lead = await engine.createLead({ ...input, wakeAt: null }); // the engine writes workspace_id itself
    return (await this.getLead(lead.id))!;
  }

  /** The person's open agent plan (draft), if any: its id and the parts the snapshot needs. */
  async openDraft(userId: string, now: Date): Promise<{ id: string; channels: string[]; leadIds: string[] } | null> {
    const r = (await this.db.query(`SELECT id, spec FROM assistant_agent_drafts WHERE workspace_id=$1 AND user_id=$2 AND status='open' AND expires_at > $3::timestamptz AND created_at > $4::timestamptz ORDER BY created_at DESC LIMIT 1`, [this.ws(), userId, now.toISOString(), new Date(now.getTime() - 24 * 3600_000).toISOString()]))[0];
    if (!r || (r.spec as { defaultsVersion?: number } | null)?.defaultsVersion !== AGENT_DEFAULTS_VERSION) return null; // an expired or outdated plan is not open
    const spec = (r.spec ?? {}) as { channels?: string[]; leadIds?: string[] };
    return { id: String(r.id), channels: Array.isArray(spec.channels) ? spec.channels.map(String) : [], leadIds: Array.isArray(spec.leadIds) ? spec.leadIds.map(String) : [] };
  }
  /** The owner confirmed this person already knows the business. Scoped to this workspace. */
  async setConsent(id: string, consent: 'cold' | 'existing_contact'): Promise<void> {
    await this.db.query(`UPDATE leads SET consent=$3 WHERE id=$1 AND ${this.S}=$2`, [id, this.ws(), consent]);
  }
  async setStatusIfCompletedWithoutTouches(id: string): Promise<void> {
    await this.db.query(`UPDATE leads SET status='NEW' WHERE id=$1 AND ${this.S}=$2 AND status='COMPLETED' AND NOT EXISTS (SELECT 1 FROM events e WHERE e.lead_id=leads.id AND e.kind IN ('message_sent','call_placed'))`, [id, this.ws()]);
  }

  async leadsReadyToStart(ids: string[] | undefined, limit: number): Promise<Lead[]> {
    const params: unknown[] = [this.ws(), limit];
    let idCond = '';
    if (ids?.length) { params.push(ids); idCond = `AND l.id = ANY($3::text[])`; }
    const rows = await this.db.query(
      `SELECT l.* FROM leads l WHERE l.${this.S}=$1 AND l.status='NEW' ${idCond}
         AND NOT EXISTS (SELECT 1 FROM wakeups w WHERE w.lead_id=l.id AND w.status='pending')
       ORDER BY l.created_at, l.id LIMIT $2`,
      params,
    );
    return rows.map(rowToLead);
  }

  // ---------- memory ----------
  async listMemory(o: { kind?: string; limit?: number } = {}): Promise<{ id: string; kind: string; text: string; source: string; createdAt: string }[]> {
    const params: unknown[] = [this.ws()];
    let kind = '';
    if (o.kind) { params.push(o.kind); kind = `AND kind=$2`; }
    const rows = await this.db.query(
      `SELECT * FROM memory_items WHERE workspace_id=$1 AND forgotten_at IS NULL ${kind} ORDER BY created_at, id LIMIT ${Math.min(Math.max(o.limit ?? 100, 1), MAX_MEMORY_ITEMS)}`, params);
    return rows.map((r) => ({ id: r.id, kind: r.kind, text: r.text, source: r.source, createdAt: new Date(r.created_at).toISOString() }));
  }

  async countMemory(): Promise<number> {
    return Number((await this.db.query(`SELECT count(*)::int AS n FROM memory_items WHERE workspace_id=$1 AND forgotten_at IS NULL`, [this.ws()]))[0].n);
  }

  async addMemory(id: string, kind: string, text: string, source: string): Promise<void> {
    await this.db.query(`INSERT INTO memory_items (workspace_id, id, kind, text, source) VALUES ($1,$2,$3,$4,$5)`, [this.ws(), id, kind, text, source]);
  }

  async hasMemoryText(text: string): Promise<boolean> {
    return (await this.db.query(`SELECT 1 FROM memory_items WHERE workspace_id=$1 AND forgotten_at IS NULL AND lower(text)=lower($2) LIMIT 1`, [this.ws(), text])).length > 0;
  }

  /** Soft delete. Returns false when the id is not a live item of THIS workspace. */
  async forgetMemory(id: string): Promise<boolean> {
    if (typeof id !== 'string' || !id || id.length > 80) return false;
    return (await this.db.query(`UPDATE memory_items SET forgotten_at = now() WHERE workspace_id=$1 AND id=$2 AND forgotten_at IS NULL RETURNING id`, [this.ws(), id])).length > 0;
  }

  // ---------- workspace ----------
  async workspaceRow(): Promise<{ id: string; name: string; slug: string; status: string; paused: boolean } | null> {
    const r = await this.db.query(`SELECT id, name, slug, status, paused FROM workspaces WHERE id=$1`, [this.ws()]);
    return r[0] ? { id: r[0].id, name: r[0].name, slug: r[0].slug, status: r[0].status, paused: !!r[0].paused } : null;
  }

  async countAgents(): Promise<number> {
    return Number((await this.db.query(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`, [this.ws()]))[0].n);
  }
}
