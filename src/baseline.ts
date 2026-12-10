import type { Action, Channel, Decision, LeadContext, Strategist } from './types.js';

// The cadence from the product brief, used as (a) the fallback when the LLM strategist
// fails and (b) the "playbook default" the LLM strategist starts from.
interface Step {
  day: number;
  delayMin?: number;
  channel: Channel;
  intent: string;
}

export const CADENCE: Step[] = [
  { day: 0, channel: 'email', intent: 'intro: who we are, one concrete benefit, ask for a short call with the founder' },
  { day: 0, delayMin: 5, channel: 'whatsapp', intent: 'short intro with context from the email, no links' },
  { day: 2, channel: 'voice', intent: 'discovery call: check interest, offer a founder meeting slot' },
  { day: 3, channel: 'email', intent: 'proof: a short case study or result' },
  { day: 3, delayMin: 5, channel: 'whatsapp', intent: 'follow-up referencing the email' },
  { day: 4, channel: 'voice', intent: 'follow-up call: handle objections, offer a slot' },
  { day: 5, channel: 'email', intent: 'very short low-friction question' },
  { day: 7, channel: 'email', intent: 'polite breakup note with a final booking offer' },
  { day: 7, delayMin: 5, channel: 'whatsapp', intent: 'last check-in, easy opt-out' },
];

const DAY = 24 * 3600 * 1000;

export const baselineStrategist: Strategist = async (ctx: LeadContext): Promise<Decision> => {
  const created = ctx.timeline.find((e) => e.kind === 'lead_created')?.ts ?? ctx.lead.createdAt;
  const t0 = new Date(created).getTime();
  const now = new Date(ctx.now).getTime();
  const plan = CADENCE.filter((s) => ctx.channelsAvailable.includes(s.channel));
  const done = ctx.stepsDone.email + ctx.stepsDone.whatsapp + ctx.stepsDone.voice;
  const next = plan[done];
  if (!next) return { actions: [{ type: 'complete', reason: 'cadence finished with no response' }], rationale: 'baseline: no steps left' };

  const dueAt = t0 + next.day * DAY + (next.delayMin ?? 0) * 60 * 1000;
  if (now < dueAt) {
    return {
      actions: [{ type: 'schedule_wake', at: new Date(dueAt).toISOString(), reason: `baseline step ${done + 1} due` }],
      rationale: 'baseline: wait for next step',
    };
  }
  const act: Action =
    next.channel === 'voice'
      ? { type: 'place_call', objective: next.intent }
      : { type: 'send_message', channel: next.channel, intent: next.intent };
  const actions: Action[] = [act];
  const after = plan[done + 1];
  if (after) {
    const afterDue = Math.max(t0 + after.day * DAY + (after.delayMin ?? 0) * 60 * 1000, now + 5 * 60 * 1000);
    actions.push({ type: 'schedule_wake', at: new Date(afterDue).toISOString(), reason: `baseline step ${done + 2} due` });
  } else {
    actions.push({ type: 'schedule_wake', at: new Date(now + 2 * DAY).toISOString(), reason: 'baseline: close out' });
  }
  return { actions, rationale: `baseline: step ${done + 1} (${next.channel})` };
};
