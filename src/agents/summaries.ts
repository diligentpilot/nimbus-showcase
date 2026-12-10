import type { ScopedDb } from '../tenancy/scope.js';
import { localYmd } from '../ops/ui-api.js';
import { defaultPolicy, type PolicyConfig } from '../policy.js';
import type { Channel } from '../types.js';
import { COST_INR, nodeKindOf, scheduleLabel, startOfToday, templateOf, webKindOf, type AgentStatus, type StepRow } from './model.js';
import { ruleOf, whenWords, type Hold, type NextSend } from './schedule.js';
import { rowToAgent, rowToStep, type AgentRow, type FlowNodeOut } from './store.js';

// The batch read model of agents (unit 8.2). `computeAgentSummaries` computes, for MANY agents at once, every number the Agents list
// shows, with a fixed number of queries (grouped by agent tag / agent_id, never one query per agent). `renderAgent` turns one stored
// summary plus the live agent row into the web `Agent`. Everything time-relative (today's numbers, the 24-hour health window, "next
// message tomorrow 10:47") is derived HERE at read time from stored dates and timestamps, so a stored row stays correct across midnight.

const DAY = 86_400_000;
const WARN_LIMIT = 200;
const ALERT_CAP = 1000;
const HOLDS_CAP = 25;
const dayKey = (d: Date, tz: string) => localYmd(d, tz).join('-');
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}...` : s);
const iso = (v: unknown) => new Date(v as any).toISOString();

export function health(status: AgentStatus, errors: number, held: number, budgetHit: boolean): { score: number; note: string } {
  let score = 100 - Math.min(60, errors * 15) - Math.min(25, held * 5) - (budgetHit ? 10 : 0);
  score = Math.max(0, score);
  const note = errors > 0 ? `${errors} ${errors === 1 ? 'message' : 'messages'} failed in the last day` : budgetHit ? 'Daily budget reached, the rest waits until tomorrow'
    : held > 0 ? `${held} ${held === 1 ? 'message was' : 'messages were'} held back by sending rules` : status === 'paused' ? 'Paused' : status === 'draft' ? 'Not started yet' : 'All channels fine';
  return { score, note };
}

export type HoldRaw = Omit<Hold, 'text'>;
/** The facts behind "next message", without any words that depend on the clock. */
export interface NextRaw { enrolled: number; waiting: number; at: string | null; messageNumber: number | null; firstLead: string | null; holds: HoldRaw[] }
export interface WarningRaw { code: string; message: string; advice: string; count: number; agentId: string | null; at: string }

export interface AgentSummary {
  agentId: string; status: AgentStatus; tz: string;
  peopleInFlow: number; peopleEver: number;
  steps: { id: string; text: string; kind?: string; timing?: string; delayMinutes: number }[];
  flow: FlowNodeOut[];
  lastSendAt: string | null;
  /** null when the agent was not running at compute time (no "next send" data). */
  next: NextRaw | null;
  warnings: WarningRaw[];
  errorsAt: number[]; heldAt: number[];
  health: { score: number; note: string };
  spendDays: { day: string; inr: number }[];
  meetingsDays: { day: string; n: number }[];
  daily: { day: string; contacted: number; replied: number }[];
  computedAt: string; dirtyAt: string | null;
}

const group = <T>(rows: T[], key: (r: T) => string | null | undefined): Map<string, T[]> => {
  const m = new Map<string, T[]>();
  for (const r of rows) { const k = key(r); if (k == null) continue; const l = m.get(k); if (l) l.push(r); else m.set(k, [r]); }
  return m;
};

/** The 14 local day keys ending today (oldest first), exactly as the per-agent read model buckets them. */
export function dayKeys(now: Date, tz: string): string[] {
  const today = startOfToday(now, tz);
  const days: string[] = [];
  for (let i = 13; i >= 0; i--) days.push(dayKey(new Date(today.getTime() - i * DAY + 12 * 3600e3), tz));
  return days;
}

type Cfg = Pick<PolicyConfig, 'tz' | 'minHoursBetweenSameChannel' | 'maxTouchesPerDay' | 'maxTotalTouches' | 'whatsappMinGapSeconds' | 'whatsappMaxPerLead'>;
const outbound = (s: StepRow) => s.kind === 'message' || s.kind === 'email' || s.kind === 'call';

function buildNext(enr: any[], blocks: any[], steps: StepRow[], now: Date, cfg: Cfg): NextRaw {
  const waiting = enr.filter((e) => Number(e.waiting)).length;
  const due = enr.filter((e) => !Number(e.waiting) && e.next_run_at);
  const messageNumber = (cur: number) => steps.slice(0, cur + 1).filter(outbound).length || cur + 1;
  const holds: HoldRaw[] = [];
  for (const e of due) {
    const at = new Date(e.next_run_at);
    if (at.getTime() <= now.getTime()) continue; // due now: not held
    const b = blocks.find((x) => x.lead_id === e.lead_id);
    if (!b || new Date(b.ts).getTime() < new Date(e.last_step_at ?? e.enrolled_at).getTime()) continue;
    const p = (b.payload ?? {}) as Record<string, any>;
    const budget = b.kind === 'note';
    const r = budget ? { text: "the agent's daily budget is used up", rule: null, fixable: false } : ruleOf(String(p.reason ?? ''), b.channel ?? null, cfg);
    const fix = r.fixable && (e.attrs ?? {}).test_contact !== true ? 'test_contact' as const : undefined;
    holds.push({ leadId: e.lead_id, person: String(e.name ?? '').slice(0, 120), messageNumber: messageNumber(Number(e.current_step)), until: at.toISOString(), reason: r.text, rule: r.rule, ...(fix ? { fix } : {}) });
  }
  const first = due[0];
  return {
    enrolled: enr.length, waiting, at: first ? new Date(first.next_run_at).toISOString() : null,
    messageNumber: first ? messageNumber(Number(first.current_step)) : null, firstLead: first ? first.lead_id : null, holds: holds.slice(0, HOLDS_CAP),
  };
}

/** The words for a stored `next`, built from the stored timestamps and the clock of the READER. */
export function renderNext(n: NextRaw, now: Date, tz: string): NextSend {
  const holds = n.holds.filter((h) => new Date(h.until).getTime() > now.getTime()).map((h): Hold => ({
    ...h, text: `Message ${h.messageNumber} to ${h.person} is waiting until ${whenWords(h.until, now, tz)}: ${h.reason}${h.rule ? ` (rule: ${h.rule})` : ''}`,
  }));
  const at = n.at ? new Date(n.at) : null;
  const heldFirst = at && holds.find((h) => h.leadId === n.firstLead);
  const text = !at ? (n.waiting ? `${n.waiting === 1 ? 'A message is' : `${n.waiting} messages are`} waiting for your approval` : n.enrolled ? 'Nothing scheduled' : 'Nobody is in it yet')
    : heldFirst ? heldFirst.text
      : at.getTime() <= now.getTime() ? 'Next message is due now' : `Next message ${whenWords(at, now, tz)}`;
  return { at: n.at, messageNumber: n.messageNumber, waitingForYou: n.waiting, text, holds: holds.slice(0, 5) };
}

/**
 * Computes the summaries of `agents` (all of one workspace) with a fixed number of queries, whatever the number of agents:
 * steps, sends, last sends, replies, bookings, failures/holds/heads-ups, per-step counts, active enrollments and the holds' latest
 * blocking events (at most 9). `o.steps` skips the steps query when the caller already has them.
 */
export async function computeAgentSummaries(db: ScopedDb, agents: AgentRow[], now: Date, policy: PolicyConfig = defaultPolicy, o: { steps?: Map<string, StepRow[]> } = {}): Promise<Map<string, AgentSummary>> {
  const out = new Map<string, AgentSummary>();
  if (!agents.length) return out;
  const ids = agents.map((a) => a.id);
  const tags = ids.map((id) => `agent:${id}`);
  const meta = agents.map((a) => {
    const today = startOfToday(now, a.schedule.tz);
    return { a, today, from14: new Date(today.getTime() - 13 * DAY - 12 * 3600e3), week: new Date(today.getTime() - 6 * DAY), days: dayKeys(now, a.schedule.tz) };
  });
  const minFrom = new Date(Math.min(...meta.map((m) => m.from14.getTime()))).toISOString();
  const dayAgo = new Date(now.getTime() - DAY).toISOString();

  const stepRows = o.steps ? null : await db.query<any>(`SELECT * FROM agent_steps WHERE workspace_id=$WS AND agent_id = ANY($1::text[]) ORDER BY agent_id, position`, [ids]);
  const stepsBy = o.steps ?? new Map([...group(stepRows!, (r) => r.agent_id)].map(([k, v]) => [k, v.map(rowToStep)]));

  const sent = group(await db.query<{ tag: string; ts: string; lead_id: string; channel: Channel }>(
    // an agent's step messages carry its tag; its replies carry the reply run and the agent id
    `SELECT CASE WHEN jsonb_exists(payload,'replyRunId') THEN 'agent:' || (payload->>'agentId') ELSE payload->>'tag' END AS tag, ts, lead_id, channel FROM events
      WHERE workspace_id=$WS AND kind IN ('message_sent','call_placed') AND (payload->>'tag' = ANY($1::text[]) OR (jsonb_exists(payload,'replyRunId') AND payload->>'agentId' = ANY($3::text[]))) AND ts >= $2::timestamptz`, [tags, minFrom, ids]), (r) => r.tag);
  const lastSend = new Map((await db.query<{ tag: string; ts: string }>(
    `SELECT t.tag, x.ts FROM unnest($1::text[]) AS t(tag) CROSS JOIN LATERAL
       (SELECT e.ts FROM events e WHERE e.workspace_id=$WS AND e.kind IN ('message_sent','call_placed') AND e.payload->>'tag' = t.tag ORDER BY e.ts DESC, e.id DESC LIMIT 1) x`, [tags])).map((r) => [r.tag, r.ts]));
  const replies = group(await db.query<{ agent_id: string; ts: string; lead_id: string }>(
    `SELECT n.agent_id, e.ts, e.lead_id FROM events e JOIN agent_enrollments n ON n.workspace_id=e.workspace_id AND n.lead_id=e.lead_id
      WHERE e.workspace_id=$WS AND n.agent_id = ANY($1::text[]) AND e.kind='message_received' AND e.ts >= n.enrolled_at AND e.ts >= $2::timestamptz
     UNION ALL
     SELECT s.agent_id, e.ts, e.lead_id FROM reply_runs r JOIN reply_settings s ON s.workspace_id=r.workspace_id AND s.id=r.setting_id
       JOIN agents a ON a.workspace_id=s.workspace_id AND a.id=s.agent_id AND a.template='responder'
       JOIN events e ON e.workspace_id=r.workspace_id AND e.id=r.trigger_event_id
      WHERE r.workspace_id=$WS AND s.agent_id = ANY($1::text[]) AND e.ts >= $2::timestamptz`, [ids, minFrom]), (r) => r.agent_id);
  const minWeek = new Date(Math.min(...meta.map((m) => m.week.getTime()))).toISOString();
  const books = group(await db.query<{ agent_id: string; created_at: string }>(
    `SELECT n.agent_id, b.created_at FROM bookings b JOIN agent_enrollments n ON n.workspace_id=b.workspace_id AND n.lead_id=b.lead_id
      WHERE b.workspace_id=$WS AND n.agent_id = ANY($1::text[]) AND b.created_at >= $2::timestamptz
     UNION ALL
     SELECT s.agent_id, b.created_at FROM bookings b JOIN reply_settings s ON s.workspace_id=b.workspace_id AND s.agent_id = ANY($1::text[])
       JOIN agents a ON a.workspace_id=s.workspace_id AND a.id=s.agent_id AND a.template='responder'
      WHERE b.workspace_id=$WS AND b.created_at >= $2::timestamptz
        AND EXISTS (SELECT 1 FROM reply_runs r WHERE r.workspace_id=$WS AND r.setting_id=s.id AND r.lead_id=b.lead_id AND r.created_at <= b.created_at)`, [ids, minWeek]), (r) => r.agent_id);
  const alerts = await db.query<{ kind: string; ts: string; aid: string | null; atag: string | null; payload: any }>(
    `SELECT kind, ts, payload->>'agentId' AS aid, payload->'action'->>'tag' AS atag, CASE WHEN kind='policy_warning' THEN payload END AS payload FROM events
      WHERE workspace_id=$WS AND kind IN ('error','policy_block','policy_warning') AND ts >= $1::timestamptz AND (payload->>'agentId' = ANY($2::text[]) OR payload->'action'->>'tag' = ANY($3::text[]))
      ORDER BY ts DESC, id DESC`, [dayAgo, ids, tags]);
  const counts = group(await db.query<{ agent_id: string; current_step: number; state: string; waiting: number; n: number }>(
    `SELECT agent_id, current_step, state, (pending_approval_id IS NOT NULL AND EXISTS (SELECT 1 FROM approvals p WHERE p.workspace_id=$WS AND p.id=agent_enrollments.pending_approval_id AND p.status='pending'))::int AS waiting, count(*)::int AS n
       FROM agent_enrollments WHERE workspace_id=$WS AND agent_id = ANY($1::text[]) GROUP BY agent_id, current_step, state, 4`, [ids]), (r) => r.agent_id);

  const runningIds = agents.filter((a) => a.status === 'running').map((a) => a.id);
  const enrolments = runningIds.length ? group(await db.query<any>(
    `SELECT * FROM (
       SELECT n.agent_id, n.lead_id, n.current_step, n.next_run_at, n.last_step_at, n.enrolled_at, l.name, l.attrs,
              (n.pending_approval_id IS NOT NULL AND EXISTS (SELECT 1 FROM approvals p WHERE p.workspace_id=$WS AND p.id=n.pending_approval_id AND p.status='pending'))::int AS waiting,
              row_number() OVER (PARTITION BY n.agent_id ORDER BY n.next_run_at NULLS LAST, n.lead_id) AS rn
         FROM agent_enrollments n JOIN leads l ON l.workspace_id=n.workspace_id AND l.id=n.lead_id
        WHERE n.workspace_id=$WS AND n.agent_id = ANY($1::text[]) AND n.state='active') t
      WHERE rn <= 200 ORDER BY agent_id, rn`, [runningIds]), (r) => r.agent_id) : new Map<string, any[]>();
  const duePairs = [...enrolments].flatMap(([aid, rows]) => rows.filter((e) => !Number(e.waiting) && e.next_run_at).map((e) => [aid, e.lead_id] as const));
  const blocks = duePairs.length ? group(await db.query<any>(
    `SELECT DISTINCT ON (payload->>'agentId', lead_id) payload->>'agentId' AS agent_id, lead_id, ts, kind, channel, payload FROM events
      WHERE workspace_id=$WS AND (payload->>'agentId', lead_id) IN (SELECT * FROM unnest($1::text[], $2::text[]))
        AND (kind='policy_block' OR (kind='note' AND payload->>'agentEvent'='budget'))
      ORDER BY payload->>'agentId', lead_id, ts DESC, id DESC`, [duePairs.map((p) => p[0]), duePairs.map((p) => p[1])]), (r) => r.agent_id) : new Map<string, any[]>();

  const responderIds = agents.filter((a) => a.template === 'responder').map((a) => a.id);
  const answered = new Map(!responderIds.length ? [] : (await db.query<{ agent_id: string; people: number; waiting: number }>(
    `SELECT s.agent_id, count(DISTINCT r.lead_id)::int AS people,
            count(DISTINCT r.lead_id) FILTER (WHERE EXISTS (SELECT 1 FROM handoffs h WHERE h.workspace_id=$WS AND h.lead_id=r.lead_id AND h.status='open')
              OR EXISTS (SELECT 1 FROM approvals p WHERE p.workspace_id=$WS AND p.status='pending' AND p.id = (r.decision->>'approvalId')::bigint))::int AS waiting
       FROM reply_runs r JOIN reply_settings s ON s.workspace_id=r.workspace_id AND s.id=r.setting_id
      WHERE r.workspace_id=$WS AND s.agent_id = ANY($1::text[]) GROUP BY s.agent_id`, [responderIds])).map((r) => [r.agent_id, r] as const));

  for (const m of meta) {
    const a = m.a; const tag = `agent:${a.id}`; const tz = a.schedule.tz;
    const steps = stepsBy.get(a.id) ?? [];
    const dayIdx = new Map(m.days.map((d, i) => [d, i] as const));
    const contactedSets = m.days.map(() => new Set<string>()); const repliedSets = m.days.map(() => new Set<string>());
    const spendCents = new Map<string, number>();
    for (const r of sent.get(tag) ?? []) {
      const k = dayKey(new Date(r.ts), tz);
      const i = dayIdx.get(k); if (i !== undefined) contactedSets[i]!.add(r.lead_id);
      if (new Date(r.ts) >= m.week) spendCents.set(k, (spendCents.get(k) ?? 0) + Math.round((COST_INR[r.channel] ?? 0) * 100));
    }
    for (const r of replies.get(a.id) ?? []) { const i = dayIdx.get(dayKey(new Date(r.ts), tz)); if (i !== undefined && new Date(r.ts) >= m.from14) repliedSets[i]!.add(r.lead_id); }
    const meet = new Map<string, number>();
    for (const b of books.get(a.id) ?? []) if (new Date(b.created_at) >= m.week) { const k = dayKey(new Date(b.created_at), tz); meet.set(k, (meet.get(k) ?? 0) + 1); }
    const errorsAt: number[] = []; const heldAt: number[] = []; const warnings: WarningRaw[] = [];
    for (const r of alerts) {
      const mine = r.aid === a.id || r.atag === tag;
      if (r.kind === 'error' && mine && errorsAt.length < ALERT_CAP) errorsAt.push(new Date(r.ts).getTime());
      else if (r.kind === 'policy_block' && mine && heldAt.length < ALERT_CAP) heldAt.push(new Date(r.ts).getTime());
      else if (r.kind === 'policy_warning' && r.aid === a.id && warnings.length < WARN_LIMIT) {
        const p = r.payload ?? {};
        warnings.push({ code: p.code, message: String(p.message ?? ''), advice: String(p.advice ?? ''), count: Number(p.count ?? 1), agentId: typeof p.agentId === 'string' ? p.agentId : null, at: iso(r.ts) });
      }
    }
    // flow: trigger (everyone enrolled), one node per step (people waiting at it), end (finished or stopped)
    const cs = counts.get(a.id) ?? [];
    const tpl = templateOf(a.template);
    const responder = a.template === 'responder';
    const reach = answered.get(a.id);
    const total = responder ? Number(reach?.people ?? 0) : cs.reduce((s, c) => s + c.n, 0);
    const flow: FlowNodeOut[] = [{ id: 'n1', label: tpl.flowLabels.trigger, kind: 'trigger', count: total, needsOwner: 0 }];
    steps.forEach((s, i) => {
      const here = cs.filter((c) => c.state === 'active' && c.current_step === i);
      flow.push({ id: `n${i + 2}`, label: clip(s.body, 40), kind: nodeKindOf(s.kind), count: here.reduce((x, c) => x + c.n, 0), needsOwner: here.filter((c) => c.waiting).reduce((x, c) => x + c.n, 0) });
    });
    flow.push({ id: `n${steps.length + 2}`, label: tpl.flowLabels.end, kind: 'end', count: cs.filter((c) => c.state !== 'active').reduce((x, c) => x + c.n, 0), needsOwner: 0 });
    const peopleActive = responder ? total : cs.filter((c) => c.state === 'active').reduce((x, c) => x + c.n, 0);
    const spendToday = (spendCents.get(m.days[13]!) ?? 0) / 100;
    const live = (ts: number[]) => ts.filter((t) => t >= now.getTime() - DAY).length;
    const ls = lastSend.get(tag);
    out.set(a.id, {
      agentId: a.id, status: a.status, tz, peopleInFlow: peopleActive, peopleEver: total,
      steps: steps.map((s) => ({ id: s.stepId, text: s.body, ...(webKindOf(s) ? { kind: webKindOf(s) } : {}), ...(s.timing ? { timing: s.timing } : {}), delayMinutes: s.delayMinutes })),
      flow: responder ? [] : flow, lastSendAt: ls ? iso(ls) : responder && contactedSets.some((s) => s.size) ? iso(Math.max(...(sent.get(tag) ?? []).map((r) => new Date(r.ts).getTime()))) : null,
      next: a.status !== 'running' ? null : responder ? { enrolled: total, waiting: Number(reach?.waiting ?? 0), at: null, messageNumber: null, firstLead: null, holds: [] }
        : buildNext(enrolments.get(a.id) ?? [], blocks.get(a.id) ?? [], steps, now, { ...policy, tz }),
      warnings, errorsAt, heldAt,
      health: health(a.status, live(errorsAt), live(heldAt), a.budgetInr > 0 ? spendToday >= a.budgetInr : false),
      spendDays: [...spendCents].map(([day, c]) => ({ day, inr: c / 100 })).sort((x, y) => x.day.localeCompare(y.day)),
      meetingsDays: [...meet].map(([day, n]) => ({ day, n })).sort((x, y) => x.day.localeCompare(y.day)),
      daily: m.days.map((day, i) => ({ day, contacted: contactedSets[i]!.size, replied: repliedSets[i]!.size })),
      computedAt: now.toISOString(), dirtyAt: null,
    });
  }
  return out;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

const answeringNext = (waiting: number): NextSend => ({
  at: null, messageNumber: null, waitingForYou: waiting, holds: [],
  text: waiting ? `${waiting} ${waiting === 1 ? 'conversation is' : 'conversations are'} waiting for you` : 'Answers when someone writes',
});

/** The web `Agent` for one agent from its live row and its stored summary, with every time-relative value derived from `now`. */
export function renderAgent(a: AgentRow, s: AgentSummary, now: Date) {
  const tz = a.schedule.tz;
  const days = dayKeys(now, tz);
  const byDay = new Map(s.daily.map((d) => [d.day, d] as const));
  const contacted = days.map((d) => byDay.get(d)?.contacted ?? 0);
  const replied = days.map((d) => byDay.get(d)?.replied ?? 0);
  const todayKey = days[13]!; const weekKey = days[7]!;
  const spendToday = r2(s.spendDays.filter((d) => d.day >= todayKey).reduce((x, d) => x + d.inr, 0));
  const spend7 = r2(s.spendDays.filter((d) => d.day >= weekKey).reduce((x, d) => x + d.inr, 0));
  const meetingsToday = s.meetingsDays.filter((d) => d.day >= todayKey).reduce((x, d) => x + d.n, 0);
  const meetingsWeek = s.meetingsDays.filter((d) => d.day >= weekKey).reduce((x, d) => x + d.n, 0);
  const since = now.getTime() - DAY;
  const errors = s.errorsAt.filter((t) => t >= since).length;
  const held = s.heldAt.filter((t) => t >= since).length;
  const budgetHit = a.budgetInr > 0 ? spendToday >= a.budgetInr : false;
  return {
    archived: !!a.stopRules.archived, people: { inFlow: s.peopleInFlow, ever: s.peopleEver }, lastSendAt: s.lastSendAt,
    id: a.id, name: a.name, template: a.template, status: a.status, autonomy: a.autonomy, goal: a.goal, schedule: scheduleLabel(a.schedule), channels: a.channels, allowedTools: a.allowedTools,
    budget: { usedInr: spendToday, limitInr: a.budgetInr, period: 'day' as const },
    today: { contacted: contacted[13]!, replied: replied[13]!, meetings: meetingsToday },
    steps: s.steps, flow: s.flow,
    window: { days: a.schedule.days, from: a.schedule.from, to: a.schedule.to },
    stopRules: a.stopRules, pacing: { maxPerPersonPerDay: a.stopRules.pacing?.maxPerPersonPerDay ?? null }, createdAt: a.createdAt, daily: { contacted, replied },
    meetingsThisWeek: meetingsWeek, spend7dInr: spend7, health: health(a.status, errors, held, budgetHit),
    next: a.status === 'running' && s.next ? (a.template === 'responder' ? answeringNext(s.next.waiting) : renderNext(s.next, now, tz)) : null,
    warnings: s.warnings.filter((w) => new Date(w.at).getTime() >= since),
  };
}
export type AgentOut = ReturnType<typeof renderAgent>;

/** The whole web `Agent` computed live for one agent (the single-agent GET, Nimbus tools). Same numbers as the list, never stored. */
export async function agentOut(db: ScopedDb, a: AgentRow, steps: StepRow[], now: Date, policy: PolicyConfig = defaultPolicy): Promise<AgentOut> {
  const s = (await computeAgentSummaries(db, [a], now, policy, { steps: new Map([[a.id, steps]]) })).get(a.id)!;
  return renderAgent(a, s, now);
}
/** Many agents live with the fixed number of queries (Nimbus's list tools). */
export async function agentsOut(db: ScopedDb, agents: AgentRow[], now: Date, policy: PolicyConfig = defaultPolicy): Promise<AgentOut[]> {
  const m = await computeAgentSummaries(db, agents, now, policy);
  return agents.map((a) => renderAgent(a, m.get(a.id)!, now));
}

// ------------------------------------------------------------------------------------------------------------------ storage

const asIso = (v: unknown) => (v == null ? null : iso(v));

/** A row of agent_summaries (or its to_jsonb) as a summary. */
export function summaryFromRow(r: any): AgentSummary {
  return {
    agentId: r.agent_id, status: r.status, tz: r.tz, peopleInFlow: Number(r.people_in_flow), peopleEver: Number(r.people_ever),
    steps: r.steps ?? [], flow: r.flow ?? [], lastSendAt: asIso(r.last_send_at),
    next: r.next_enrolled == null ? null : {
      enrolled: Number(r.next_enrolled), waiting: Number(r.next_waiting), at: asIso(r.next_at), messageNumber: r.next_message_number == null ? null : Number(r.next_message_number),
      firstLead: r.next_first_lead ?? null, holds: r.next_holds ?? [],
    },
    warnings: r.warnings ?? [], errorsAt: (r.errors_at ?? []).map(Number), heldAt: (r.held_at ?? []).map(Number),
    health: { score: Number(r.health_score ?? 100), note: String(r.health_note ?? '') },
    spendDays: r.spend_days ?? [], meetingsDays: r.meetings_days ?? [], daily: r.daily ?? [],
    computedAt: iso(r.computed_at), dirtyAt: asIso(r.dirty_at),
  };
}

const COLS = `agent_id text, status text, tz text, people_in_flow int, people_ever int, steps jsonb, flow jsonb, last_send_at timestamptz, next_enrolled int, next_waiting int, next_at timestamptz,
  next_message_number int, next_first_lead text, next_holds jsonb, warnings jsonb, errors_at jsonb, held_at jsonb, health_score int, health_note text, spend_days jsonb, meetings_days jsonb, daily jsonb, computed_at timestamptz`;
const SET_COLS = ['status', 'tz', 'people_in_flow', 'people_ever', 'steps', 'flow', 'last_send_at', 'next_enrolled', 'next_waiting', 'next_at', 'next_message_number', 'next_first_lead', 'next_holds', 'warnings', 'errors_at', 'held_at', 'health_score', 'health_note', 'spend_days', 'meetings_days', 'daily', 'computed_at'];

/**
 * Writes the summaries in ONE statement. `startedAt` is the database clock read BEFORE the computation began: a row marked dirty after
 * that moment keeps its mark (something changed while we were computing), otherwise the mark is cleared.
 */
export async function storeSummaries(db: ScopedDb, list: AgentSummary[], startedAt: string): Promise<void> {
  if (!list.length) return;
  const json = JSON.stringify(list.map((s) => ({
    agent_id: s.agentId, status: s.status, tz: s.tz, people_in_flow: s.peopleInFlow, people_ever: s.peopleEver, steps: s.steps, flow: s.flow, last_send_at: s.lastSendAt,
    next_enrolled: s.next ? s.next.enrolled : null, next_waiting: s.next?.waiting ?? 0, next_at: s.next?.at ?? null, next_message_number: s.next?.messageNumber ?? null,
    next_first_lead: s.next?.firstLead ?? null, next_holds: s.next?.holds ?? [], warnings: s.warnings, errors_at: s.errorsAt, held_at: s.heldAt,
    health_score: s.health.score, health_note: s.health.note, spend_days: s.spendDays, meetings_days: s.meetingsDays, daily: s.daily, computed_at: s.computedAt,
  })));
  await db.query(
    `INSERT INTO agent_summaries (workspace_id, ${['agent_id', ...SET_COLS].join(', ')})
     SELECT $WS::text, ${['x.agent_id', ...SET_COLS.map((c) => `x.${c}`)].join(', ')} FROM jsonb_to_recordset($1::jsonb) AS x(${COLS})
      WHERE EXISTS (SELECT 1 FROM agents g WHERE g.workspace_id=$WS AND g.id=x.agent_id)
     ON CONFLICT (workspace_id, agent_id) DO UPDATE SET ${SET_COLS.map((c) => `${c}=EXCLUDED.${c}`).join(', ')},
       dirty_at = CASE WHEN agent_summaries.dirty_at > $2::timestamptz THEN agent_summaries.dirty_at ELSE NULL END`, [json, startedAt]);
}

const dbNow = async (db: ScopedDb) => iso((await db.query<{ t: string }>(`SELECT clock_timestamp() AS t`))[0]!.t);

/** Computes and stores the summaries of the given agents (ids of this workspace). Returns what it stored. */
export async function refreshAgents(db: ScopedDb, agents: AgentRow[], now: Date, policy: PolicyConfig = defaultPolicy, o: { steps?: Map<string, StepRow[]> } = {}): Promise<Map<string, AgentSummary>> {
  if (!agents.length) return new Map();
  const startedAt = await dbNow(db);
  const m = await computeAgentSummaries(db, agents, now, policy, o);
  await storeSummaries(db, [...m.values()], startedAt);
  return m;
}
export async function refreshByIds(db: ScopedDb, ids: string[], now: Date, policy: PolicyConfig = defaultPolicy): Promise<number> {
  if (!ids.length) return 0;
  const rows = (await db.query(`SELECT * FROM agents WHERE workspace_id=$WS AND id = ANY($1::text[]) ORDER BY created_at, id`, [ids])).map(rowToAgent);
  await refreshAgents(db, rows, now, policy);
  return rows.length;
}

// ------------------------------------------------------------------------------------------------------------------ the list

export const SUMMARY_MAX_AGE_MS = 15 * 60_000;
export const DIRTY_OVERDUE_SECONDS = 60;
export const LIST_DEFAULT_LIMIT = 50;
export const LIST_MAX_LIMIT = 200;
export const STATES = ['working', 'finished', 'paused', 'attention', 'draft'] as const;
export type ListState = (typeof STATES)[number];
export const HEALTH_LIMIT = 60;

/** The state the web derives (features/agents/logic.ts agentState), from a rendered agent. */
export function stateOf(a: Pick<AgentOut, 'status' | 'health' | 'people'>): ListState {
  if (a.status === 'draft') return 'draft';
  if (a.status === 'paused') return 'paused';
  if (a.health.score < HEALTH_LIMIT) return 'attention';
  if (a.people && a.people.ever > 0 && a.people.inFlow === 0) return 'finished';
  return 'working';
}

export interface ListOptions { limit?: number; offset?: number; q?: string; state?: ListState | null; hideArchived?: boolean }

const likeOf = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * The Agents list: agents joined to their stored summaries in ONE query. A missing, never-computed, too-old, overdue-dirty or
 * out-of-date summary (the agent was edited after it, or its status or zone differ) is recomputed on the spot for just those agents
 * and stored, so the list is never wrong, only occasionally slower. `state` is the derived state the web shows, applied after the
 * read-time numbers exist (agents per workspace are capped, so filtering the rows in memory is cheap); without it paging happens in SQL.
 */
export async function listAgentSummaries(db: ScopedDb, now: Date, policy: PolicyConfig, o: ListOptions = {}): Promise<{ agents: AgentOut[]; total: number; limit: number; offset: number }> {
  const limit = Math.min(Math.max(Math.floor(o.limit ?? LIST_DEFAULT_LIMIT) || LIST_DEFAULT_LIMIT, 1), LIST_MAX_LIMIT);
  const offset = Math.max(Math.floor(o.offset ?? 0) || 0, 0);
  const q = (o.q ?? '').trim().slice(0, 100);
  const params: unknown[] = [];
  let more = '';
  if (q) { params.push(likeOf(q)); more += ` AND (a.name ILIKE $${params.length} OR a.goal ILIKE $${params.length})`; }
  if (o.hideArchived) more += ` AND COALESCE((a.stop_rules->>'archived')::boolean, false) = false`;
  const inSql = !o.state;
  let paging = '';
  if (inSql) { params.push(limit, offset); paging = `LIMIT $${params.length - 1} OFFSET $${params.length}`; }
  const rows = await db.query<any>(
    `SELECT a.*, to_jsonb(s) AS summary, count(*) OVER () AS total_count,
            (s.dirty_at IS NOT NULL AND s.dirty_at < clock_timestamp() - make_interval(secs => ${DIRTY_OVERDUE_SECONDS})) AS overdue
       FROM agents a LEFT JOIN agent_summaries s ON s.workspace_id=a.workspace_id AND s.agent_id=a.id
      WHERE a.workspace_id=$WS${more} ORDER BY a.created_at, a.id ${paging}`, params);
  let total = rows.length ? Number(rows[0].total_count) : 0;
  if (!rows.length && inSql && offset > 0) total = Number((await db.query(`SELECT count(*)::int AS n FROM agents a WHERE a.workspace_id=$WS${more}`, params.slice(0, params.length - 2)))[0].n);

  const entries = rows.map((r) => ({ agent: rowToAgent(r), summary: r.summary ? summaryFromRow(r.summary) : null, overdue: !!r.overdue, updatedAt: new Date(r.updated_at).getTime() }));
  const oldest = now.getTime() - SUMMARY_MAX_AGE_MS;
  const stale = entries.filter((e) => !e.summary || e.overdue || new Date(e.summary.computedAt).getTime() < oldest || new Date(e.summary.computedAt).getTime() < e.updatedAt
    || e.summary.status !== e.agent.status || e.summary.tz !== e.agent.schedule.tz);
  if (stale.length) {
    const fresh = await refreshAgents(db, stale.map((e) => e.agent), now, policy);
    for (const e of stale) e.summary = fresh.get(e.agent.id) ?? e.summary;
  }
  let out = entries.filter((e) => e.summary).map((e) => renderAgent(e.agent, e.summary!, now));
  if (!inSql) {
    out = out.filter((a) => stateOf(a) === o.state);
    total = out.length;
    out = out.slice(offset, offset + limit);
  }
  return { agents: out, total, limit, offset };
}
