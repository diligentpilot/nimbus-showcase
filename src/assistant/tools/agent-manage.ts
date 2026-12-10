import { z } from 'zod';
import { mkBlock } from '../blocks.js';
import { applyAgentEdit, patched, type AgentPatch } from '../../agents/edit.js';
import { whyNotSending } from '../../agents/diagnose.js';
import { duplicateGroups } from '../../agents/duplicates.js';
import {
  DAYS, MAX_DELAY_MINUTES, normalizeSchedule, normalizeSteps, scheduleLabel, type StepInput, type StepRow,
} from '../../agents/model.js';
import { whenWords } from '../../agents/schedule.js';
import { getAgent, getSteps, saveAgent, type AgentRow } from '../../agents/store.js';
import { ackGate } from '../../sending.js';
import { scoped } from '../../tenancy/scope.js';
import { recentOwnerTexts, startCardFor, withPlanCheck } from './agent-builder.js';
import { checkPlanAgainstRequest, intentFromMessages } from '../../agents/plan-check.js';
import { checkForModel, checkSection, openBlockers, refusalFor, runPreflight } from './preflight-card.js';
import { defineTool, notFound, refused, ToolError, type ToolContext, type ToolDef } from './registry.js';

// Managing agents that already exist (unit 6.11): change them IN PLACE, pause, resume, archive, merge. The owner's complaint was that
// "edit the same agent" made a new agent. Nothing here creates an agent. Every change that touches what goes out to people is checked first by
// preflight (the real runner in a throwaway copy) and shown on ONE decision card with the difference and what happens to the people already in it.

const sdb = (ctx: ToolContext) => scoped(ctx.db, ctx.workspaceId);
const id = z.string().trim().min(1).max(80);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 3).trimEnd()}...` : s);

const stepIn = z.object({
  text: z.string().trim().min(1).max(600),
  kind: z.enum(['whatsapp', 'email', 'voice', 'call', 'wait', 'condition']).optional(),
  delayMinutes: z.number().int().min(0).max(MAX_DELAY_MINUTES).optional(),
  timing: z.string().trim().max(60).optional(),
  subject: z.string().trim().max(150).optional(),
});
const defined = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

const rowKind = (r: StepRow) => (r.kind === 'message' ? (r.channel === 'email' ? 'email' : 'whatsapp') : r.kind === 'call' ? 'voice' : r.kind);
const toInput = (r: StepRow): StepInput => ({ text: r.body, kind: rowKind(r), delayMinutes: r.delayMinutes, ...(r.timing ? { timing: r.timing } : {}), ...(r.subject ? { subject: r.subject } : {}) });

const updateInput = z.object({
  agentId: id,
  name: z.string().trim().min(1).max(120).optional(),
  goal: z.string().trim().max(500).optional(),
  /** Replace ALL steps (pass every step, in order). Prefer stepEdits for a small change. */
  steps: z.array(stepIn).min(1).max(30).optional(),
  /** Change single steps: position is 1-based. Only the fields you give change. */
  stepEdits: z.array(z.object({ position: z.number().int().min(1).max(30), text: z.string().trim().min(1).max(600).optional(), delayMinutes: z.number().int().min(0).max(MAX_DELAY_MINUTES).optional(), subject: z.string().trim().max(150).optional() })).max(10).optional(),
  appendSteps: z.array(stepIn).max(10).optional(),
  /** Remove steps by 1-based position. */
  removeSteps: z.array(z.number().int().min(1).max(30)).max(10).optional(),
  /** Sending hours and days. "Start at 7:26 PM" is window.from = 19:26. */
  window: z.object({ days: z.enum(DAYS as unknown as [string, ...string[]]).optional(), from: z.string().max(5).optional(), to: z.string().max(5).optional(), tz: z.string().max(60).optional() }).optional(),
  autonomy: z.enum(['asks_first', 'acts_alone']).optional(),
  dailyBudgetInr: z.number().min(0).max(1_000_000).optional(),
  maxPerPersonPerDay: z.number().int().min(1).max(50).optional(),
  addLeadIds: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  removeLeadIds: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  /** from_here (default): people already in it carry on from where they are with the new plan; steps already sent stay sent. restart_everyone: everyone goes back to step 1 (steps already sent go out again). */
  applyTo: z.enum(['from_here', 'restart_everyone']).optional(),
  overrideBlockers: z.array(z.string().trim().max(60)).max(4).optional(),
});
type UpdateArgs = z.infer<typeof updateInput>;

/** The patch the arguments describe, validated with the agents model. */
function patchOf(a: UpdateArgs, agent: AgentRow, old: StepRow[]): AgentPatch {
  const p: AgentPatch = {};
  if (a.name) p.name = a.name.replace(/\s+/g, ' ').trim();
  if (a.goal !== undefined) p.goal = a.goal;
  let inputs: StepInput[] | null = null;
  if (a.steps) inputs = a.steps.map((s) => ({ text: s.text, ...defined({ kind: s.kind, delayMinutes: s.delayMinutes, timing: s.timing || undefined, subject: s.subject || undefined }) }) as StepInput);
  if (a.stepEdits?.length || a.appendSteps?.length || a.removeSteps?.length) {
    inputs ??= old.map(toInput);
    for (const e of a.stepEdits ?? []) {
      const cur = inputs[e.position - 1];
      if (!cur) throw new ToolError('invalid_args', `This agent has no step ${e.position}. It has ${inputs.length}.`, 'invalid_args');
      inputs[e.position - 1] = { ...cur, ...defined({ text: e.text, delayMinutes: e.delayMinutes, subject: e.subject }) } as StepInput;
    }
    const gone = new Set(a.removeSteps ?? []);
    inputs = inputs.filter((_, i) => !gone.has(i + 1));
    for (const s of a.appendSteps ?? []) inputs.push({ text: s.text, ...defined({ kind: s.kind, delayMinutes: s.delayMinutes, timing: s.timing || undefined, subject: s.subject || undefined }) } as StepInput);
  }
  if (inputs) {
    const st = normalizeSteps(inputs);
    if (!st.ok) throw new ToolError('invalid_plan', `The steps are not valid (${st.error}).`, 'invalid_args');
    if (!st.steps.some((s) => s.kind === 'message' || s.kind === 'email' || s.kind === 'call')) throw new ToolError('invalid_plan', 'A plan needs at least one step that contacts someone.', 'invalid_args');
    p.steps = st.steps;
  }
  if (a.window) {
    const sc = normalizeSchedule(defined(a.window), agent.schedule);
    if (!sc.ok) throw new ToolError('invalid_plan', `The sending hours are not valid (${sc.error}).`, 'invalid_args');
    p.schedule = sc.value;
  }
  if (a.autonomy) p.autonomy = a.autonomy;
  if (a.dailyBudgetInr !== undefined) p.budgetInr = Math.round(a.dailyBudgetInr * 100) / 100;
  if (a.maxPerPersonPerDay !== undefined) p.stopRules = { ...agent.stopRules, pacing: { maxPerPersonPerDay: a.maxPerPersonPerDay } };
  if (a.addLeadIds?.length) p.addLeadIds = a.addLeadIds;
  if (a.removeLeadIds?.length) p.removeLeadIds = a.removeLeadIds;
  if (a.applyTo === 'restart_everyone') p.restart = true;
  return p;
}

const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
const stepLine = (r: { body: string; delayMinutes: number }, i: number) => `${i + 1}. ${clip(r.body, 60)}${r.delayMinutes ? ` (+${r.delayMinutes} min)` : ''}`;

/** The difference, in words, for the change card. */
function diffOf(agent: AgentRow, old: StepRow[], p: AgentPatch, next: { agent: AgentRow; steps: StepRow[] }) {
  const d: { label: string; from?: string; to: string }[] = [];
  if (p.name && p.name !== agent.name) d.push({ label: 'Name', from: agent.name, to: p.name });
  if (p.steps && !same(old.map((s) => [s.body, s.delayMinutes, s.kind, s.channel]), next.steps.map((s) => [s.body, s.delayMinutes, s.kind, s.channel]))) {
    d.push({ label: 'Steps', from: old.map(stepLine).join(' | '), to: next.steps.map(stepLine).join(' | ') });
  }
  if (p.schedule && !same(p.schedule, agent.schedule)) d.push({ label: 'Sending hours', from: scheduleLabel(agent.schedule), to: scheduleLabel(p.schedule) });
  if (p.autonomy && p.autonomy !== agent.autonomy) d.push({ label: 'Approval', from: agent.autonomy === 'asks_first' ? 'Ask me before sending' : 'Send on its own', to: p.autonomy === 'asks_first' ? 'Ask me before sending' : 'Send on its own' });
  if (p.budgetInr !== undefined && p.budgetInr !== agent.budgetInr) d.push({ label: 'Daily limit', from: `${agent.budgetInr} rupees`, to: `${p.budgetInr} rupees` });
  if (p.stopRules?.pacing && !same(p.stopRules.pacing, agent.stopRules.pacing)) d.push({ label: 'Per-person limit', ...(agent.stopRules.pacing?.maxPerPersonPerDay ? { from: `${agent.stopRules.pacing.maxPerPersonPerDay} a day` } : {}), to: `${p.stopRules.pacing.maxPerPersonPerDay} a day` });
  if (p.goal !== undefined && p.goal !== agent.goal) d.push({ label: 'Goal', from: clip(agent.goal, 120), to: clip(p.goal, 120) });
  if (p.addLeadIds?.length) d.push({ label: 'Add people', to: `${p.addLeadIds.length}` });
  if (p.removeLeadIds?.length) d.push({ label: 'Leave out', to: `${p.removeLeadIds.length}` });
  if (p.restart) d.push({ label: 'People already in it', to: 'Start again from step 1' });
  return d;
}

async function guardAck(ctx: ToolContext) {
  if (await ackGate(ctx.db, ctx.workspaceId)) throw refused('The one-time responsibility note has not been accepted yet. Starting an agent card asks for it: the owner presses "I understand, continue" there.');
}

const update_agent = defineTool({
  name: 'update_agent', pack: 'gtm', risk: 'outbound', needsApproval: true, minRole: 'member',
  description: 'Change an EXISTING agent in place: its name, goal, steps (stepEdits to change one, appendSteps, removeSteps, or steps to replace all), delays, message text, sending hours (window: "start at 7:26 PM" is window.from 19:26), approval setting, daily limit, per-person limit, and who is in it (addLeadIds / removeLeadIds). Use this for "edit", "change", "the same agent", "that agent", "update the time": NEVER propose_agent for a change to an agent that exists (get its id from list_agents). It does not create anything: the agent keeps its id, its people and its history. The owner sees ONE card with the difference, the preflight check (the real code run on a copy: who is affected and every send with its time) and what happens to people already in the flow: by default they carry on from where they are with the new plan and messages already sent stay sent (applyTo from_here); applyTo restart_everyone puts everyone back at step 1. It refuses a change that would not work. Needs the owner\'s approval.',
  input: updateInput,
  summarize: (a) => `Change the agent${a.name ? ` and rename it to ${clip(a.name, 60)}` : ''}`,
  summarizeResult: (d) => d.summary ?? 'Agent changed',
  describe: async (a, ctx) => {
    const db = sdb(ctx);
    const agent = await getAgent(db, a.agentId);
    if (!agent) return;
    const old = await getSteps(db, agent.id);
    let p: AgentPatch;
    try { p = patchOf(a, agent, old); } catch (e) { ctx.emitBlock?.(mkBlock('notice', { level: 'warning', title: 'That change is not valid', text: e instanceof Error ? e.message : 'Ask me again.' })); return; }
    const r = await runPreflight(ctx, { kind: 'edit', agentId: agent.id, patch: p });
    const next = patched(agent, old, p);
    const impact: string[] = [...(r.impact?.notes ?? [])];
    if (r.impact && r.impact.peopleInFlow) impact.unshift(`${r.impact.peopleInFlow} ${r.impact.peopleInFlow === 1 ? 'person is' : 'people are'} in it now.${p.restart ? '' : ' They keep their place.'}`);
    if (r.impact?.nextAfter && r.impact.nextAfter !== r.impact.nextBefore) impact.push(`Their next message moves to ${whenWords(r.impact.nextAfter, ctx.now(), next.agent.schedule.tz)}.`);
    const diff = diffOf(agent, old, p, next);
    const pc = checkPlanAgainstRequest(intentFromMessages(await recentOwnerTexts(ctx)), { steps: next.steps, schedule: next.agent.schedule, channels: next.agent.channels });
    const card = await startCardFor(ctx, agent.id, {
      check: withPlanCheck(checkSection(r, ctx.now(), a.overrideBlockers), pc),
      change: { kind: 'update', title: `Change ${agent.name}`, diff, impact: impact.slice(0, 6) },
      nextLine: 'This changes the agent you already have. It does not create a new one.',
    }, { name: next.agent.name, goal: next.agent.goal, autonomy: next.agent.autonomy, schedule: next.agent.schedule, channels: next.agent.channels, stopRules: next.agent.stopRules, budgetInr: next.agent.budgetInr, steps: next.steps });
    if (card) ctx.emitBlock?.(card);
  },
  async execute(a, ctx) {
    const db = sdb(ctx);
    const agent = await getAgent(db, a.agentId);
    if (!agent) throw notFound('That agent');
    const old = await getSteps(db, agent.id);
    const p = patchOf(a, agent, old);
    if (!Object.keys(p).length) throw refused('Nothing to change: no new name, steps, hours or people were given.');
    if (agent.status === 'running') await guardAck(ctx);
    const r = await runPreflight(ctx, { kind: 'edit', agentId: agent.id, patch: p }, { fresh: true });
    const open = openBlockers(r, a.overrideBlockers);
    if (open.length) throw refusalFor(r, open);
    const out = await applyAgentEdit(await ctx.engine(), agent, p, ctx.now());
    // post-change check: re-read the real numbers
    const real = (await db.query<{ n: number; m: string | null }>(`SELECT count(*)::int AS n, min(next_run_at) AS m FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1 AND state='active'`, [agent.id]))[0]!;
    const next = real.m ? new Date(real.m) : null;
    const bits = [`${Number(real.n)} ${Number(real.n) === 1 ? 'person' : 'people'} in it`, ...(out.added?.enrolled ? [`${out.added.enrolled} added`] : []), ...(out.removed ? [`${out.removed} left out`] : []), ...(next && agent.status === 'running' ? [`next message ${whenWords(next, ctx.now(), out.agent.schedule.tz)}`] : [])];
    return {
      agentId: agent.id, name: out.agent.name, changed: true, status: out.agent.status, peopleInFlow: Number(real.n), nextSendAt: next ? next.toISOString() : null, rescheduled: out.rescheduled, restarted: out.restarted,
      ...(out.added?.skipped.length ? { notAdded: out.added.skipped.map((s) => `${s.name}: ${s.reason}`) } : {}), summary: `Changed: ${bits.join(', ')}`, check: checkForModel(r, ctx.now()),
      note: 'The SAME agent was changed (no new agent). Tell the owner what changed and the real next send above (read from the database just now).',
    };
  },
});

const resume_agent = defineTool({
  name: 'resume_agent', pack: 'gtm', risk: 'outbound', needsApproval: true, minRole: 'member',
  description: 'Resume a paused agent so it carries on with the people already in it. The owner sees ONE card with the preflight check (who it would message and when) and refuses if the check says it would not work. Needs the owner\'s approval.',
  input: z.object({ agentId: id, overrideBlockers: z.array(z.string().trim().max(60)).max(4).optional() }),
  summarize: () => 'Resume this agent', summarizeResult: (d) => d.summary ?? `${d.name} resumed`,
  describe: async (a, ctx) => {
    const r = await runPreflight(ctx, { kind: 'edit', agentId: a.agentId, patch: {} });
    const card = await startCardFor(ctx, a.agentId, { check: checkSection(r, ctx.now(), a.overrideBlockers), change: { kind: 'resume', title: 'Resume this agent', diff: [{ label: 'Status', from: 'Paused', to: 'Running' }], impact: r.impact?.peopleInFlow ? [`${r.impact.peopleInFlow} ${r.impact.peopleInFlow === 1 ? 'person is' : 'people are'} in it and carry on from where they are.`] : [] } });
    if (card) ctx.emitBlock?.(card);
  },
  async execute(a, ctx) {
    const db = sdb(ctx);
    const row = await getAgent(db, a.agentId);
    if (!row) throw notFound('That agent');
    if (row.stopRules.archived) throw refused('This agent was archived. Resume does not bring it back; make a change with update_agent or create a new agent.');
    if (row.template !== 'responder' && !(await getSteps(db, row.id)).length) throw refused('This agent has no steps yet, so it cannot start.');
    await guardAck(ctx);
    const r = await runPreflight(ctx, { kind: 'edit', agentId: row.id, patch: {} }, { fresh: true });
    const open = openBlockers(r, a.overrideBlockers);
    if (open.length) throw refusalFor(r, open);
    if (row.status !== 'running') await saveAgent(db, { ...row, status: 'running' }, ctx.now());
    const real = (await db.query<{ n: number; m: string | null }>(`SELECT count(*)::int AS n, min(next_run_at) AS m FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1 AND state='active'`, [row.id]))[0]!;
    const next = real.m ? new Date(real.m) : null;
    return { agentId: row.id, name: row.name, status: 'running', changed: row.status !== 'running', peopleInFlow: Number(real.n), nextSendAt: next ? next.toISOString() : null, summary: `Resumed: ${Number(real.n)} ${Number(real.n) === 1 ? 'person' : 'people'}${next ? `, next message ${whenWords(next, ctx.now(), row.schedule.tz)}` : ''}`, check: checkForModel(r, ctx.now()) };
  },
});

const archive_agent = defineTool({
  name: 'archive_agent', pack: 'gtm', risk: 'write-internal', needsApproval: true, minRole: 'member',
  description: 'Archive an agent: it stops running and is hidden from the lists; its history and people records stay. Use it to retire a duplicate. Needs the owner\'s approval.',
  input: z.object({ agentId: id }),
  summarize: () => 'Archive this agent (it stops and is hidden)', summarizeResult: (d) => `${d.name} archived`,
  async execute(a, ctx) {
    const db = sdb(ctx);
    const row = await getAgent(db, a.agentId);
    if (!row) throw notFound('That agent');
    await saveAgent(db, { ...row, status: 'paused', stopRules: { ...row.stopRules, archived: true } }, ctx.now());
    return { agentId: row.id, name: row.name, status: 'archived', changed: !row.stopRules.archived };
  },
});

const merge_agents = defineTool({
  name: 'merge_agents', pack: 'gtm', risk: 'outbound', needsApproval: true, minRole: 'member',
  description: 'Merge duplicate agents into ONE: the people still in the duplicates move into the target agent (keeping their place; someone already in the target is only stopped in the old one), and the duplicates are archived. Use it when the owner has several near-identical agents (list_agents shows them). The owner sees ONE card with the preflight check and the number of people moved. Needs the owner\'s approval.',
  input: z.object({ targetAgentId: id, fromAgentIds: z.array(id).min(1).max(10), overrideBlockers: z.array(z.string().trim().max(60)).max(4).optional() }),
  summarize: () => 'Merge these agents into one', summarizeResult: (d) => d.summary ?? 'Agents merged',
  describe: async (a, ctx) => {
    const target = await getAgent(sdb(ctx), a.targetAgentId);
    if (!target || a.fromAgentIds.includes(a.targetAgentId)) return;
    const patch: AgentPatch = { moveFrom: a.fromAgentIds };
    const r = await runPreflight(ctx, { kind: 'edit', agentId: target.id, patch });
    const names: string[] = [];
    for (const f of a.fromAgentIds) { const x = await getAgent(sdb(ctx), f); if (x) names.push(x.name); }
    const card = await startCardFor(ctx, target.id, { check: checkSection(r, ctx.now(), a.overrideBlockers), change: { kind: 'merge', title: `Merge into ${target.name}`, diff: [{ label: 'Merged and archived', to: names.join(', ') || 'none found' }], impact: [`${r.impact?.moved ?? 0} ${(r.impact?.moved ?? 0) === 1 ? 'person moves' : 'people move'} into ${target.name}, keeping their place.`, 'The merged agents stop and are archived.'] }, nextLine: 'No new agent is created.' });
    if (card) ctx.emitBlock?.(card);
  },
  async execute(a, ctx) {
    const db = sdb(ctx);
    const target = await getAgent(db, a.targetAgentId);
    if (!target) throw notFound('The agent to keep');
    if (a.fromAgentIds.includes(target.id)) throw refused('The agent to keep cannot also be one that is merged away.');
    const from: AgentRow[] = [];
    for (const f of a.fromAgentIds) { const x = await getAgent(db, f); if (!x) throw notFound('One of the agents to merge'); from.push(x); }
    if (target.stopRules.archived) throw refused('The agent to keep is archived. Pick a live one.');
    const patch: AgentPatch = { moveFrom: from.map((x) => x.id) };
    if (target.status === 'running') await guardAck(ctx);
    const r = await runPreflight(ctx, { kind: 'edit', agentId: target.id, patch }, { fresh: true });
    const open = openBlockers(r, a.overrideBlockers);
    if (open.length) throw refusalFor(r, open);
    const out = await applyAgentEdit(await ctx.engine(), target, patch, ctx.now());
    for (const x of from) await saveAgent(db, { ...x, status: 'paused', stopRules: { ...x.stopRules, archived: true } }, ctx.now());
    const real = Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1 AND state='active'`, [target.id]))[0]!.n);
    return { targetAgentId: target.id, name: target.name, moved: out.moved, alreadyInTarget: out.alreadyThere, archived: from.map((x) => x.name), peopleInFlow: real, summary: `Merged: ${out.moved} ${out.moved === 1 ? 'person' : 'people'} moved into ${target.name}, ${from.length} ${from.length === 1 ? 'agent' : 'agents'} archived`, check: checkForModel(r, ctx.now()), note: 'No new agent was created. Tell the owner the real numbers above.' };
  },
});

const why_not_sending = defineTool({
  name: 'why_not_sending', pack: 'gtm', risk: 'read', needsApproval: false, minRole: 'viewer',
  description: 'WHY an agent is not sending, from the real data only: ranked causes (paused, nobody in it and why, everyone finished, waiting for approval, held by a rule or the pacing queue with its reason and time, outside its hours with the next window, not due yet with the time, channel not connected, a send error, daily limit). ALWAYS call this (or get_agent) before answering "why did it not run / send / work". State only a cause this result shows; if it shows none, say nothing is stopping it and give the next scheduled send.',
  input: z.object({ agentId: id }),
  summarize: () => 'Find out why it is not sending', summarizeResult: (d) => (d.nothingWrong ? 'Nothing is stopping it' : `${d.causes.length} cause(s) found`),
  async execute(a, ctx) {
    const db = sdb(ctx);
    const row = await getAgent(db, a.agentId);
    if (!row) throw notFound('That agent');
    let rt: Awaited<ReturnType<ToolContext['runtime']>> | undefined;
    try { rt = await ctx.runtime(); } catch { /* no runtime wired */ }
    const paused = !!(await ctx.db.query<{ paused: boolean }>(`SELECT paused FROM workspaces WHERE id=$1`, [ctx.workspaceId]))[0]?.paused;
    const dx = await whyNotSending(db, row, await getSteps(db, row.id), ctx.now(), { ...(rt ? { dryRun: rt.channels.dryRun, policy: rt.policy } : {}), paused });
    return { ...dx, lastSendAt: dx.lastSendAt, note: 'Say only what these causes show. Times are ISO; say them in the agent\'s own time zone.' };
  },
});

const find_duplicate_agents = defineTool({
  name: 'find_duplicate_agents', pack: 'gtm', risk: 'read', needsApproval: false, minRole: 'viewer',
  description: 'Groups of near-identical agents (same steps or name). If there are any, say it ONCE: "You have 3 near-identical meal reminder agents. Merge them?" and, if the owner agrees, merge_agents. Never merge on your own.',
  input: z.object({}),
  summarize: () => 'Look for duplicate agents', summarizeResult: (d) => (d.groups.length ? `${d.groups.length} group(s) of duplicates` : 'No duplicates'),
  async execute(_a, ctx) {
    const groups = await duplicateGroups(sdb(ctx));
    return { groups: groups.map((g) => ({ suggestKeep: g.find((x) => x.status === 'running')?.id ?? g[0]!.id, agents: g.map((x) => ({ agentId: x.id, name: x.name, status: x.status })) })) };
  },
});

export const AGENT_MANAGE_TOOLS: ToolDef[] = [update_agent, resume_agent, archive_agent, merge_agents, why_not_sending, find_duplicate_agents];
