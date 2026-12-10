import type { Engine } from '../engine.js';
import { nextWindowOpen, type Schedule, type StepRow, type StopRules, type WebChannel, type Autonomy } from './model.js';
import { enrollLeadsDetailed, type EnrollResult } from './runner.js';
import { getSteps, saveAgent, writeSteps, type AgentRow } from './store.js';
import { WEB_OF_CHANNEL } from './model.js';
import { toolsFor } from './store.js';

// Editing an agent in place (unit 6.11). ONE function applies a change to a saved agent, for the real database AND for the preflight shadow
// world, so what preflight predicts is what the real edit does. Nothing here creates an agent: the agent keeps its id, its people and its history.
//  - steps already sent stay sent: finished people (done, stopped) are never touched
//  - people still in the flow keep their place (their step number) and continue under the new plan; their next send is recomputed from
//    the new delay and the new sending window. `restart` puts everyone back at step 1 (steps already sent will go again: the card says so).
//  - addLeadIds enrolls people (the same enrolment code as launch); removeLeadIds stops their enrolment ("manual").

export interface AgentPatch {
  name?: string; goal?: string; steps?: StepRow[]; schedule?: Schedule; autonomy?: Autonomy; budgetInr?: number;
  stopRules?: Partial<StopRules>; addLeadIds?: string[]; removeLeadIds?: string[]; restart?: boolean;
  /** Merge: move the active people of these (duplicate) agents into this one, keeping their place. People already in this agent are only stopped in the old one. */ moveFrom?: string[];
}
export interface EditOutcome { agent: AgentRow; steps: StepRow[]; added: EnrollResult | null; removed: number; rescheduled: number; restarted: number; finished: number; moved: number; alreadyThere: number }

const outboundChannels = (steps: StepRow[]): WebChannel[] => [...new Set(steps.flatMap((s) => (s.channel ? [WEB_OF_CHANNEL[s.channel]] : [])))];

/** The agent as it would be after the patch (no database access). */
export function patched(agent: AgentRow, steps: StepRow[], p: AgentPatch): { agent: AgentRow; steps: StepRow[] } {
  const nextSteps = p.steps ?? steps;
  const channels = p.steps ? ([...new Set([...agent.channels.filter((c) => !p.steps || outboundChannels(p.steps).includes(c)), ...outboundChannels(p.steps)])].slice(0, 3) as WebChannel[]) : agent.channels;
  const onlyLeads = agent.stopRules.onlyLeads ? [...new Set([...agent.stopRules.onlyLeads, ...(p.addLeadIds ?? [])])].filter((id) => !(p.removeLeadIds ?? []).includes(id)) : undefined;
  const stopRules: StopRules = { ...agent.stopRules, ...(p.stopRules ?? {}), optedOut: true, ...(onlyLeads ? { onlyLeads } : {}) };
  return {
    steps: nextSteps,
    agent: { ...agent, name: p.name ?? agent.name, goal: p.goal ?? agent.goal, schedule: p.schedule ?? agent.schedule, autonomy: p.autonomy ?? agent.autonomy, budgetInr: p.budgetInr ?? agent.budgetInr, channels, allowedTools: toolsFor(channels), stopRules },
  };
}

export async function applyAgentEdit(engine: Engine, agent: AgentRow, patch: AgentPatch, now: Date = engine.now()): Promise<EditOutcome> {
  const sdb = engine.sdb;
  const oldSteps = await getSteps(sdb, agent.id);
  const { agent: next, steps } = patched(agent, oldSteps, patch);
  await saveAgent(sdb, next, now);
  if (patch.steps) await writeSteps(sdb, agent.id, steps);
  if (patch.name && patch.name !== agent.name) await sdb.query(`UPDATE leads SET attrs = attrs || jsonb_build_object('agent_name',$2::text) WHERE workspace_id=$WS AND attrs->>'agent_id'=$1`, [agent.id, next.name]);

  const out: EditOutcome = { agent: next, steps, added: null, removed: 0, rescheduled: 0, restarted: 0, finished: 0, moved: 0, alreadyThere: 0 };
  const iso = (d: Date) => d.toISOString();
  for (const src of patch.moveFrom ?? []) {
    if (src === agent.id) continue;
    for (const m of await sdb.query<any>(`SELECT lead_id, current_step FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1 AND state='active'`, [src])) {
      if ((await sdb.query(`SELECT 1 FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2`, [agent.id, m.lead_id])).length) {
        await sdb.query(`UPDATE agent_enrollments SET state='stopped', stop_reason='manual', next_run_at=NULL, pending_approval_id=NULL, updated_at=$3::timestamptz WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2`, [src, m.lead_id, iso(now)]);
        out.alreadyThere++; continue;
      }
      await sdb.query(`UPDATE agent_enrollments SET agent_id=$1, updated_at=$4::timestamptz WHERE workspace_id=$WS AND agent_id=$2 AND lead_id=$3`, [agent.id, src, m.lead_id, iso(now)]);
      await sdb.query(`UPDATE leads SET attrs = attrs || jsonb_build_object('agent_id',$2::text,'agent_name',$3::text) WHERE workspace_id=$WS AND id=$1`, [m.lead_id, agent.id, next.name]);
      await engine.log(m.lead_id, 'note', null, 'system', { text: `${next.name} took over this person from another agent (merged).`, agentEvent: 'enrolled', agentId: agent.id, agentName: next.name });
      out.moved++;
      if (Number(m.current_step) >= steps.length) { await sdb.query(`UPDATE agent_enrollments SET state='done', next_run_at=NULL, updated_at=$3::timestamptz WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2`, [agent.id, m.lead_id, iso(now)]); out.finished++; }
    }
  }
  const rows = await sdb.query<any>(`SELECT * FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1 AND state='active'`, [agent.id]);
  for (const r of rows) {
    if ((patch.removeLeadIds ?? []).includes(r.lead_id)) {
      await sdb.query(`UPDATE agent_enrollments SET state='stopped', stop_reason='manual', next_run_at=NULL, pending_approval_id=NULL, updated_at=$3::timestamptz WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2`, [agent.id, r.lead_id, iso(now)]);
      await engine.log(r.lead_id, 'note', null, 'system', { text: `${next.name} was told to leave this person out.`, agentEvent: 'stopped', reason: 'manual', agentId: agent.id, agentName: next.name });
      out.removed++; continue;
    }
    if (r.pending_approval_id !== null && !patch.restart) continue; // an approval is waiting: it keeps its place
    const timingChanged = !!patch.steps || !!patch.schedule || !!patch.restart;
    if (!timingChanged) continue;
    let cur = patch.restart ? 0 : Number(r.current_step);
    if (cur >= steps.length) {
      await sdb.query(`UPDATE agent_enrollments SET state='done', next_run_at=NULL, pending_approval_id=NULL, updated_at=$3::timestamptz WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2`, [agent.id, r.lead_id, iso(now)]);
      out.finished++; continue;
    }
    const step = steps[cur]!;
    const base = patch.restart || (!r.last_step_at && cur === 0) ? now : new Date(r.last_step_at ?? r.enrolled_at);
    const due = new Date(Math.max(base.getTime() + step.delayMinutes * 60_000, now.getTime()));
    const at = nextWindowOpen(next.schedule, due);
    await sdb.query(`UPDATE agent_enrollments SET current_step=$3, next_run_at=$4::timestamptz, attempts=0, pending_approval_id=NULL, ${patch.restart ? 'last_step_at=NULL,' : ''} updated_at=$5::timestamptz WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2`, [agent.id, r.lead_id, cur, iso(at), iso(now)]);
    patch.restart ? out.restarted++ : out.rescheduled++;
  }
  if (patch.addLeadIds?.length) out.added = await enrollLeadsDetailed(engine, next, steps, patch.addLeadIds);
  return out;
}
