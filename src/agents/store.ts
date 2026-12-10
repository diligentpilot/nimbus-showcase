import type { ScopedDb } from '../tenancy/scope.js';
import {
  COST_INR, DEFAULT_BUDGET_INR, DEFAULT_SCHEDULE, DEFAULT_STOP_RULES, toolsForChannels, WEB_CHANNELS, WEB_OF_CHANNEL, startOfToday, templateOf,
  type AgentStatus, type AgentTemplateId, type Autonomy, type Schedule, type StepRow, type StopRules, type WebChannel,
} from './model.js';
import type { Channel } from '../types.js';

// Persistence and read models for saved agents. Every statement carries $WS (the ScopedDb rejects anything else).

export interface AgentRow {
  id: string; name: string; template: AgentTemplateId; status: AgentStatus; autonomy: Autonomy; goal: string;
  schedule: Schedule; channels: WebChannel[]; allowedTools: string[]; stopRules: StopRules; budgetInr: number; createdAt: string; updatedAt: string;
}

const iso = (v: unknown) => new Date(v as any).toISOString();

export function rowToAgent(r: any): AgentRow {
  const ch = (Array.isArray(r.channels) ? r.channels : []).filter((c: unknown): c is WebChannel => (WEB_CHANNELS as readonly unknown[]).includes(c));
  return {
    id: r.id, name: r.name, template: r.template, status: r.status, autonomy: r.autonomy, goal: r.goal ?? '',
    schedule: { ...DEFAULT_SCHEDULE, ...(r.schedule ?? {}) }, channels: ch, allowedTools: Array.isArray(r.allowed_tools) ? r.allowed_tools.map(String) : [],
    stopRules: { ...DEFAULT_STOP_RULES, ...(r.stop_rules ?? {}) }, budgetInr: Number(r.budget_inr_per_day), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}

export function rowToStep(r: any): StepRow {
  return { stepId: r.step_id, position: Number(r.position), kind: r.kind, channel: r.channel ?? null, body: r.body ?? '', subject: r.subject ?? null, timing: r.timing ?? '', delayMinutes: Number(r.delay_minutes) };
}

export { toolsForChannels as toolsFor }; // a plain re-export: safe when modules import each other

export async function listAgents(db: ScopedDb): Promise<AgentRow[]> {
  return (await db.query(`SELECT * FROM agents WHERE workspace_id=$WS ORDER BY created_at, id`)).map(rowToAgent);
}
export async function getAgent(db: ScopedDb, id: string): Promise<AgentRow | null> {
  const r = await db.query(`SELECT * FROM agents WHERE workspace_id=$WS AND id=$1`, [id]);
  return r[0] ? rowToAgent(r[0]) : null;
}
export async function getSteps(db: ScopedDb, agentId: string): Promise<StepRow[]> {
  return (await db.query(`SELECT * FROM agent_steps WHERE workspace_id=$WS AND agent_id=$1 ORDER BY position`, [agentId])).map(rowToStep);
}

export async function insertAgent(db: ScopedDb, a: Omit<AgentRow, 'createdAt' | 'updatedAt'>, steps: StepRow[], now: Date): Promise<void> {
  await db.query(
    `INSERT INTO agents (workspace_id, id, name, template, status, autonomy, goal, schedule, channels, allowed_tools, stop_rules, budget_inr_per_day, created_at, updated_at, started_at)
     VALUES ($WS,$1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11,$12::timestamptz,$12::timestamptz, CASE WHEN $4::text='running' THEN $12::timestamptz END)`,
    [a.id, a.name, a.template, a.status, a.autonomy, a.goal, JSON.stringify(a.schedule), JSON.stringify(a.channels), JSON.stringify(a.allowedTools), JSON.stringify(a.stopRules), a.budgetInr, now.toISOString()],
  );
  await writeSteps(db, a.id, steps);
}

export async function writeSteps(db: ScopedDb, agentId: string, steps: StepRow[]): Promise<void> {
  await db.query(`DELETE FROM agent_steps WHERE workspace_id=$WS AND agent_id=$1`, [agentId]);
  for (const s of steps) {
    await db.query(
      `INSERT INTO agent_steps (workspace_id, agent_id, position, step_id, kind, channel, body, subject, timing, delay_minutes) VALUES ($WS,$1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [agentId, s.position, s.stepId, s.kind, s.channel, s.body, s.subject, s.timing, s.delayMinutes],
    );
  }
}

export async function saveAgent(db: ScopedDb, a: AgentRow, now: Date): Promise<void> {
  await db.query(
    `UPDATE agents SET name=$2, status=$3, autonomy=$4, goal=$5, schedule=$6::jsonb, channels=$7::jsonb, allowed_tools=$8::jsonb, stop_rules=$9::jsonb, budget_inr_per_day=$10, updated_at=$11::timestamptz,
      started_at = CASE WHEN status <> 'running' AND $3::text = 'running' THEN $11::timestamptz ELSE started_at END
      WHERE workspace_id=$WS AND id=$1`,
    [a.id, a.name, a.status, a.autonomy, a.goal, JSON.stringify(a.schedule), JSON.stringify(a.channels), JSON.stringify(a.allowedTools), JSON.stringify(a.stopRules), a.budgetInr, now.toISOString()],
  );
}

/** Removes the agent, its steps and enrollments, and the link on the people it worked with (their history stays). */
export async function deleteAgent(db: ScopedDb, id: string): Promise<void> {
  await db.query(`UPDATE leads SET attrs = attrs - 'agent_id' - 'agent_name' WHERE workspace_id=$WS AND attrs->>'agent_id' = $1`, [id]);
  await db.query(`DELETE FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1`, [id]);
  await db.query(`DELETE FROM agent_steps WHERE workspace_id=$WS AND agent_id=$1`, [id]);
  await db.query(`DELETE FROM agents WHERE workspace_id=$WS AND id=$1`, [id]);
}

// ---------------------------------------------------------------------------------------------------------------- read model

/** SQL that yields the owning agent id of an event (the step runner stamps `tag = agent:<id>` on everything it sends). */
const TAG = (a: string) => `'agent:' || ${a}`;

export interface Spend { today: number; last7: number }

/** Estimated rupees spent by the agent (messages and calls it sent), today in its timezone and over the last 7 days. */
export async function spendOf(db: ScopedDb, agent: Pick<AgentRow, 'id' | 'schedule'>, now: Date): Promise<Spend> {
  const today = startOfToday(now, agent.schedule.tz);
  const week = new Date(today.getTime() - 6 * 86_400_000);
  const rows = await db.query<{ channel: Channel; day: boolean; n: number }>(
    `SELECT channel, (ts >= $2::timestamptz) AS day, count(*)::int AS n FROM events
      WHERE workspace_id=$WS AND kind IN ('message_sent','call_placed') AND (payload->>'tag' = ${TAG('$1::text')} OR (jsonb_exists(payload, 'replyRunId') AND payload->>'agentId' = $1)) AND ts >= $3::timestamptz
      GROUP BY channel, (ts >= $2::timestamptz)`,
    [agent.id, today.toISOString(), week.toISOString()],
  );
  let t = 0; let w = 0;
  for (const r of rows) { const c = (COST_INR[r.channel] ?? 0) * r.n; w += c; if (r.day) t += c; }
  return { today: Math.round(t * 100) / 100, last7: Math.round(w * 100) / 100 };
}

export interface FlowNodeOut { id: string; label: string; count: number; needsOwner: number; kind: 'trigger' | 'message' | 'call' | 'wait' | 'condition' | 'end' }

/** The whole web `Agent` (config, steps, flow with counts, today's numbers, 14-day series, spend, health, next send), computed live. The batch read model lives in summaries.ts. */
export { agentOut, agentsOut } from './summaries.js';

export const defaultsFor = (template: AgentTemplateId) => {
  const t = templateOf(template);
  return { channels: t.channels, window: t.window, stopRules: t.stopRules, budget: DEFAULT_BUDGET_INR, autoEnroll: t.autoEnroll };
};
export { WEB_OF_CHANNEL };
