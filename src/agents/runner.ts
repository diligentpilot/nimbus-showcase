import { trialStep } from '../missions/changes.js';
import { replyHold } from '../replies/queue.js';
import { settleAll } from '../missions/store.js';
import type { Engine } from '../engine.js';
import { withStop } from '../inbound.js';
import { isSuppressed } from '../policy.js';
import { DEFAULT_WORKSPACE } from '../tenancy/scope.js';
import { SendPacer, planPacingOf } from './pacing.js';
import type { Action, Channel, Lead } from '../types.js';
import {
  COST_INR, WEB_OF_CHANNEL, enrichmentForTemplate, nextWindowOpen, renderTemplate, startOfTomorrow, templateOf, windowOpen,
  type StepRow,
} from './model.js';
import { getResolvedFacts, readEnrichmentSettings } from '../enrichment/index.js';
import { getAgent, getSteps, listAgents, spendOf, type AgentRow } from './store.js';
import type { DueCall, VoiceRunCtx } from '../voice/delivery.js';

/**
 * The step runner. Plain code, no model deciding control flow: on each tick, for one workspace's engine, it
 *  1. enrolls new leads into running agents that take new leads,
 *  2. stops enrollments whose person booked, opted out or replied (per the agent's stop rules),
 *  3. runs every due step through the engine's policy gate (`Engine.agentSend`): opt-out, caps, quiet hours, approvals. "Asks first"
 *     queues an approval, "acts alone" sends (dry-run adapters in test mode),
 *  4. schedules the next step after its delay.
 * A model is only used by the engine's writer to word a message from the step's instruction, and only when one is configured.
 * Callers (the runtime tick) skip paused workspaces; the runner also ignores agents that are not `running`.
 */

const MAX_ENROLL_PER_TICK = 200;
const MAX_STEPS_PER_TICK = 200;
const MAX_ATTEMPTS = 3;
const RETRY_MINUTES = 30;

export interface RunResult { enrolled: number; ran: number; stopped: number; finished: number }
type StopReason = 'booked' | 'opted_out' | 'replied' | 'manual' | 'budget' | 'declined';

interface Enrollment {
  agent_id: string; lead_id: string; current_step: number; state: string; next_run_at: string | null; attempts: number;
  pending_approval_id: string | number | null; enrolled_at: string; last_step_at: string | null;
  /** A voice step queued with the calling service: the enrollment waits for its outcome (webhook) or until awaiting_until. */
  awaiting_attempt?: string | null; awaiting_until?: string | null;
}

const chain = new WeakMap<Engine, Promise<unknown>>();

/** One pass for the engine's workspace. Passes for the same engine never overlap (a slow pass delays the next, it does not race it). */
export function runAgents(engine: Engine, o: { rng?: () => number; /** Campaign delivery for voice steps (customer workspaces with a voice profile). Absent: voice steps go out one by one as before. */ voice?: VoiceRunCtx } = {}): Promise<RunResult> {
  const prev = chain.get(engine) ?? Promise.resolve();
  const run = prev.then(() => pass(engine, o.rng, o.voice), () => pass(engine, o.rng, o.voice));
  chain.set(engine, run.catch(() => undefined));
  return run;
}

async function pass(engine: Engine, rng?: () => number, voice?: VoiceRunCtx): Promise<RunResult> {
  const out: RunResult = { enrolled: 0, ran: 0, stopped: 0, finished: 0 };
  await settleAll(engine.sdb, engine.now()); // a mission that is over pauses its agent before anything else happens
  // keep Sarvam campaigns in step with the agents (paused / resumed / cancelled) before anything else
  if (voice && engine.workspaceId !== DEFAULT_WORKSPACE) { try { await voice.delivery.reconcile(engine); } catch (e) { console.error(`[voice] reconcile failed:`, String(e)); } }
  const agents = (await listAgents(engine.sdb));
  const live = agents.filter((a) => a.status === 'running');
  if (!live.length) return out;
  const steps = new Map<string, StepRow[]>();
  for (const a of live) steps.set(a.id, await getSteps(engine.sdb, a.id));
  out.enrolled = await enrollNew(engine, live, steps);
  let budget = MAX_STEPS_PER_TICK;
  // Plan-driven pacing and the account-level send queue apply to agents in every workspace except the legacy default one.
  const free = engine.workspaceId !== DEFAULT_WORKSPACE && (await engine.sendingMode()) === 'free';
  const pacer = engine.workspaceId === DEFAULT_WORKSPACE ? null : new SendPacer(engine, rng, { mode: free ? 'free' : 'guarded', paceBursts: await engine.paceBursts() });
  for (const a of live) {
    try {
      const r = await runAgent(engine, a, steps.get(a.id)!, budget, pacer, engine.workspaceId === DEFAULT_WORKSPACE ? undefined : voice);
      out.ran += r.ran; out.stopped += r.stopped; out.finished += r.finished; budget -= r.ran;
    } catch (e) {
      console.error(`[agents] agent ${a.id} failed:`, String(e));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------- enrolling

function canReach(lead: Lead, agent: AgentRow): boolean {
  return agent.channels.some((c) => (c === 'email' ? !!lead.email : !!lead.phone));
}

async function enrollNew(engine: Engine, agents: AgentRow[], steps: Map<string, StepRow[]>): Promise<number> {
  const takers = agents.filter((a) => templateOf(a.template).autoEnroll && !a.stopRules.mission && !a.stopRules.onlyLeads?.length && (steps.get(a.id)?.length ?? 0) > 0 && a.budgetInr > 0);
  if (!takers.length) return 0;
  const rows = await engine.sdb.query(
    `SELECT l.* FROM leads l
      WHERE l.workspace_id=$WS AND l.status='NEW' AND coalesce(l.attrs->>'agent_id','')='' AND coalesce(l.attrs->>'inbound','')<>'true'
        AND NOT EXISTS (SELECT 1 FROM agent_enrollments e WHERE e.workspace_id=$WS AND e.lead_id=l.id)
      ORDER BY l.created_at, l.id LIMIT ${MAX_ENROLL_PER_TICK}`);
  const now = engine.now();
  let n = 0;
  for (const r of rows) {
    const lead = await engine.getLead(r.id);
    if (!lead) continue;
    const agent = takers.find((a) => canReach(lead, a));
    if (!agent) continue; // nobody can contact this person; it stays as it is
    const first = steps.get(agent.id)![0]!;
    const at = new Date(nextWindowOpen(agent.schedule, now).getTime() + first.delayMinutes * 60_000);
    await engine.sdb.query(
      `INSERT INTO agent_enrollments (workspace_id, agent_id, lead_id, current_step, state, next_run_at, enrolled_at, updated_at) VALUES ($WS,$1,$2,0,'active',$3::timestamptz,$4::timestamptz,$4::timestamptz)
       ON CONFLICT DO NOTHING`,
      [agent.id, lead.id, at.toISOString(), now.toISOString()]);
    await engine.sdb.query(`UPDATE leads SET attrs = attrs || jsonb_build_object('agent_id',$2::text,'agent_name',$3::text) WHERE workspace_id=$WS AND id=$1`, [lead.id, agent.id, agent.name]);
    await engine.cancelWakeups(lead.id); // the strategist must not also work this lead
    await engine.log(lead.id, 'note', null, 'system', { text: `${agent.name} started working on this person.`, agentEvent: 'enrolled', agentId: agent.id, agentName: agent.name });
    n++;
  }
  return n;
}

export interface EnrollResult { enrolled: number; skipped: { leadId: string; name: string; reason: string }[]; notes: string[] }

/**
 * Enroll named people into a (just launched) agent: the first step is due after the sending window opens plus its delay.
 * People are free to be in several agents: being in another ACTIVE agent never blocks an enrollment, it only produces a heads-up in
 * `notes` so the owner is told. Only "already in THIS agent" (or a missing person or no steps) skips someone, always with a reason.
 */
export async function enrollLeadsDetailed(engine: Engine, agent: AgentRow, steps: StepRow[], leadIds: string[]): Promise<EnrollResult> {
  const out: EnrollResult = { enrolled: 0, skipped: [], notes: [] };
  const first = steps[0];
  if (!first) { for (const id of leadIds) out.skipped.push({ leadId: id, name: 'This person', reason: 'the agent has no steps' }); return out; }
  const now = engine.now();
  for (const id of leadIds) {
    const lead = await engine.getLead(id);
    if (!lead) { out.skipped.push({ leadId: id, name: 'This person', reason: 'person not found in this workspace' }); continue; }
    const busy = await engine.sdb.query(
      `SELECT e.agent_id, a.name FROM agent_enrollments e JOIN agents a ON a.workspace_id=e.workspace_id AND a.id=e.agent_id WHERE e.workspace_id=$WS AND e.lead_id=$1 AND e.state='active' LIMIT 1`, [lead.id]);
    if (busy[0] && busy[0].agent_id === agent.id) { out.skipped.push({ leadId: lead.id, name: lead.name, reason: 'already in this agent' }); continue; }
    if (busy[0]) out.notes.push(`${lead.name} is also in the agent "${busy[0].name}", so they may get messages from both.`);
    const at = new Date(nextWindowOpen(agent.schedule, now).getTime() + first.delayMinutes * 60_000);
    const r = await engine.sdb.query(
      `INSERT INTO agent_enrollments (workspace_id, agent_id, lead_id, current_step, state, next_run_at, enrolled_at, updated_at) VALUES ($WS,$1,$2,0,'active',$3::timestamptz,$4::timestamptz,$4::timestamptz)
       ON CONFLICT DO NOTHING RETURNING lead_id`,
      [agent.id, lead.id, at.toISOString(), now.toISOString()]);
    if (!r.length) { out.skipped.push({ leadId: lead.id, name: lead.name, reason: 'already in this agent' }); continue; }
    await engine.sdb.query(`UPDATE leads SET attrs = attrs || jsonb_build_object('agent_id',$2::text,'agent_name',$3::text) WHERE workspace_id=$WS AND id=$1`, [lead.id, agent.id, agent.name]);
    await engine.cancelWakeups(lead.id);
    await engine.log(lead.id, 'note', null, 'system', { text: `${agent.name} started working on this person.`, agentEvent: 'enrolled', agentId: agent.id, agentName: agent.name });
    out.enrolled++;
  }
  return out;
}

/** Count-only wrapper kept for existing callers. */
export async function enrollLeads(engine: Engine, agent: AgentRow, steps: StepRow[], leadIds: string[]): Promise<number> {
  return (await enrollLeadsDetailed(engine, agent, steps, leadIds)).enrolled;
}

// ---------------------------------------------------------------------------------------------------------------- running

async function runAgent(engine: Engine, agent: AgentRow, steps: StepRow[], budget: number, pacer: SendPacer | null, voice?: VoiceRunCtx): Promise<{ ran: number; stopped: number; finished: number }> {
  const res = { ran: 0, stopped: 0, finished: 0 };
  // Voice steps of a customer workspace with a voice profile are collected here and queued as ONE cohort in the agent's campaign after the loop.
  const vprofile = voice && steps.some((s) => s.kind === 'call') ? await voice.delivery.profileFor(engine.workspaceId, agent) : null;
  const batch: DueCall[] | null = vprofile ? [] : null;
  const enrOf = new Map<string, Enrollment>();
  const rows = await engine.sdb.query<Enrollment>(
    `SELECT * FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1 AND state='active' ORDER BY next_run_at NULLS LAST, lead_id LIMIT 1000`, [agent.id]);
  if (!rows.length) return res;
  const now = () => engine.now();
  let spent = (await spendOf(engine.sdb, agent, now())).today;

  for (const enr of rows) {
    const lead = await engine.getLead(enr.lead_id);
    if (!lead) { await finish(engine, agent, enr, 'stopped', 'manual', 'The person no longer exists.'); res.stopped++; continue; }

    const stop = await stopReason(engine, agent, enr, lead);
    if (stop) {
      if (stop === 'done') { await finish(engine, agent, enr, 'done', null, 'The person is already closed out.'); res.finished++; }
      else { await finish(engine, agent, enr, 'stopped', stop, stopText(stop)); res.stopped++; }
      continue;
    }
    if (await engine.hasOpenHandoff(lead.id)) continue; // a person has this conversation: the sequence waits until they hand it back
    if (await replyHold(engine, lead.id)) continue; // they are in a conversation with a reply agent

    if (enr.awaiting_attempt) {
      // a call is queued with the calling service: the webhook completes the step; if none arrives, move on after the max wait (counted from then)
      const until = enr.awaiting_until ? new Date(enr.awaiting_until) : null;
      if (until && until.getTime() <= now().getTime()) {
        await engine.log(lead.id, 'note', 'voice', 'system', { text: `${agent.name}: no result for the call arrived in time, so it moves on.`, agentEvent: 'call_timeout', agentId: agent.id, agentName: agent.name });
        if (await advance(engine, agent, enr, steps, until)) res.finished++;
      }
      continue;
    }

    if (enr.pending_approval_id !== null) {
      const ap = (await engine.sdb.query(`SELECT status FROM approvals WHERE workspace_id=$WS AND id=$1`, [enr.pending_approval_id]))[0];
      if (ap?.status === 'pending') continue; // still waiting for the owner
      await engine.log(lead.id, 'note', null, 'system', { text: `${ap?.status === 'approved' ? 'The owner approved' : 'The owner did not approve'} the ${agent.name} message.`, agentEvent: 'approval', agentId: agent.id, agentName: agent.name });
      if (await advance(engine, agent, enr, steps)) res.finished++;
      continue;
    }

    if (!enr.next_run_at || new Date(enr.next_run_at).getTime() > now().getTime()) continue;
    if (res.ran >= budget) break;
    const step = steps[enr.current_step];
    if (!step) { await finish(engine, agent, enr, 'done', null, 'All steps are done.'); res.finished++; continue; }

    res.ran++;
    try {
      enrOf.set(lead.id, enr);
      const r = await runStep(engine, agent, enr, lead, step, steps, spent, pacer, batch);
      spent += r.spent;
      if (r.finished) res.finished++;
    } catch (e) {
      await engine.log(lead.id, 'error', null, 'system', { where: 'agent_step', error: String(e), agentId: agent.id, step: step.position });
      await setNext(engine, agent, enr, new Date(now().getTime() + RETRY_MINUTES * 60_000), enr.attempts + 1);
    }
  }
  if (batch?.length && voice && vprofile) {
    try {
      for (const r of await voice.delivery.queue(engine, agent, vprofile, batch, voice.wsEnv)) {
        const enr = enrOf.get(r.leadId)!;
        const channel: Channel = 'voice';
        if (r.kind === 'skip') {
          await engine.log(r.leadId, 'note', channel, 'system', { text: `${agent.name} skipped a call: ${r.reason}.`, agentEvent: 'skipped', agentId: agent.id, agentName: agent.name });
          if (await advance(engine, agent, enr, steps)) res.finished++;
        } else if (r.kind === 'defer') {
          await engine.log(r.leadId, 'note', channel, 'system', { text: `${agent.name} is holding a call: ${r.reason}. It will try again later.`, agentEvent: 'held', agentId: agent.id, agentName: agent.name });
          await setNext(engine, agent, enr, new Date(now().getTime() + 60 * 60_000), enr.attempts);
        } else if (r.kind === 'failed') {
          if (enr.attempts + 1 >= MAX_ATTEMPTS) {
            await engine.log(r.leadId, 'note', channel, 'system', { text: `${agent.name} gave up on a call after it could not be queued.`, agentEvent: 'skipped', agentId: agent.id, agentName: agent.name });
            if (await advance(engine, agent, enr, steps)) res.finished++;
          } else await setNext(engine, agent, enr, new Date(now().getTime() + RETRY_MINUTES * 60_000), enr.attempts + 1);
        }
      }
    } catch (e) {
      console.error(`[voice] agent ${agent.id} cohort failed:`, String(e));
      for (const c of batch) { const enr = enrOf.get(c.leadId); if (enr) await setNext(engine, agent, enr, new Date(now().getTime() + RETRY_MINUTES * 60_000), enr.attempts); }
    }
  }
  return res;
}

export interface VoiceOutcomeInfo { outcome: string; answered: boolean; spoke: boolean }

/**
 * The calling service reported the final outcome of a queued voice step (webhook): the step is done. Stop rules first (opt-out, booked, and a
 * conversation when the agent stops on replies), otherwise the next step's delay counts from NOW (the outcome), not from when the call was queued.
 * Does nothing when the enrollment is not waiting for exactly this attempt (already timed out, stopped, or a one-off call).
 */
export async function completeVoiceStep(engine: Engine, at: { attemptRef: string; agentId: string; leadId: string; stepPosition: number }, info: VoiceOutcomeInfo): Promise<'advanced' | 'finished' | 'stopped' | 'no_enrollment'> {
  const agent = await getAgent(engine.sdb, at.agentId);
  if (!agent) return 'no_enrollment';
  const enr = (await engine.sdb.query<Enrollment>(`SELECT * FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2`, [at.agentId, at.leadId]))[0];
  if (!enr || enr.state !== 'active' || enr.awaiting_attempt !== at.attemptRef) return 'no_enrollment';
  const steps = await getSteps(engine.sdb, at.agentId);
  const lead = await engine.getLead(at.leadId);
  if (!lead) { await finish(engine, agent, enr, 'stopped', 'manual', 'The person no longer exists.'); return 'stopped'; }
  const stop = await stopReason(engine, agent, enr, lead);
  if (stop && stop !== 'done') { await finish(engine, agent, enr, 'stopped', stop, stopText(stop)); return 'stopped'; }
  if (stop === 'done') { await finish(engine, agent, enr, 'done', null, 'The person is already closed out.'); return 'finished'; }
  if (agent.stopRules.replied && info.answered && info.spoke) { await finish(engine, agent, enr, 'stopped', 'replied', stopText('replied')); return 'stopped'; }
  const words: Record<string, string> = { answered: 'was answered', no_answer: 'was not answered', voicemail: 'went to voicemail', busy: 'found the line busy', failed: 'could not connect' };
  await engine.log(lead.id, 'note', 'voice', 'system', { text: `${agent.name}: the call ${words[info.outcome] ?? 'ended'}.`, agentEvent: 'call_done', outcome: info.outcome, agentId: agent.id, agentName: agent.name });
  return (await advance(engine, agent, enr, steps)) ? 'finished' : 'advanced';
}

function stopText(r: StopReason): string {
  return r === 'booked' ? 'They booked a meeting.' : r === 'opted_out' ? 'They opted out.' : r === 'replied' ? 'They replied.' : r === 'declined' ? 'They said they are not interested.' : r === 'budget' ? 'The daily budget ran out.' : 'Stopped by hand.';
}

/** Why this person's sequence must end now (checked before every step, and for every waiting enrollment each tick). */
async function stopReason(engine: Engine, agent: AgentRow, enr: Enrollment, lead: Lead): Promise<StopReason | 'done' | null> {
  if ((lead.status === 'DNC' || (await isSuppressed(engine.sdb, lead))) && (await engine.honorOptOuts())) return 'opted_out'; // honoured unless the owner turned that off (honorOptOuts)
  if (lead.status === 'BOOKED' && agent.stopRules.booked) return 'booked';
  if (lead.status === 'COMPLETED') return 'done';
  if (agent.stopRules.mission) {
    const no = await engine.sdb.query(`SELECT 1 FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='call_ended' AND payload->>'agentId'=$2 AND payload->'variables'->>'interest'='not_interested' AND ts >= $3::timestamptz LIMIT 1`, [lead.id, agent.id, new Date(enr.enrolled_at).toISOString()]);
    if (no.length) return 'declined';
  }
  if (agent.stopRules.replied) {
    const r = await engine.sdb.query(`SELECT 1 FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received' AND ts >= $2::timestamptz LIMIT 1`, [lead.id, new Date(enr.enrolled_at).toISOString()]);
    if (r.length) return 'replied';
  }
  return null;
}

async function finish(engine: Engine, agent: AgentRow, enr: Enrollment, state: 'done' | 'stopped', reason: StopReason | null, text: string) {
  const now = engine.now().toISOString();
  await engine.sdb.query(
    `UPDATE agent_enrollments SET state=$3, stop_reason=$4, next_run_at=NULL, pending_approval_id=NULL, awaiting_attempt=NULL, awaiting_until=NULL, updated_at=$5::timestamptz WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2`,
    [agent.id, enr.lead_id, state, reason, now]);
  if (enr.pending_approval_id !== null) {
    await engine.sdb.query(`UPDATE approvals SET status='rejected', decided_at=$2::timestamptz WHERE workspace_id=$WS AND id=$1 AND status='pending'`, [enr.pending_approval_id, now]);
  }
  await engine.log(enr.lead_id, 'note', null, 'system', {
    text: state === 'done' ? `${agent.name} finished its steps for this person.` : `${agent.name} stopped: ${text}`,
    agentEvent: state === 'done' ? 'finished' : 'stopped', ...(reason ? { reason } : {}), agentId: agent.id, agentName: agent.name,
  });
}

async function setNext(engine: Engine, agent: AgentRow, enr: Enrollment, at: Date, attempts: number) {
  await engine.sdb.query(
    `UPDATE agent_enrollments SET next_run_at=$3::timestamptz, attempts=$4, updated_at=$5::timestamptz WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2`,
    [agent.id, enr.lead_id, at.toISOString(), attempts, engine.now().toISOString()]);
}

/** Moves to the next step (its delay counts from now, or from `from`: a voice step that timed out counts from its max wait) or finishes. Returns true when the enrollment finished. */
async function advance(engine: Engine, agent: AgentRow, enr: Enrollment, steps: StepRow[], from?: Date): Promise<boolean> {
  const next = enr.current_step + 1;
  if (next >= steps.length) { await finish(engine, agent, enr, 'done', null, 'All steps are done.'); return true; }
  const now = engine.now();
  const base = from ?? now;
  await engine.sdb.query(
    `UPDATE agent_enrollments SET current_step=$3, next_run_at=$4::timestamptz, attempts=0, pending_approval_id=NULL, awaiting_attempt=NULL, awaiting_until=NULL, last_step_at=$5::timestamptz, updated_at=$5::timestamptz WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2`,
    [agent.id, enr.lead_id, next, new Date(base.getTime() + steps[next]!.delayMinutes * 60_000).toISOString(), now.toISOString()]);
  return false;
}

async function runStep(engine: Engine, agent: AgentRow, enr: Enrollment, lead: Lead, step: StepRow, steps: StepRow[], spentToday: number, pacer: SendPacer | null, voiceBatch: DueCall[] | null): Promise<{ spent: number; finished: boolean }> {
  const now = engine.now();
  const none = { spent: 0, finished: false };

  if (step.kind === 'wait') return { ...none, finished: await advance(engine, agent, enr, steps) };

  if (step.kind === 'condition') {
    // "ask me what to do": if the person has not answered since the last step, a person is asked (a handoff pauses this sequence)
    const since = new Date(enr.last_step_at ?? enr.enrolled_at).toISOString();
    const replied = (await engine.sdb.query(`SELECT 1 FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received' AND ts >= $2::timestamptz LIMIT 1`, [lead.id, since])).length > 0;
    if (!replied) await engine.openHandoff(lead.id, `${agent.name}: ${step.body}`.slice(0, 300), `${agent.name} is asking you what to do next: ${step.body}`);
    return { ...none, finished: await advance(engine, agent, enr, steps) };
  }

  // outbound: the agent's schedule window first, then its daily budget, then the engine's own policy gate
  if (!windowOpen(agent.schedule, now)) { await setNext(engine, agent, enr, nextWindowOpen(agent.schedule, now), enr.attempts); return none; }
  const channel = step.channel as Channel;
  if (!agent.channels.includes(WEB_OF_CHANNEL[channel])) {
    await engine.log(lead.id, 'note', channel, 'system', { text: `${agent.name} skipped a step: it does not use ${channel === 'voice' ? 'calls' : channel}.`, agentEvent: 'skipped', agentId: agent.id, agentName: agent.name });
    return { ...none, finished: await advance(engine, agent, enr, steps) };
  }
  const cost = COST_INR[channel];
  if (agent.budgetInr <= 0 || spentToday + cost > agent.budgetInr + 1e-9) {
    const tomorrow = nextWindowOpen(agent.schedule, startOfTomorrow(now, agent.schedule.tz));
    await engine.log(lead.id, 'note', channel, 'system', { text: `${agent.name} held a message back: its daily budget is used up. It will continue tomorrow.`, agentEvent: 'budget', agentId: agent.id, agentName: agent.name });
    await setNext(engine, agent, enr, tomorrow, enr.attempts);
    return none;
  }

  // A voice step with a voice profile is not dialled here: it joins this pass's cohort for the agent's Sarvam campaign (queued after the loop).
  if (step.kind === 'call' && voiceBatch) { voiceBatch.push({ leadId: lead.id, lead, step }); return { spent: cost, finished: false }; }

  // Account-level send queue: when many people are due at once, sends go out at the channel's safe rate with jitter and the excess waits for
  // the next contact window, in order. Every deferral is logged with its reason and real time (nothing is hidden or dropped).
  if (pacer && (channel === 'whatsapp' || channel === 'email')) {
    const d = await pacer.admit(channel, agent.schedule);
    if (!d.go) {
      // free mode: a burst spaced a few seconds apart is routine, not news, so it is not logged as a hold
      if (!(d.kind === 'spacing' && (await engine.sendingMode()) === 'free')) await engine.log(lead.id, 'policy_block', channel, 'system', { reason: d.reason, pacing: d.kind, retryAt: d.at.toISOString(), agentId: agent.id, agentName: agent.name, step: step.position, stepId: step.stepId });
      await setNext(engine, agent, enr, d.at, enr.attempts);
      return none;
    }
  }

  const tag = `agent:${agent.id}`;
  // a mission may be trying new words for this message on some of its people
  const trial = agent.stopRules.mission && step.kind !== 'call' ? await trialStep(engine.sdb, agent.stopRules.mission, step, now) : null;
  if (trial) step = trial.step;
  const extra = { agentId: agent.id, agentName: agent.name, step: step.position, stepId: step.stepId, ...(trial?.extra ?? {}) };
  let action: Action;
  if (step.kind === 'call') action = { type: 'place_call', objective: step.body, tag };
  else {
    const firstOnChannel = Number((await engine.sdb.query(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND lead_id=$1 AND channel=$2 AND kind='message_sent'`, [lead.id, channel]))[0].n) === 0;
    let tplEnrich = enrichmentForTemplate({ city: lead.attrs?.city });
    try {
      const es = await readEnrichmentSettings(engine.sdb, engine.workspaceId);
      const resolved = await getResolvedFacts(engine.sdb, lead.id, { now, minConfidence: es.confidenceThreshold });
      tplEnrich = enrichmentForTemplate({ city: lead.attrs?.city }, resolved);
    } catch { /* fallback to lead.attrs.city */ }
    let body = renderTemplate(step.body, lead, tplEnrich);
    if (firstOnChannel) body = withStop(body); // the opt-out footer, on its own line, one helper for every channel
    action = { type: 'send_message', channel: channel as 'email' | 'whatsapp', intent: step.body, body, ...(channel === 'email' ? { subject: step.subject ? renderTemplate(step.subject, lead, tplEnrich) : `A note for ${lead.name.split(/\s+/)[0] || 'you'}` } : {}), tag };
  }

  const sendKey = `agent:${agent.id}:${lead.id}:${step.stepId}:${new Date(enr.enrolled_at).toISOString()}`;
  const out = await engine.agentSend(lead, action as Extract<Action, { type: 'send_message' | 'place_call' }>, {
    forceApproval: agent.autonomy === 'asks_first',
    useWriter: engine.hasWriter(),
    extra,
    sendKey,
    ...(pacer ? { plan: planPacingOf(agent, steps) } : {}),
  });
  switch (out.result) {
    case 'sent':
      return { spent: cost, finished: await advance(engine, agent, enr, steps) };
    case 'unknown':
      return { spent: cost, finished: await advance(engine, agent, enr, steps) };
    case 'approval':
      await engine.sdb.query(
        `UPDATE agent_enrollments SET pending_approval_id=$3, next_run_at=NULL, updated_at=$4::timestamptz WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2`,
        [agent.id, lead.id, out.approvalId ?? null, now.toISOString()]);
      return none;
    case 'blocked': {
      const v = out.verdict!;
      if (v.retryAt) { await setNext(engine, agent, enr, new Date(Math.max(new Date(v.retryAt).getTime(), now.getTime() + 60_000)), enr.attempts); return none; }
      if (/DNC|suppression/i.test(v.reason)) { await finish(engine, agent, enr, 'stopped', 'opted_out', stopText('opted_out')); return { spent: 0, finished: false }; }
      if (/is BOOKED/.test(v.reason)) { await finish(engine, agent, enr, 'stopped', 'booked', stopText('booked')); return none; }
      if (/is COMPLETED/.test(v.reason)) { await finish(engine, agent, enr, 'done', null, 'The person is already closed out.'); return { spent: 0, finished: true }; }
      await engine.log(lead.id, 'note', channel, 'system', { text: `${agent.name} skipped a step: ${v.reason}.`, agentEvent: 'skipped', agentId: agent.id, agentName: agent.name });
      return { ...none, finished: await advance(engine, agent, enr, steps) };
    }
    case 'failed': {
      if (enr.attempts + 1 >= MAX_ATTEMPTS || out.retry === false) {
        await engine.log(lead.id, 'note', channel, 'system', { text: `${agent.name} gave up on a step after it failed to send.`, agentEvent: 'skipped', agentId: agent.id, agentName: agent.name });
        return { ...none, finished: await advance(engine, agent, enr, steps) };
      }
      await setNext(engine, agent, enr, new Date(now.getTime() + RETRY_MINUTES * 60_000), enr.attempts + 1);
      return none;
    }
  }
}
