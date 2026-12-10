import { randomBytes } from 'node:crypto';
import { rowToEvent } from '../engine.js';
import { scoped, type ScopedDb } from '../tenancy/scope.js';
import type { WorkspaceRuntimeManager } from '../runtime/workspaces.js';
import { plainReason } from '../ops/conversations.js';
import type { LeadEvent } from '../types.js';
import {
  DEFAULT_BUDGET_INR, DEFAULT_SCHEDULE, DEFAULT_STOP_RULES, MAX_STEPS, TEMPLATES, TEMPLATE_IDS, WEB_CHANNELS, WEB_OF_CHANNEL, normalizeSchedule, normalizeSteps, templateOf,
  type AgentTemplateId, type Autonomy, type Schedule, type StepInput, type StepRow, type StopRules, type WebChannel,
} from '../agents/model.js';
import { changeAutonomy } from '../agents/autonomy.js';
import { nextSendOf, whenWords } from '../agents/schedule.js';
import { deleteAgent, getAgent, getSteps, insertAgent, saveAgent, toolsFor, writeSteps, type AgentRow } from '../agents/store.js';
import { STATES, computeAgentSummaries, listAgentSummaries, refreshAgents, renderAgent, type ListState } from '../agents/summaries.js';
import { CONTACT_SELECT, activityOut, contactOut, type DataRequest, type DataResult, type WorkspaceDataDeps } from './data.js';
import type { Actor } from './service.js';
import { ALL_DAY } from '../agents/model.js';
import { ackGate } from '../sending.js';
import { DEFAULT_NEW_PEOPLE, REPLY_CHANNELS, getSetting, listSettings, writeReplyFields, type Audience, type ReplyChannel } from '../replies/store.js';

// Agent routes (unit 3.2), mounted by data.ts under /api/v1/workspaces/:id/agents and /agent-templates. Auth, membership, CSRF, the
// role gate (viewer read, member create/edit/start/pause, admin delete) and audit-friendly errors come from routes.ts / data.ts.

const MAX_AGENTS = 50;
const ok = (body: unknown, status = 200): DataResult => ({ status, body });
const fail = (status: number, error: string, extra: Record<string, unknown> = {}): DataResult => ({ status, body: { error, ...extra } });
const one = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '');
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function channelsOf(v: unknown): WebChannel[] | null {
  if (!Array.isArray(v) || v.length === 0 || v.length > 3) return null;
  const out: WebChannel[] = [];
  for (const c of v) { if (!(WEB_CHANNELS as readonly unknown[]).includes(c)) return null; if (!out.includes(c as WebChannel)) out.push(c as WebChannel); }
  return out;
}
function stopRulesOf(v: unknown, base: StopRules): StopRules | null {
  if (!isObj(v)) return null;
  const out = { ...base };
  for (const k of ['booked', 'optedOut', 'replied'] as const) { if (v[k] === undefined) continue; if (typeof v[k] !== 'boolean') return null; out[k] = v[k] as boolean; }
  return out;
}
/** Optional pacing setting: {maxPerPersonPerDay: 1..50} or null/absent for "the plan alone decides". Returns undefined when invalid. */
function pacingOf(v: unknown): { maxPerPersonPerDay?: number } | undefined {
  if (!isObj(v)) return undefined;
  const n = v.maxPerPersonPerDay;
  if (n === null || n === undefined) return {};
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 50 ? { maxPerPersonPerDay: n } : undefined;
}
function budgetOf(v: unknown): number | null {
  const n = isObj(v) ? v.limitInr : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1_000_000 ? Math.round(n * 100) / 100 : null;
}
function stepInputs(v: unknown): StepInput[] | null {
  if (!Array.isArray(v)) return null;
  const out: StepInput[] = [];
  for (const s of v) {
    if (typeof s === 'string') out.push({ text: s });
    else if (isObj(s) && typeof s.text === 'string') out.push({
      text: s.text,
      ...(typeof s.id === 'string' ? { id: s.id } : {}), ...(typeof s.kind === 'string' ? { kind: s.kind } : {}), ...(typeof s.timing === 'string' ? { timing: s.timing } : {}),
      ...(typeof s.delayMinutes === 'number' ? { delayMinutes: s.delayMinutes } : {}), ...(typeof s.subject === 'string' ? { subject: s.subject } : {}),
    });
    else return null;
  }
  return out;
}
const channelsFromSteps = (steps: StepRow[]): WebChannel[] => [...new Set(steps.flatMap((s) => (s.channel ? [WEB_OF_CHANNEL[s.channel]] : [])))];

interface ReplyFields { enabled: boolean; audience: Audience; newPeoplePerDay: number; instructions: string; bookingLink: string | null }
const NEW_REPLIES: ReplyFields = { enabled: false, audience: 'everyone', newPeoplePerDay: DEFAULT_NEW_PEOPLE, instructions: '', bookingLink: null };
/** The `replies` field of a create or patch: only what is named changes. Null when something is not acceptable. */
function repliesOf(v: unknown, base: ReplyFields): ReplyFields | null {
  if (!isObj(v)) return null;
  const out = { ...base };
  if (v.enabled !== undefined) { if (typeof v.enabled !== 'boolean') return null; out.enabled = v.enabled; }
  if (v.audience !== undefined) { if (v.audience !== 'everyone' && v.audience !== 'contacts' && v.audience !== 'campaigns') return null; out.audience = v.audience; }
  if (v.newPeoplePerDay !== undefined) { const n = v.newPeoplePerDay; if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 100000) return null; out.newPeoplePerDay = n; }
  if (v.instructions !== undefined) { if (typeof v.instructions !== 'string' || v.instructions.length > 4000) return null; out.instructions = v.instructions.trim(); }
  if (v.bookingLink !== undefined) {
    if (v.bookingLink === null || v.bookingLink === '') out.bookingLink = null;
    else if (typeof v.bookingLink === 'string' && v.bookingLink.length <= 500 && /^https?:\/\/\S+$/i.test(v.bookingLink)) out.bookingLink = v.bookingLink;
    else return null;
  }
  return out;
}
const onlyWritten = (c: WebChannel[]) => c.every((x) => (REPLY_CHANNELS as readonly string[]).includes(x));

export function createWorkspaceAgents(d: WorkspaceDataDeps) {
  // the runtime lookup costs a few queries (settings fingerprint, workspace row): once per request, not once per use
  const rts = new WeakMap<DataRequest, ReturnType<typeof d.runtime.get>>();
  const rtFor = (req: DataRequest) => { let p = rts.get(req); if (!p) { p = d.runtime.get(req.wid); rts.set(req, p); } return p; };
  const newId = () => `ag_${randomBytes(8).toString('hex')}`;
  const audit = (req: DataRequest, action: string, id: string, meta: Record<string, unknown> = {}) => d.audit(req.wid, req.actor as Actor, action, { type: 'agent', id }, meta);

  /** The agent as the web shows it, computed live (the single-agent GET). Nothing is stored. */
  async function live(db: ScopedDb, a: AgentRow, now: Date, req: DataRequest) {
    const s = (await computeAgentSummaries(db, [a], now, (await rtFor(req)).policy)).get(a.id)!;
    return { ...renderAgent(a, s, now), replies: await replyView(db, a) };
  }
  /** After an edit: recompute this agent's summary row INLINE (so the next list read is right) and answer from the same computation. */
  async function full(db: ScopedDb, a: AgentRow, now: Date, req: DataRequest) {
    const s = (await refreshAgents(db, [a], now, (await rtFor(req)).policy)).get(a.id)!;
    return { ...renderAgent(a, s, now), replies: await replyView(db, a) };
  }
  /** How this agent answers, and (for a responder) on which channels it is the one new people reach. */
  async function replyView(db: ScopedDb, a: AgentRow) {
    const all = await listSettings(db);
    const s = all.find((x) => x.agentId === a.id);
    const responder = a.template === 'responder';
    const stored = s ? (await db.query<{ enabled: boolean }>(`SELECT enabled FROM reply_settings WHERE workspace_id=$WS AND agent_id=$1`, [a.id]))[0]!.enabled : false;
    const front = (c: ReplyChannel) => all.find((x) => x.responder && x.enabled && x.audience === 'everyone' && x.channels.includes(c))?.agentId === a.id;
    return {
      enabled: responder ? a.status === 'running' : stored, audience: s?.audience ?? NEW_REPLIES.audience, newPeoplePerDay: s?.newPeoplePerDay ?? NEW_REPLIES.newPeoplePerDay,
      instructions: s?.instructions ?? '', bookingLink: s?.bookingLink ?? null, answersNewPeopleOn: responder ? a.channels.filter((c): c is ReplyChannel => c !== 'call' && front(c)) : [],
    };
  }

  async function templates(req: DataRequest): Promise<DataResult> {
    if (req.method !== 'GET' || req.rest.length) return fail(405, 'method_not_allowed');
    return ok({ templates: TEMPLATES.map((t) => ({ id: t.id, name: t.name, description: t.description, defaultSteps: t.defaultSteps })) });
  }

  async function create(req: DataRequest, db: ScopedDb, now: Date): Promise<DataResult> {
    const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
    const body = b.body;
    const name = one(body.name, 120);
    if (!name) return fail(400, 'name_required');
    if (typeof body.template !== 'string' || !(TEMPLATE_IDS as readonly string[]).includes(body.template)) return fail(400, 'unknown_template');
    const tpl = templateOf(body.template);
    if (body.autonomy !== undefined && body.autonomy !== 'asks_first' && body.autonomy !== 'acts_alone') return fail(400, 'invalid_autonomy');
    const responder = tpl.id === 'responder';
    const replies = body.replies === undefined ? NEW_REPLIES : repliesOf(body.replies, NEW_REPLIES);
    if (!replies) return fail(400, 'invalid_replies');
    if (responder && Array.isArray(body.steps) && body.steps.length) return fail(400, 'responder_has_no_steps');
    const rawSteps = body.steps === undefined || responder ? tpl.defaultSteps.map((text) => ({ text })) : stepInputs(body.steps);
    if (!rawSteps) return fail(400, 'invalid_steps');
    const st = responder ? { ok: true as const, steps: [] } : normalizeSteps(rawSteps);
    if (!st.ok) return fail(400, st.error);
    let channels: WebChannel[];
    if (body.channels !== undefined) { const c = channelsOf(body.channels); if (!c) return fail(400, 'invalid_channels'); channels = c; }
    else channels = body.steps === undefined || !channelsFromSteps(st.steps).length ? tpl.channels : channelsFromSteps(st.steps);
    if (responder && !onlyWritten(channels)) return fail(400, 'invalid_channels');
    const sched = responder ? ({ ok: true, value: ALL_DAY } as const) : normalizeSchedule(body.window, { ...DEFAULT_SCHEDULE, ...(tpl.window ?? {}) });
    if (!sched.ok) return fail(400, sched.error);
    let stop = { ...tpl.stopRules };
    if (body.stopRules !== undefined) { const r = stopRulesOf(body.stopRules, stop); if (!r) return fail(400, 'invalid_stop_rules'); stop = r; }
    if (body.pacing !== undefined) { const p = pacingOf(body.pacing); if (!p) return fail(400, 'invalid_pacing'); if (p.maxPerPersonPerDay) stop = { ...stop, pacing: p }; }
    let budget = DEFAULT_BUDGET_INR;
    if (body.budget !== undefined) { const n = budgetOf(body.budget); if (n === null) return fail(400, 'invalid_budget'); budget = n; }
    const n = Number((await db.query(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$WS`))[0].n);
    if (n >= MAX_AGENTS) return fail(409, 'too_many_agents');
    const agent: Omit<AgentRow, 'createdAt' | 'updatedAt'> = {
      id: newId(), name, template: tpl.id, status: 'draft', autonomy: (body.autonomy as Autonomy | undefined) ?? (responder || req.wid !== 'default' ? 'acts_alone' : 'asks_first'), goal: one(body.goal, 500) || tpl.description,
      schedule: sched.value, channels, allowedTools: toolsFor(channels), stopRules: stop, budgetInr: budget,
    };
    await insertAgent(db, agent, st.steps, now);
    if (responder || body.replies !== undefined) await writeReplyFields(db, agent.id, replies, now);
    await audit(req, 'agent.create', agent.id, { template: tpl.id, steps: st.steps.length });
    return ok({ agent: await full(db, (await getAgent(db, agent.id))!, now, req) }, 201);
  }

  async function patch(req: DataRequest, db: ScopedDb, a: AgentRow, now: Date): Promise<DataResult> {
    const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
    const body = b.body;
    const next: AgentRow = { ...a, schedule: { ...a.schedule }, stopRules: { ...a.stopRules } };
    const changed: string[] = [];
    if (body.name !== undefined) { const v = one(body.name, 120); if (!v) return fail(400, 'name_required'); next.name = v; changed.push('name'); }
    if (body.goal !== undefined) { if (typeof body.goal !== 'string') return fail(400, 'invalid_goal'); next.goal = one(body.goal, 500); changed.push('goal'); }
    if (body.autonomy !== undefined) { if (body.autonomy !== 'asks_first' && body.autonomy !== 'acts_alone') return fail(400, 'invalid_autonomy'); next.autonomy = body.autonomy; changed.push('autonomy'); }
    if (body.window !== undefined) { const w = normalizeSchedule(body.window, a.schedule); if (!w.ok) return fail(400, w.error); next.schedule = w.value as Schedule; changed.push('window'); }
    if (body.stopRules !== undefined) { const r = stopRulesOf(body.stopRules, a.stopRules); if (!r) return fail(400, 'invalid_stop_rules'); next.stopRules = r; changed.push('stopRules'); }
    if (body.pacing !== undefined) {
      const p = pacingOf(body.pacing); if (!p) return fail(400, 'invalid_pacing');
      const { pacing: _old, ...rest } = next.stopRules; next.stopRules = p.maxPerPersonPerDay ? { ...rest, pacing: p } : rest; changed.push('pacing');
    }
    if (body.budget !== undefined) { const n = budgetOf(body.budget); if (n === null) return fail(400, 'invalid_budget'); next.budgetInr = n; changed.push('budget'); }
    if (body.channels !== undefined) { const c = channelsOf(body.channels); if (!c) return fail(400, 'invalid_channels'); next.channels = c; changed.push('channels'); }
    if (body.allowedTools !== undefined) {
      if (!Array.isArray(body.allowedTools) || body.allowedTools.length > 20 || body.allowedTools.some((t) => typeof t !== 'string')) return fail(400, 'invalid_allowed_tools');
      next.allowedTools = body.allowedTools.map((t) => one(t, 60)).filter(Boolean); changed.push('allowedTools');
    } else if (changed.includes('channels')) next.allowedTools = toolsFor(next.channels);
    const responder = a.template === 'responder';
    if (responder && !onlyWritten(next.channels)) return fail(400, 'invalid_channels');
    let replies: ReplyFields | null = null;
    if (body.replies !== undefined) {
      const current = await replyView(db, a);
      replies = repliesOf(body.replies, current);
      if (!replies) return fail(400, 'invalid_replies');
      changed.push('replies');
    }
    let status: 'start' | 'pause' | null = null;
    if (body.status !== undefined) {
      if (body.status !== 'running' && body.status !== 'paused') return fail(400, 'invalid_status');
      if (body.status !== a.status) status = body.status === 'running' ? 'start' : 'pause';
      next.status = body.status;
    }
    if (status === 'start' && !responder && (await getSteps(db, a.id)).length === 0) return fail(409, 'no_steps');
    if (status === 'start') { const g = await ackGate(d.db, req.wid); if (g) return fail(409, g.error, g); }
    // the autonomy change goes through changeAutonomy below (it releases queued approvals), so it is saved last
    const autonomyTo = next.autonomy !== a.autonomy ? next.autonomy : null;
    next.autonomy = a.autonomy;
    await saveAgent(db, next, now);
    if (replies) await writeReplyFields(db, a.id, replies, now);
    if (changed.length) await audit(req, 'agent.update', a.id, { fields: changed.filter((f) => f !== 'autonomy') });
    if (status) await audit(req, status === 'start' ? 'agent.start' : 'agent.pause', a.id);
    let change = null;
    if (autonomyTo) {
      change = await changeAutonomy((await rtFor(req)).engine, a.id, autonomyTo);
      await audit(req, 'agent.autonomy', a.id, { to: autonomyTo, source: 'autonomy_change', released: change?.released ?? 0, held: change?.held.length ?? 0 });
    }
    return ok({ agent: await full(db, (await getAgent(db, a.id))!, now, req), ...(change ? { autonomyChange: change } : {}) });
  }

  async function setStatus(req: DataRequest, db: ScopedDb, a: AgentRow, now: Date, to: 'running' | 'paused'): Promise<DataResult> {
    if (req.method !== 'POST') return fail(405, 'method_not_allowed');
    if (a.status !== to) {
      if (to === 'running' && a.template !== 'responder' && (await getSteps(db, a.id)).length === 0) return fail(409, 'no_steps');
      if (to === 'running') { const g = await ackGate(d.db, req.wid); if (g) return fail(409, g.error, g); }
      await saveAgent(db, { ...a, status: to }, now);
      await audit(req, to === 'running' ? 'agent.start' : 'agent.pause', a.id);
    }
    return ok({ agent: await full(db, (await getAgent(db, a.id))!, now, req) });
  }

  async function putSteps(req: DataRequest, db: ScopedDb, a: AgentRow, now: Date): Promise<DataResult> {
    if (req.method !== 'PUT') return fail(405, 'method_not_allowed');
    if (a.template === 'responder') return fail(409, 'responder_has_no_steps');
    const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
    const raw = stepInputs(b.body.steps);
    if (!raw) return fail(400, 'invalid_steps');
    if (raw.length > MAX_STEPS) return fail(400, 'too_many_steps');
    const st = normalizeSteps(raw);
    if (!st.ok) return fail(400, st.error);
    await writeSteps(db, a.id, st.steps);
    await saveAgent(db, a, now); // touches updated_at
    await audit(req, 'agent.steps', a.id, { steps: st.steps.length });
    return ok({ agent: await full(db, (await getAgent(db, a.id))!, now, req) });
  }

  const AGENT_EVENTS = `('message_sent','message_received','call_placed','booked','dnc','policy_block','policy_warning','error','approval_pending','note','handoff')`;
  function agentActivity(e: LeadEvent, name: string, agent: AgentRow, tz: string) {
    const p = (e.payload ?? {}) as Record<string, any>;
    const base = activityOut(e, name, tz);
    const out = { ...base, agentId: agent.id };
    if (e.kind === 'message_sent' && p.replyRunId !== undefined) return { ...out, why: `${agent.name} answered their message.` };
    if (e.kind === 'message_sent') return { ...out, why: p.intent ? `Step ${Number(p.step ?? 0) + 1} of ${agent.name}: ${one(p.intent, 200)}` : out.why };
    if (e.kind === 'handoff') return { ...out, text: `${name} is waiting for you`, why: `${agent.name} asked you to take over: ${one(p.reason, 200)}.`, result: 'Waiting for you' };
    if (e.kind === 'call_placed') return { ...out, why: `Step ${Number(p.step ?? 0) + 1} of ${agent.name}: ${one(p.objective, 200)}` };
    if (e.kind === 'approval_pending') return { ...out, text: `Asked you before ${name} gets a ${e.channel === 'voice' ? 'call' : e.channel === 'email' ? 'email' : 'WhatsApp message'}`, why: `${agent.name} asks first.`, result: 'Waiting for you' };
    if (e.kind === 'policy_block') return { ...out, why: `Not sent because ${plainReason(String(p.reason ?? ''), e.channel)}.` };
    if (e.kind === 'note') {
      const ev = String(p.agentEvent ?? '');
      const result = ev === 'enrolled' ? 'Started' : ev === 'finished' ? 'Finished' : ev === 'stopped' ? 'Stopped' : ev === 'budget' ? 'Held back' : ev === 'skipped' ? 'Skipped' : 'Updated';
      return { ...out, text: one(p.text, 200), why: ev === 'stopped' ? 'A stop rule applied.' : ev === 'enrolled' ? `${agent.name} takes new leads.` : 'Part of the plan.', result };
    }
    return out;
  }

  async function activity(req: DataRequest, db: ScopedDb, a: AgentRow, tz: string): Promise<DataResult> {
    const rt = await rtFor(req);
    const holds = (await nextSendOf(db, a.id, await getSteps(db, a.id), rt.engine.now(), { ...rt.policy, tz })).holds;
    const seenHold = new Set<string>();
    if (req.method !== 'GET') return fail(405, 'method_not_allowed');
    const limit = Math.min(Math.max(Number(req.query.get('limit')) || 50, 1), 200);
    const rows = await db.query(
      `SELECT e.*, l.name AS lead_name FROM events e JOIN leads l ON l.workspace_id=e.workspace_id AND l.id=e.lead_id
        WHERE e.workspace_id=$WS AND e.kind IN ${AGENT_EVENTS}
          AND (e.payload->>'tag'=$1 OR e.payload->'action'->>'tag'=$1 OR e.payload->>'agentId'=$2
               OR (e.kind IN ('message_received','booked','dnc') AND EXISTS (SELECT 1 FROM agent_enrollments n WHERE n.workspace_id=$WS AND n.agent_id=$2 AND n.lead_id=e.lead_id AND e.ts >= n.enrolled_at))
               OR (e.kind IN ('message_received','booked','dnc') AND EXISTS (SELECT 1 FROM reply_runs r JOIN reply_settings s ON s.workspace_id=r.workspace_id AND s.id=r.setting_id
                     WHERE r.workspace_id=$WS AND s.agent_id=$2 AND r.lead_id=e.lead_id AND (r.trigger_event_id=e.id OR (e.kind <> 'message_received' AND e.ts >= r.created_at))))
               OR (e.kind='handoff' AND e.payload->>'action'='opened' AND EXISTS (SELECT 1 FROM reply_runs r JOIN reply_settings s ON s.workspace_id=r.workspace_id AND s.id=r.setting_id
                     WHERE r.workspace_id=$WS AND s.agent_id=$2 AND r.lead_id=e.lead_id AND e.ts >= r.created_at)))
        ORDER BY e.ts DESC, e.id DESC LIMIT $3`, [`agent:${a.id}`, a.id, limit]);
    return ok({
      events: rows.map((r) => {
        const out: Record<string, unknown> = agentActivity(rowToEvent(r), String(r.lead_name ?? '').slice(0, 200), a, tz);
        // the newest hold of a person is still current: say when the message can go instead of only "held back"
        const h = r.kind === 'policy_block' && !seenHold.has(r.lead_id) ? holds.find((x) => x.leadId === r.lead_id) : undefined;
        if (r.kind === 'policy_block') seenHold.add(r.lead_id);
        if (h) { out.text = h.text; out.why = `Not sent because ${h.reason}${h.rule ? ` (rule: ${h.rule})` : ''}.`; out.result = `Waiting until ${whenWords(h.until, rt.engine.now(), tz)}`; }
        return out;
      }),
    });
  }

  async function people(req: DataRequest, db: ScopedDb, a: AgentRow, nodeId: string): Promise<DataResult> {
    if (req.method !== 'GET') return fail(405, 'method_not_allowed');
    const steps = await getSteps(db, a.id);
    const m = /^n(\d{1,3})$/.exec(nodeId);
    const k = m ? Number(m[1]) : 0;
    let cond: string; const params: unknown[] = [a.id];
    if (k === 1) cond = 'TRUE';
    else if (k >= 2 && k <= steps.length + 1) { cond = `state='active' AND current_step=$2`; params.push(k - 2); }
    else if (k === steps.length + 2) cond = `state <> 'active'`;
    else return fail(404, 'not_found');
    const rows = await db.query(
      `SELECT * FROM (${CONTACT_SELECT}) t WHERE id IN (SELECT lead_id FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1 AND ${cond}) ORDER BY created_at DESC, id LIMIT 200`, params);
    return ok({ contacts: rows.map(contactOut) });
  }

  async function handle(req: DataRequest): Promise<DataResult> {
    if (req.sub === 'agent-templates') return templates(req);
    const db = scoped(d.db, req.wid);
    const now = (await rtFor(req)).engine.now();
    const [id, part, nodeId, tail] = req.rest;
    if (!id) {
      if (req.method === 'GET') {
        const st = req.query.get('state');
        if (st && !(STATES as readonly string[]).includes(st)) return fail(400, 'invalid_state');
        const num = (k: string) => { const v = req.query.get(k); return v === null || v === '' ? undefined : Number(v); };
        const lim = num('limit'); const off = num('offset');
        if ((lim !== undefined && !Number.isFinite(lim)) || (off !== undefined && !Number.isFinite(off))) return fail(400, 'invalid_paging');
        const page = await listAgentSummaries(db, now, (await rtFor(req)).policy, {
          ...(lim !== undefined ? { limit: lim } : {}), ...(off !== undefined ? { offset: off } : {}), q: req.query.get('q') ?? '',
          state: (st as ListState | null) || null, hideArchived: req.query.get('archived') === 'hide',
        });
        return ok(page);
      }
      if (req.method === 'POST') return create(req, db, now);
      return fail(405, 'method_not_allowed');
    }
    const a = await getAgent(db, id.slice(0, 80));
    if (!a) return fail(404, 'not_found');
    if (!part) {
      if (req.method === 'GET') return ok({ agent: await live(db, a, now, req) });
      if (req.method === 'PATCH') return patch(req, db, a, now);
      if (req.method === 'DELETE') {
        await deleteAgent(db, a.id);
        await audit(req, 'agent.delete', a.id, { name: a.name });
        return ok({ ok: true });
      }
      return fail(405, 'method_not_allowed');
    }
    const rt = await rtFor(req);
    const tz = (rt.env as Record<string, string | undefined>).TZ || 'Asia/Kolkata';
    if (part === 'steps' && !nodeId) return putSteps(req, db, a, now);
    if (part === 'start' && !nodeId) return setStatus(req, db, a, now, 'running');
    if (part === 'pause' && !nodeId) return setStatus(req, db, a, now, 'paused');
    if (part === 'activity' && !nodeId) return activity(req, db, a, tz);
    if (part === 'flow' && nodeId && tail === 'people' && req.rest.length === 4) return people(req, db, a, nodeId);
    return fail(404, 'not_found');
  }

  return { handle };
}
export type WorkspaceAgents = ReturnType<typeof createWorkspaceAgents>;
