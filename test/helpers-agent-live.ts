// The PER-AGENT read model exactly as it was before unit 8.2 (about a dozen sequential queries per agent), kept here as the oracle the
// batch computation and the stored summaries are compared with. Do not "improve" it: its value is that it is independent.
import type { ScopedDb } from '../src/tenancy/scope.js';
import { nodeKindOf, scheduleLabel, startOfToday, templateOf, webKindOf, type StepRow } from '../src/agents/model.js';
import { localYmd } from '../src/ops/ui-api.js';
import { defaultPolicy, type PolicyConfig } from '../src/policy.js';
import { nextSendOf } from '../src/agents/schedule.js';
import { recentWarnings } from '../src/sending.js';
import { spendOf, type AgentRow, type FlowNodeOut } from '../src/agents/store.js';
import { health } from '../src/agents/summaries.js';

const dayKey = (d: Date, tz: string) => localYmd(d, tz).join('-');
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}...` : s);

export async function agentOutLive(db: ScopedDb, a: AgentRow, steps: StepRow[], now: Date, policy: PolicyConfig = defaultPolicy) {
  const tz = a.schedule.tz;
  const today = startOfToday(now, tz);
  const from14 = new Date(today.getTime() - 13 * 86_400_000 - 12 * 3600e3);
  const tag = `agent:${a.id}`;
  const sent = await db.query<{ ts: string; lead_id: string }>(
    `SELECT ts, lead_id FROM events WHERE workspace_id=$WS AND kind IN ('message_sent','call_placed') AND payload->>'tag'=$1 AND ts >= $2::timestamptz`, [tag, from14.toISOString()]);
  const replies = await db.query<{ ts: string; lead_id: string }>(
    `SELECT e.ts, e.lead_id FROM events e JOIN agent_enrollments n ON n.workspace_id=e.workspace_id AND n.lead_id=e.lead_id AND n.agent_id=$1
      WHERE e.workspace_id=$WS AND e.kind='message_received' AND e.ts >= n.enrolled_at AND e.ts >= $2::timestamptz`, [a.id, from14.toISOString()]);
  const days: string[] = [];
  for (let i = 13; i >= 0; i--) days.push(dayKey(new Date(today.getTime() - i * 86_400_000 + 12 * 3600e3), tz));
  const bucket = (rows: { ts: string; lead_id: string }[]) => {
    const per = days.map(() => new Set<string>());
    for (const r of rows) { const i = days.indexOf(dayKey(new Date(r.ts), tz)); if (i >= 0) per[i]!.add(r.lead_id); }
    return per.map((s) => s.size);
  };
  const contacted = bucket(sent); const replied = bucket(replies);
  const weekStart = new Date(today.getTime() - 6 * 86_400_000);
  const book = await db.query<{ created_at: string }>(
    `SELECT b.created_at FROM bookings b JOIN agent_enrollments n ON n.workspace_id=b.workspace_id AND n.lead_id=b.lead_id AND n.agent_id=$1 WHERE b.workspace_id=$WS AND b.created_at >= $2::timestamptz`,
    [a.id, weekStart.toISOString()]);
  const meetingsToday = book.filter((b) => new Date(b.created_at) >= today).length;
  const spend = await spendOf(db, a, now);
  const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
  const errors = Number((await db.query(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='error' AND ts >= $2::timestamptz AND (payload->>'agentId'=$1 OR payload->'action'->>'tag'=$3)`, [a.id, dayAgo, tag]))[0].n);
  const held = Number((await db.query(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='policy_block' AND ts >= $2::timestamptz AND (payload->>'agentId'=$1 OR payload->'action'->>'tag'=$3)`, [a.id, dayAgo, tag]))[0].n);
  const counts = await db.query<{ current_step: number; state: string; waiting: number; n: number }>(
    `SELECT current_step, state, (pending_approval_id IS NOT NULL AND EXISTS (SELECT 1 FROM approvals p WHERE p.workspace_id=$WS AND p.id=agent_enrollments.pending_approval_id AND p.status='pending'))::int AS waiting, count(*)::int AS n
       FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1 GROUP BY current_step, state, 3`, [a.id]);
  const tpl = templateOf(a.template);
  const total = counts.reduce((s, c) => s + c.n, 0);
  const flow: FlowNodeOut[] = [{ id: 'n1', label: tpl.flowLabels.trigger, kind: 'trigger', count: total, needsOwner: 0 }];
  steps.forEach((s, i) => {
    const here = counts.filter((c) => c.state === 'active' && c.current_step === i);
    flow.push({ id: `n${i + 2}`, label: clip(s.body, 40), kind: nodeKindOf(s.kind), count: here.reduce((x, c) => x + c.n, 0), needsOwner: here.filter((c) => c.waiting).reduce((x, c) => x + c.n, 0) });
  });
  flow.push({ id: `n${steps.length + 2}`, label: tpl.flowLabels.end, kind: 'end', count: counts.filter((c) => c.state !== 'active').reduce((x, c) => x + c.n, 0), needsOwner: 0 });
  const lastSend = (await db.query<{ ts: string }>(`SELECT ts FROM events WHERE workspace_id=$WS AND kind IN ('message_sent','call_placed') AND payload->>'tag'=$1 ORDER BY ts DESC, id DESC LIMIT 1`, [tag]))[0]?.ts;
  const peopleActive = counts.filter((c) => c.state === 'active').reduce((x, c) => x + c.n, 0);
  const budgetHit = a.budgetInr > 0 ? spend.today >= a.budgetInr : false;
  return {
    archived: !!a.stopRules.archived, people: { inFlow: peopleActive, ever: total }, lastSendAt: lastSend ? new Date(lastSend).toISOString() : null,
    id: a.id, name: a.name, template: a.template, status: a.status, autonomy: a.autonomy, goal: a.goal, schedule: scheduleLabel(a.schedule), channels: a.channels, allowedTools: a.allowedTools,
    budget: { usedInr: spend.today, limitInr: a.budgetInr, period: 'day' as const },
    today: { contacted: contacted[13]!, replied: replied[13]!, meetings: meetingsToday },
    steps: steps.map((s) => ({ id: s.stepId, text: s.body, ...(webKindOf(s) ? { kind: webKindOf(s) } : {}), ...(s.timing ? { timing: s.timing } : {}), delayMinutes: s.delayMinutes })),
    flow,
    window: { days: a.schedule.days, from: a.schedule.from, to: a.schedule.to },
    stopRules: a.stopRules, pacing: { maxPerPersonPerDay: a.stopRules.pacing?.maxPerPersonPerDay ?? null }, createdAt: a.createdAt, daily: { contacted, replied },
    meetingsThisWeek: book.length, spend7dInr: spend.last7, health: health(a.status, errors, held, budgetHit),
    next: a.status === 'running' ? await nextSendOf(db, a.id, steps, now, { ...policy, tz }) : null,
    warnings: await recentWarnings(db, db.workspaceId, now, { agentId: a.id }),
  };
}
