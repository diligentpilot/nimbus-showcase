import type { ScopedDb } from '../tenancy/scope.js';
import type { PolicyConfig } from '../policy.js';
import type { Channel } from '../types.js';
import { WEB_OF_CHANNEL, windowOpen, nextWindowOpen, scheduleLabel, type StepRow } from './model.js';
import { nextSendOf, whenWords } from './schedule.js';
import { spendOf, type AgentRow } from './store.js';

// "Why is this agent not sending?" (unit 6.11), answered from REAL data only: the agent row, its enrollments, the latest holds and errors, the
// channel state. It returns ranked causes (most likely first) and never a guess: a cause appears only when the data shows it. Nimbus must call
// this (or get_agent, which includes it) before answering any "why didn't it send / run / work" question.

export interface Cause { rank: number; code: string; text: string; evidence?: string }
export interface Diagnosis {
  agentId: string; name: string; status: string; peopleActive: number; peopleTotal: number; lastSendAt: string | null;
  causes: Cause[];
  /** True when nothing is stopping it: the next send is simply scheduled. */
  nothingWrong: boolean;
}

const D = 86_400_000;

export async function whyNotSending(db: ScopedDb, agent: AgentRow, steps: StepRow[], now: Date, o: { dryRun?: Record<Channel, boolean>; paused?: boolean; policy?: Pick<PolicyConfig, 'tz' | 'minHoursBetweenSameChannel' | 'maxTouchesPerDay' | 'maxTotalTouches' | 'whatsappMinGapSeconds' | 'whatsappMaxPerLead'> } = {}): Promise<Diagnosis> {
  if (agent.template === 'responder') return whyNotAnswering(db, agent, now, o);
  const tz = agent.schedule.tz;
  const enr = await db.query<any>(`SELECT state, stop_reason, current_step, next_run_at, pending_approval_id FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1`, [agent.id]);
  const active = enr.filter((e) => e.state === 'active');
  const last = (await db.query<any>(`SELECT ts FROM events WHERE workspace_id=$WS AND kind IN ('message_sent','call_placed') AND payload->>'tag'=$1 ORDER BY ts DESC, id DESC LIMIT 1`, [`agent:${agent.id}`]))[0];
  const causes: Omit<Cause, 'rank'>[] = [];
  const add = (code: string, text: string, evidence?: string) => causes.push({ code, text, ...(evidence ? { evidence } : {}) });

  if (agent.stopRules.archived) add('archived', 'This agent was archived, so it does not run.');
  else if (agent.status === 'paused') add('paused', 'The agent is paused, so it sends nothing until it is resumed.');
  else if (agent.status === 'draft') add('not_started', 'The agent was saved but never started.');
  if (o.paused) add('workspace_paused', 'Outreach is paused for your whole business, so nothing is sent.');

  if (!enr.length) {
    const only = agent.stopRules.onlyLeads?.length;
    add('nobody_enrolled', only ? 'Nobody is in this agent: the people it was made for were never added to it.' : 'Nobody is in this agent yet, so there is nobody to send to.', only ? `${only} named ${only === 1 ? 'person' : 'people'}, 0 enrolled` : '0 enrolled');
  } else if (!active.length) {
    const reasons = new Map<string, number>();
    for (const e of enr) reasons.set(e.state === 'done' ? 'finished all steps' : `stopped (${e.stop_reason ?? 'by hand'})`, (reasons.get(e.state === 'done' ? 'finished all steps' : `stopped (${e.stop_reason ?? 'by hand'})`) ?? 0) + 1);
    add('everyone_finished', `Everyone in this agent is done: ${[...reasons].map(([k, n]) => `${n} ${k}`).join(', ')}. There is nobody left to send to.`);
  } else {
    const approvals = active.filter((e) => e.pending_approval_id !== null).length;
    if (approvals) add('waiting_for_approval', `${approvals === 1 ? 'A message is' : `${approvals} messages are`} waiting for your approval before it can go out (this agent asks first).`);
    // the real holds and the next time
    const ns = await nextSendOf(db, agent.id, steps, now, { tz, minHoursBetweenSameChannel: o.policy?.minHoursBetweenSameChannel ?? 20, maxTouchesPerDay: o.policy?.maxTouchesPerDay ?? 2, maxTotalTouches: o.policy?.maxTotalTouches ?? 8, whatsappMinGapSeconds: o.policy?.whatsappMinGapSeconds ?? 60, whatsappMaxPerLead: o.policy?.whatsappMaxPerLead ?? 6 });
    for (const h of ns.holds.slice(0, 2)) add('held', h.text, h.rule ?? undefined);
    const due = active.filter((e) => e.next_run_at && e.pending_approval_id === null);
    const soonest = due.map((e) => new Date(e.next_run_at).getTime()).sort((a, b) => a - b)[0];
    if (agent.status === 'running' && !windowOpen(agent.schedule, now)) add('outside_window', `It is outside the agent's sending hours (${scheduleLabel(agent.schedule)}). The next window opens ${whenWords(nextWindowOpen(agent.schedule, now), now, tz)}.`);
    if (soonest && soonest > now.getTime() && !ns.holds.length) add('not_due_yet', `The next step is not due yet: it is scheduled for ${whenWords(new Date(soonest), now, tz)}.`, new Date(soonest).toISOString());
    // channel not connected, for the step the first waiting person is at
    const step = steps[Number(due[0]?.current_step ?? active[0]?.current_step ?? 0)];
    if (step?.channel && o.dryRun?.[step.channel]) add('channel_not_connected', `${step.channel === 'whatsapp' ? 'WhatsApp' : step.channel === 'email' ? 'Email' : 'Voice'} is not connected, so its steps cannot go out.`);
  }
  const dayAgo = new Date(now.getTime() - D).toISOString();
  const err = await db.query<any>(`SELECT payload->>'error' AS e, ts FROM events WHERE workspace_id=$WS AND kind='error' AND ts >= $2::timestamptz AND (payload->>'agentId'=$1 OR payload->'action'->>'tag'=$3) ORDER BY ts DESC LIMIT 1`, [agent.id, dayAgo, `agent:${agent.id}`]);
  if (err[0]) add('provider_error', 'A send failed in the last day, so the step was retried later.', String(err[0].e ?? '').slice(0, 120));
  const spend = await spendOf(db, agent, now);
  if (agent.budgetInr > 0 && spend.today >= agent.budgetInr) add('budget', `The agent's daily budget (${agent.budgetInr} rupees) is used up, so the rest waits until tomorrow.`);

  // rank: the causes that stop everything come first
  const order = ['archived', 'paused', 'not_started', 'workspace_paused', 'nobody_enrolled', 'everyone_finished', 'channel_not_connected', 'budget', 'waiting_for_approval', 'held', 'outside_window', 'provider_error', 'not_due_yet'];
  const ranked = causes.sort((a, b) => order.indexOf(a.code) - order.indexOf(b.code)).map((c, i) => ({ rank: i + 1, ...c }));
  const blocking = ranked.filter((c) => c.code !== 'not_due_yet' && c.code !== 'outside_window' && c.code !== 'provider_error');
  return { agentId: agent.id, name: agent.name, status: agent.stopRules.archived ? 'archived' : agent.status, peopleActive: active.length, peopleTotal: enr.length, lastSendAt: last ? new Date(last.ts).toISOString() : null, causes: ranked, nothingWrong: blocking.length === 0 };
}

/** The same question for a responder: why is nobody being answered? */
async function whyNotAnswering(db: ScopedDb, agent: AgentRow, now: Date, o: { dryRun?: Record<Channel, boolean>; paused?: boolean }): Promise<Diagnosis> {
  const causes: Omit<Cause, 'rank'>[] = [];
  const add = (code: string, text: string, evidence?: string) => causes.push({ code, text, ...(evidence ? { evidence } : {}) });
  if (agent.stopRules.archived) add('archived', 'This responder was archived, so it does not answer.');
  else if (agent.status === 'paused') add('paused', 'The responder is paused, so it answers nobody until it is resumed.');
  else if (agent.status === 'draft') add('not_started', 'The responder was saved but never started.');
  if (o.paused) add('workspace_paused', 'Outreach is paused for your whole business, so nothing is sent.');
  const off = agent.channels.filter((c) => c !== 'call' && o.dryRun?.[c]);
  if (off.length) add('channel_not_connected', `${off.map((c) => (c === 'whatsapp' ? 'WhatsApp' : 'Email')).join(' and ')} is not connected, so replies there cannot go out.`);
  const runs = (await db.query<{ people: number; waiting: number }>(
    `SELECT count(DISTINCT r.lead_id)::int AS people,
            count(DISTINCT r.lead_id) FILTER (WHERE EXISTS (SELECT 1 FROM handoffs h WHERE h.workspace_id=$WS AND h.lead_id=r.lead_id AND h.status='open'))::int AS waiting
       FROM reply_runs r JOIN reply_settings s ON s.workspace_id=r.workspace_id AND s.id=r.setting_id WHERE r.workspace_id=$WS AND s.agent_id=$1`, [agent.id]))[0]!;
  if (!Number(runs.people)) add('nobody_wrote', 'Nobody it covers has written in yet, so there has been nothing to answer.');
  if (Number(runs.waiting)) add('waiting_for_you', `${runs.waiting} ${Number(runs.waiting) === 1 ? 'conversation is' : 'conversations are'} waiting for you, and the responder stays quiet there until you hand it back.`);
  const err = await db.query<any>(`SELECT payload->>'error' AS e FROM events WHERE workspace_id=$WS AND kind='error' AND ts >= $2::timestamptz AND payload->>'agentId'=$1 ORDER BY ts DESC LIMIT 1`, [agent.id, new Date(now.getTime() - D).toISOString()]);
  if (err[0]) add('provider_error', 'A reply failed to send in the last day.', String(err[0].e ?? '').slice(0, 120));
  const last = (await db.query<any>(`SELECT ts FROM events WHERE workspace_id=$WS AND kind='message_sent' AND jsonb_exists(payload,'replyRunId') AND payload->>'agentId'=$1 ORDER BY ts DESC, id DESC LIMIT 1`, [agent.id]))[0];
  const ranked = causes.map((c, i) => ({ rank: i + 1, ...c }));
  return { agentId: agent.id, name: agent.name, status: agent.stopRules.archived ? 'archived' : agent.status, peopleActive: Number(runs.people), peopleTotal: Number(runs.people), lastSendAt: last ? new Date(last.ts).toISOString() : null, causes: ranked, nothingWrong: !ranked.some((c) => c.code !== 'nobody_wrote' && c.code !== 'provider_error') };
}

export { WEB_OF_CHANNEL };
