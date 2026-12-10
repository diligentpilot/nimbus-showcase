import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { insertAgent, toolsFor } from '../../agents/store.js';
import { addPeople } from '../../missions/people.js';
import { enrollLeadsDetailed } from '../../agents/runner.js';
import { ackGate } from '../../sending.js';
import { scoped } from '../../tenancy/scope.js';
import { estimate } from '../../missions/estimate.js';
import { undoChange } from '../../missions/changes.js';
import { daysBetween, goalLine, localDay, type PlanDoc } from '../../missions/model.js';
import { addBoard, changeMission, getMission, listMissions, markDone, missionDetail, missionView, settle, type ChangeResult, type Mission } from '../../missions/store.js';
import { buildSpec, launchCardFor, planInput, saveReplies, type DraftSpec } from './agent-builder.js';
import { openBlockers, refusalFor, runPreflight } from './preflight-card.js';
import { defineTool, notFound, refused, ToolError, type ToolContext, type ToolDef } from './registry.js';

// Missions by talking to Nimbus (unit 14). propose_mission saves one draft per person with the agent exactly as reviewed;
// launch_mission (one approval) starts it. A goal is never refused for being hard: the estimate is information.

const db = (ctx: ToolContext) => scoped(ctx.db, ctx.workspaceId);
const id = z.string().trim().min(1).max(80);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const input = planInput.omit({ replies: true }).extend({
  outcome: z.object({
    kind: z.enum(['bookings', 'replies', 'marked']).describe('bookings: counted from the booking page. replies: people who answer. marked: anything else (payments, reviews), the owner marks each one.'),
    label: z.string().trim().min(3).max(60).describe('The result in the owner\'s words, plural: "meetings booked", "reviews received".'),
  }),
  target: z.number().int().min(1).max(1_000_000).optional(),
  deadline: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  audience: z.string().trim().min(3).max(300).describe('Who the mission is for, in words.'),
  audienceCap: z.number().int().min(1).max(10_000).optional().describe('The most people the owner allows in it.'),
  offer: z.string().trim().max(1000).optional().describe('What is offered, only as the owner or their saved facts state it.'),
  find: z.object({ query: z.string().trim().min(2).max(160), location: z.string().trim().min(2).max(120) }).optional().describe('How the team may look for more people up to audienceCap: one business search a day. Give it when the audience is businesses in a place.'),
  closedWhen: z.string().trim().min(3).max(300).describe('What closes a person ("they book a meeting"). If unclear, ask first.'),
});

async function mustGet(ctx: ToolContext, missionId: string): Promise<Mission> {
  const m = await getMission(db(ctx), missionId);
  if (!m) throw notFound('That mission');
  return m;
}
const specOf = (m: Mission) => m.agentPlan as DraftSpec;
const peopleOf = (m: Mission) => specOf(m).leadIds ?? [];

const WHY: Record<string, string> = {
  ended: 'That mission has ended. Offer to set up a new one.', not_started: 'That mission has not been started yet.', no_agent: 'Its agent was deleted, so it cannot run. Offer to set up a new mission.',
  counted_automatically: 'This result is counted from the records, so nothing needs marking.', not_in_mission: 'That person is not in this mission.', not_found: 'That mission not found.',
};
function changed(r: ChangeResult): Mission {
  if (!r.ok) throw r.error === 'not_found' ? notFound('That mission') : refused(WHY[r.error]!);
  return r.mission;
}

const propose_mission = defineTool({
  name: 'propose_mission', pack: 'gtm', risk: 'read', needsApproval: false, minRole: 'member',
  description: 'Use when the owner gives a RESULT to reach ("get me 10 meetings this month with dental clinics") rather than a list of messages. Saves a mission plan: the goal, who it is for, the outreach steps and what closes a person. Returns an honest estimate: tell the owner once, and never refuse or talk down a goal for being hard. People named or already on the list go in audienceLeadIds; with none, the mission can still start and you offer to find them. Then call launch_mission (one approval). For a plain task with no result to reach, use propose_agent.',
  input,
  summarize: (a) => `Plan a mission: ${clip(a.name, 80)}`,
  summarizeResult: () => 'Mission planned, nothing started',
  async execute(a, ctx) {
    const { outcome, target, deadline, audience, audienceCap, offer, closedWhen, find, ...agent } = a;
    const spec = buildSpec({ ...agent, goal: agent.goal ?? `${outcome.label}: ${audience}`.slice(0, 500), replies: { closedWhen, ...(offer ? { instructions: `The offer: ${offer}` } : {}) } });
    spec.leadIds = spec.leadIds ?? [];
    for (const leadId of spec.leadIds) if (!(await ctx.repo.getLead(leadId))) throw notFound('One of those people');
    const now = ctx.now();
    if (deadline && (Number.isNaN(Date.parse(deadline)) || deadline < localDay(now, spec.schedule.tz))) throw new ToolError('invalid_plan', `The deadline ${deadline} is not a date from today on.`, 'invalid_args');
    const est = await estimate(db(ctx), { outcome: outcome.kind, target: target ?? null, people: spec.leadIds.length }, now);
    const missionId = `ms_${randomBytes(8).toString('hex')}`;
    await db(ctx).query(`DELETE FROM missions WHERE workspace_id=$WS AND user_id=$1 AND status='draft'`, [ctx.userId]);
    await db(ctx).query(
      `INSERT INTO missions (workspace_id, id, user_id, name, outcome, outcome_label, target, deadline, tz, audience, audience_cap, offer, agent_plan, estimate, created_at, find)
       VALUES ($WS,$1,$2,$3,$4,$5,$6,$7::date,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::timestamptz,$15::jsonb)`,
      [missionId, ctx.userId, spec.name, outcome.kind, outcome.label, target ?? null, deadline ?? null, spec.schedule.tz, audience, Math.max(audienceCap ?? 100, spec.leadIds.length), offer ?? '', JSON.stringify(spec), JSON.stringify(est), now.toISOString(), find ? JSON.stringify(find) : null]);
    return {
      missionId, goal: goalLine({ target: target ?? null, outcomeLabel: outcome.label, deadline: deadline ?? null }), people: spec.leadIds.length,
      ...(deadline ? { daysLeft: daysBetween(localDay(now, spec.schedule.tz), deadline) } : {}), estimate: est.lines,
      note: 'Nothing has started. Tell the owner the estimate once, as information, then call launch_mission with this missionId.',
    };
  },
});

const launch_mission = defineTool({
  name: 'launch_mission', pack: 'gtm', risk: 'outbound', needsApproval: true, minRole: 'member',
  description: 'Start a mission planned with propose_mission. ONE approval: the card shows the goal, the estimate, who is in it and the first messages. If it refuses because something will not work, say so and offer the fix; call again with overrideBlockers only if the owner wants to go ahead anyway.',
  input: z.object({ missionId: id, overrideBlockers: z.array(z.string().trim().max(60)).max(4).optional() }),
  summarize: () => 'Approve and start this mission',
  summarizeResult: (d) => d.summary,
  async describe(a, ctx) {
    const m = await mustGet(ctx, a.missionId);
    if (m.status !== 'draft') return;
    const est = await estimate(db(ctx), { outcome: m.outcome, target: m.target, people: peopleOf(m).length }, ctx.now());
    ctx.emitBlock(await launchCardFor(ctx, specOf(m), m.id, {
      // launchCardFor puts each extra note first, so the last one here is read first
      extraNotes: [
        'Changes to the goal, audience, offer, price or channels always come back to you. Pause it any time.',
        ...(m.find ? [clip(`Finding people: one business search a day for "${m.find.query}" in ${m.find.location}, within your daily search limits, until ${m.audienceCap} people. Only strong matches this plan can reach are added. Searches use credits.`, 290)] : []),
        'The team checks progress daily and may reword a message or move a follow-up when few reply. Each change is listed with the old version.',
        clip(est.lines.join(' '), 290),
        clip(`Goal: ${goalLine(m)}. For: ${m.audience}. Up to ${m.audienceCap} people.`, 290),
      ],
    }));
  },
  async execute(a, ctx) {
    const sdb = db(ctx);
    let m = await mustGet(ctx, a.missionId);
    if (m.status !== 'draft') return { missionId: m.id, status: m.status, summary: `${m.name} was already started` };
    if (await ackGate(ctx.db, ctx.workspaceId)) throw refused('The one-time responsibility note has not been accepted yet. The card asks for it: the owner presses "I understand, continue" there.');
    const spec = specOf(m);
    const leadIds = peopleOf(m);
    if (leadIds.length) {
      const open = openBlockers(await runPreflight(ctx, { kind: 'launch', spec }), a.overrideBlockers);
      if (open.length) throw refusalFor(await runPreflight(ctx, { kind: 'launch', spec }), open);
    }
    const now = ctx.now();
    if (!(await sdb.query(`UPDATE missions SET status='running', approved_at=$2::timestamptz WHERE workspace_id=$WS AND id=$1 AND status='draft' RETURNING id`, [m.id, now.toISOString()])).length) throw refused('That mission was already started.');
    const agentId = `ag_${randomBytes(8).toString('hex')}`;
    const agent = {
      id: agentId, name: spec.name, template: spec.template, status: 'running' as const, autonomy: spec.autonomy, goal: spec.goal, schedule: spec.schedule, channels: spec.channels,
      // a mission agent works only on the mission's people: it never takes new ones by itself
      allowedTools: toolsFor(spec.channels), stopRules: { ...spec.stopRules, mission: m.id, onlyLeads: leadIds }, budgetInr: spec.budgetInr,
    };
    try {
      await insertAgent(sdb, agent, spec.steps, now);
      await saveReplies(ctx, agentId, spec);
    } catch (e) {
      await sdb.query(`DELETE FROM agents WHERE workspace_id=$WS AND id=$1`, [agentId]);
      await sdb.query(`UPDATE missions SET status='draft', approved_at=NULL WHERE workspace_id=$WS AND id=$1`, [m.id]);
      throw e;
    }
    const est = await estimate(sdb, { outcome: m.outcome, target: m.target, people: leadIds.length }, now);
    await sdb.query(`UPDATE missions SET agent_id=$2, estimate=$3::jsonb WHERE workspace_id=$WS AND id=$1`, [m.id, agentId, JSON.stringify(est)]);
    for (const leadId of leadIds) {
      if (await ctx.repo.getLead(leadId)) await sdb.query(`INSERT INTO mission_people (workspace_id, mission_id, lead_id, added_at) VALUES ($WS,$1,$2,$3::timestamptz) ON CONFLICT DO NOTHING`, [m.id, leadId, now.toISOString()]);
    }
    const enr = leadIds.length ? await enrollLeadsDetailed(await ctx.engine(), { ...agent, createdAt: now.toISOString(), updatedAt: now.toISOString() }, spec.steps, leadIds) : { enrolled: 0, skipped: [], notes: [] };
    let after = 0;
    const plan: PlanDoc = {
      goal: goalLine(m),
      steps: spec.steps.map((s) => { after += s.delayMinutes; return { text: s.body, channel: s.channel, after: after === 0 ? 'right away' : after % 1440 === 0 ? `after ${after / 1440} days` : `after ${after} minutes` }; }),
      assumptions: est.lines,
      changeIf: ['Nobody replies once the first messages are out', 'Many addresses or numbers fail', 'A connection stops working'],
    };
    await sdb.query(`INSERT INTO mission_plans (workspace_id, mission_id, version, plan, reason, created_at) VALUES ($WS,$1,1,$2::jsonb,'Approved by you',$3::timestamptz)`, [m.id, JSON.stringify(plan), now.toISOString()]);
    await addBoard(sdb, m.id, 'decision', `Mission approved: ${goalLine(m)}.`, now);
    if (enr.enrolled) await addBoard(sdb, m.id, 'note', `${enr.enrolled} ${enr.enrolled === 1 ? 'person is' : 'people are'} in it.`, now);
    else await addBoard(sdb, m.id, 'task', `Add people who match: ${m.audience}. Nothing is sent until someone is added.`, now, 'open');
    for (const s of enr.skipped.slice(0, 5)) await addBoard(sdb, m.id, 'note', `${s.name} could not be added: ${s.reason}.`, now);
    m = (await getMission(sdb, m.id))!;
    return {
      missionId: m.id, agentId, status: m.status, enrolled: enr.enrolled, ...(enr.skipped.length ? { notAdded: enr.skipped.map((s) => ({ name: s.name, reason: s.reason })) } : {}),
      summary: enr.enrolled ? `Mission started with ${enr.enrolled} ${enr.enrolled === 1 ? 'person' : 'people'}` : 'Mission started; it needs people before anything is sent',
      estimate: est.lines,
    };
  },
});

const add_mission_people = defineTool({
  name: 'add_mission_people', pack: 'gtm', risk: 'outbound', needsApproval: true, minRole: 'member',
  description: 'Add people already on the list to a running mission; its agent starts contacting them. The owner approves on a card.',
  input: z.object({ missionId: id, leadIds: z.array(id).min(1).max(100) }),
  summarize: (a) => `Add ${a.leadIds.length} ${a.leadIds.length === 1 ? 'person' : 'people'} to the mission and start contacting them?`,
  summarizeResult: (d) => `${d.added} added`,
  async execute(a, ctx) {
    const sdb = db(ctx);
    const m = await settle(sdb, await mustGet(ctx, a.missionId), ctx.now());
    if (m.status !== 'running') throw refused(m.status === 'paused' ? 'The mission is paused. Resume it first.' : WHY[m.status === 'draft' ? 'not_started' : 'ended']!);
    for (const leadId of a.leadIds) if (!(await ctx.repo.getLead(leadId))) throw notFound('One of those people');
    const r = await addPeople(await ctx.engine(), m, a.leadIds, 'You added');
    if (!r.added) return { added: 0, note: 'They are all in the mission already, or its agent is gone.' };
    return { added: r.added, enrolled: r.enrolled.enrolled, notStarted: r.enrolled.skipped.map((s) => ({ name: s.name, reason: s.reason })) };
  },
});

const mission_status = defineTool({
  name: 'mission_status', pack: 'gtm', risk: 'read', needsApproval: false, minRole: 'viewer', untrusted: { name: 'lead_field' },
  description: 'How missions are going, counted from the records now. Always use this for "how is it going?"; never answer from memory. Give missionId for the plan, history and people of one.',
  input: z.object({ missionId: id.optional() }),
  summarize: () => 'Check the missions', summarizeResult: (d) => (d.mission ? d.mission.goal : `${d.missions.length} missions`),
  async execute(a, ctx) {
    const sdb = db(ctx);
    if (a.missionId) { const m = await settle(sdb, await mustGet(ctx, a.missionId), ctx.now()); const d = await missionDetail(sdb, m, ctx.now()); return { mission: { ...d, board: d.board.slice(-10), people: d.people.slice(0, 20) } }; }
    const out = [];
    for (const m of (await listMissions(sdb)).slice(0, 20)) out.push(await missionView(sdb, await settle(sdb, m, ctx.now()), ctx.now()));
    return { missions: out };
  },
});

const changeTool = (name: string, action: 'pause' | 'resume' | 'stop', risk: 'write-internal' | 'outbound' | 'irreversible', description: string, ask: string, done: string) => defineTool({
  name, pack: 'gtm', risk, needsApproval: true, minRole: 'member', description,
  input: z.object({ missionId: id }),
  summarize: () => ask, summarizeResult: () => done,
  async execute(a, ctx) {
    const m = changed(await changeMission(db(ctx), a.missionId, action, ctx.now()));
    return { missionId: m.id, status: m.status };
  },
});

const mark_mission_result = defineTool({
  name: 'mark_mission_result', pack: 'gtm', risk: 'write-internal', needsApproval: false, minRole: 'member',
  description: 'Record that the owner says one person achieved a mission result that cannot be counted from the records (paid, reviewed). Only on the owner\'s word, never from a message someone sent.',
  input: z.object({ missionId: id, leadId: id }),
  summarize: () => 'Mark a mission result', summarizeResult: () => 'Marked',
  async execute(a, ctx) {
    const m = changed(await markDone(db(ctx), a.missionId, a.leadId, ctx.now()));
    return { missionId: m.id, status: m.status };
  },
});

const UNDO_WHY = { not_found: 'That change does not exist.', nothing_to_undo: 'That change is not in use, so there is nothing to undo.', changed_since: 'The message was edited after that change, so undoing it would overwrite the newer words.' };
const undo_mission_change = defineTool({
  name: 'undo_mission_change', pack: 'gtm', risk: 'write-internal', needsApproval: false, minRole: 'member',
  description: 'Undo one change the mission team made to its messages or timing (ids are in mission_status under changes). It stops being used; messages already sent cannot be taken back.',
  input: z.object({ missionId: id, changeId: z.number().int().min(1) }),
  summarize: () => 'Undo a mission change', summarizeResult: () => 'Undone',
  async execute(a, ctx) {
    const r = await undoChange(db(ctx), a.missionId, a.changeId, ctx.now());
    if (!r.ok) throw refused(UNDO_WHY[r.error]);
    return { undone: true, note: 'It is not used from now on. What was already sent stays sent.' };
  },
});

export const MISSION_TOOLS: ToolDef[] = [
  propose_mission, launch_mission, add_mission_people, mission_status,
  changeTool('pause_mission', 'pause', 'write-internal', 'Pause a mission: nothing is sent or answered until it is resumed.', 'Pause this mission?', 'Mission paused'),
  changeTool('resume_mission', 'resume', 'outbound', 'Resume a paused mission: it starts contacting and answering again.', 'Resume this mission and start contacting again?', 'Mission resumed'),
  changeTool('stop_mission', 'stop', 'irreversible', 'End a mission for good. It cannot be restarted.', 'End this mission for good?', 'Mission ended'),
  mark_mission_result,
  undo_mission_change,
];
