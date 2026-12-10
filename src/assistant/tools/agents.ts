import { z } from 'zod';
import { changeAutonomy } from '../../agents/autonomy.js';
import { agentOut, agentsOut, getAgent, getSteps, listAgents, saveAgent } from '../../agents/store.js';
import { scoped } from '../../tenancy/scope.js';
import { startCardFor } from './agent-builder.js';
import { ackGate } from '../../sending.js';
import { whyNotSending } from '../../agents/diagnose.js';
import { checkSection, openBlockers, refusalFor, runPreflight } from './preflight-card.js';
import { defineTool, notFound, refused, type ToolContext, type ToolDef } from './registry.js';

// Agents pack (unit 4.2): read and start/pause for saved agents (agents as config, unit 3.2). Creating agents from a sentence is 4.4.
// Agent names, goals and step text were written by members of this workspace, not by outsiders, so they are not wrapped.

const id = z.string().trim().min(1).max(80);
const sdb = (ctx: ToolContext) => scoped(ctx.db, ctx.workspaceId);

const policyOf = async (ctx: ToolContext) => { try { return (await ctx.runtime()).policy; } catch { return undefined; } };

const brief = (a: Awaited<ReturnType<typeof agentOut>>) => ({
  id: a.id, name: a.name, template: a.template, status: a.status, autonomy: a.autonomy,
  // the REAL next send and any hold (from enrollments.next_run_at and the latest policy block). Never describe timing from the steps' delays alone.
  nextSend: a.next ? { text: a.next.text, at: a.next.at, waitingForYourApproval: a.next.waitingForYou, holds: a.next.holds.map((h) => ({ person: h.person, message: h.messageNumber, until: h.until, reason: h.reason, rule: h.rule, text: h.text, ...(h.fix ? { fix: 'mark_test_contact (only if the owner says it is their own or a test number)' } : {}) })) } : null, goal: a.goal, schedule: a.schedule, channels: a.channels,
  steps: a.steps.map((s: { text: string }) => s.text), budget: a.budget, today: a.today, health: a.health,
  people: a.flow.reduce((n: number, f: { kind: string; count: number }) => (f.kind === 'trigger' ? f.count : n), 0),
});

const list_agents = defineTool({
  name: 'list_agents', pack: 'gtm', risk: 'read', needsApproval: false, minRole: 'viewer',
  description: 'List the saved agents in this workspace with status and today\'s numbers.',
  input: z.object({}),
  summarize: () => 'List agents', summarizeResult: (d) => `${d.agents.length} agents`,
  async execute(_a, ctx) {
    const db = sdb(ctx);
    // one batch for every agent (a fixed number of queries), not a dozen per agent
    const out = (await agentsOut(db, (await listAgents(db)).filter((x) => !x.stopRules.archived), ctx.now(), await policyOf(ctx))).map(brief);
    return { agents: out.map(({ steps, ...rest }) => ({ ...rest, stepCount: steps.length })) };
  },
});

const get_agent = defineTool({
  name: 'get_agent', pack: 'gtm', risk: 'read', needsApproval: false, minRole: 'viewer',
  description: 'One agent in detail: steps, schedule, stop rules, budget, today\'s numbers, how many people are at each step, and nextSend: the REAL next send time and any hold (a sending rule that is delaying a message, with its reason and when it can go). Always check nextSend before telling the owner when messages will go out; the steps\' delays are only the plan.',
  input: z.object({ agentId: id }),
  summarize: () => 'Open an agent', summarizeResult: (d) => `${d.agent.name}`,
  async execute(a, ctx) {
    const db = sdb(ctx);
    const row = await getAgent(db, a.agentId);
    if (!row) throw notFound('That agent');
    const stepsNow = await getSteps(db, row.id);
    const full = await agentOut(db, row, stepsNow, ctx.now(), await policyOf(ctx));
    let rt: Awaited<ReturnType<ToolContext['runtime']>> | undefined; try { rt = await ctx.runtime(); } catch { /* none */ }
    const dx = await whyNotSending(db, row, stepsNow, ctx.now(), { ...(rt ? { dryRun: rt.channels.dryRun, policy: rt.policy } : {}) });
    return { agent: { ...brief(full), stopRules: full.stopRules, window: full.window, archived: !!row.stopRules.archived, peopleInFlow: dx.peopleActive, peopleEver: dx.peopleTotal, lastSendAt: dx.lastSendAt, whyNotSending: { nothingWrong: dx.nothingWrong, causes: dx.causes.slice(0, 4).map((c) => c.text) }, flow: full.flow.map((f: { label: string; count: number; needsOwner: number }) => ({ label: f.label, count: f.count, needsOwner: f.needsOwner })), meetingsThisWeek: full.meetingsThisWeek, ...(full.warnings?.length ? { headsUp: full.warnings.map((w: { message: string; count: number }) => ({ message: w.message, messages: w.count })), headsUpNote: 'Information only: mention it once, briefly, as a statement. Never ask the owner a question about it and never hold anything back.' } : {}) } };
  },
});

async function setStatus(ctx: ToolContext, agentId: string, to: 'running' | 'paused') {
  const db = sdb(ctx);
  const row = await getAgent(db, agentId);
  if (!row) throw notFound('That agent');
  if (to === 'running' && row.template !== 'responder' && (await getSteps(db, row.id)).length === 0) throw refused('This agent has no steps yet, so it cannot start.');
  if (to === 'running' && (await ackGate(ctx.db, ctx.workspaceId))) throw refused('The one-time responsibility note has not been accepted yet. The card asks for it: the owner presses "I understand, continue" there.');
  if (row.status !== to) await saveAgent(db, { ...row, status: to }, ctx.now());
  return { agentId: row.id, name: row.name, status: to, changed: row.status !== to };
}

const pause_agent = defineTool({
  name: 'pause_agent', pack: 'gtm', risk: 'write-internal', needsApproval: true, minRole: 'member',
  description: 'Pause a running agent so it stops contacting people. Needs the owner\'s approval.',
  input: z.object({ agentId: id }),
  summarize: () => 'Pause an agent', summarizeResult: (d) => `${d.name} paused`,
  execute: (a, ctx) => setStatus(ctx, a.agentId, 'paused'),
});

const start_agent = defineTool({
  name: 'start_agent', pack: 'gtm', risk: 'outbound', needsApproval: true, minRole: 'member',
  description: 'Start (or resume) an agent so it begins contacting people by its steps. Needs the owner\'s approval. The sending rules still apply to every message.',
  input: z.object({ agentId: id, overrideBlockers: z.array(z.string().trim().max(60)).max(4).optional() }),
  summarize: () => 'Approve and start this agent', summarizeResult: (d) => `${d.name} started`,
  describe: async (a, ctx) => { const r = await runPreflight(ctx, { kind: 'edit', agentId: a.agentId, patch: {} }); const card = await startCardFor(ctx, a.agentId, { check: checkSection(r, ctx.now()) }); if (card) ctx.emitBlock?.(card); },
  async execute(a, ctx) {
    const row = await getAgent(sdb(ctx), a.agentId);
    if (row && row.status !== 'running' && (await getSteps(sdb(ctx), row.id)).length > 0 && !(await ackGate(ctx.db, ctx.workspaceId))) {
      const r = await runPreflight(ctx, { kind: 'edit', agentId: row.id, patch: {} }, { fresh: true });
      const open = openBlockers(r, a.overrideBlockers);
      if (open.length) throw refusalFor(r, open);
    }
    return setStatus(ctx, a.agentId, 'running');
  },
});

const set_agent_autonomy = defineTool({
  name: 'set_agent_autonomy', pack: 'gtm', risk: 'outbound', needsApproval: true, minRole: 'member',
  description: 'Change whether an agent asks the owner before each message ("asks_first": Ask me before sending) or sends on its own ("acts_alone": Send on its own). Needs the owner\'s approval. Switching to acts_alone also releases the messages already waiting for approval through the sending rules. Use it when the owner asks for this change; the card makes the effect plain.',
  input: z.object({ agentId: id, autonomy: z.enum(['asks_first', 'acts_alone']) }),
  summarize: (a) => (a.autonomy === 'acts_alone' ? 'Let this agent send on its own (and release what is waiting)' : 'Make this agent ask you before sending'),
  summarizeResult: (d) => d.text,
  async execute(a, ctx) {
    const r = await changeAutonomy(await ctx.engine(), a.agentId, a.autonomy);
    if (!r) throw notFound('That agent');
    return { ...r, note: `Tell the owner: ${r.text}` };
  },
});

export const AGENT_TOOLS: ToolDef[] = [list_agents, get_agent, pause_agent, start_agent, set_agent_autonomy];
