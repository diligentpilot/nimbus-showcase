import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { mkBlock } from '../blocks.js';
import { withStop } from '../../inbound.js';
import { checkAction, isTestContact, usableChannels } from '../../policy.js';
import { ruleOf } from '../../agents/schedule.js';
import { plainReason } from '../../ops/conversations.js';
import { scoped } from '../../tenancy/scope.js';
import type { Action, Channel, Lead } from '../../types.js';
import {
  AGENT_DEFAULTS_VERSION, CHANNEL_OF_WEB, DAYS, DEFAULT_BUDGET_INR, DEFAULT_SCHEDULE, MAX_DELAY_MINUTES, MAX_STEPS, PLAN_TEMPLATE_IDS, PLAN_CHANNELS, WEB_OF_CHANNEL,
  enrichmentForTemplate, nextWindowOpen, normalizeSchedule, normalizeSteps, renderTemplate, scheduleLabel, templateOf, windowOpen,
  type AgentTemplateId, type Autonomy, type Schedule, type StepRow, type StopRules, type WebChannel,
} from '../../agents/model.js';
import { getResolvedFacts, readEnrichmentSettings } from '../../enrichment/index.js';
import { getAgent, getSteps, insertAgent, toolsFor } from '../../agents/store.js';
import { enrollLeadsDetailed } from '../../agents/runner.js';
import { headsUpFor } from './heads-up.js';
import { checkForModel, checkSection, isOverridable, openBlockers, refusalFor, runPreflight } from './preflight-card.js';
import { duplicateLine, findSimilar } from '../../agents/duplicates.js';
import { warmShadow } from '../../agents/preflight.js';
import { checkPlanAgainstRequest, computeTimelineLine, intentFromMessages, type PlanCheckResult } from '../../agents/plan-check.js';
import { whenWords } from '../../agents/schedule.js';
import { ackGate, ACK_BUTTON, ACK_TEXT, ACK_VERSION, readSending } from '../../sending.js';
import { capacityLine, planPacingOf, safeCapacity, spreadNote } from '../../agents/pacing.js';
import { defineTool, notFound, refused, ToolError, type ToolContext, type ToolDef } from './registry.js';
import { DEFAULT_NEW_PEOPLE, writeReplyFields } from '../../replies/store.js';
import { VOICE_HREF, workspaceVoice } from './voice.js';
import { voiceLine } from '../../voice/status.js';
import { isSocial } from '../../types.js';

// Create-an-agent-by-sentence (unit 4.4). All four tools need a member: they keep a draft on the server, so a viewer (read only) has none of them. The model turns the owner's sentence into a structured plan; the SERVER keeps that plan.
//   propose_agent      validates the plan with the agents model, stores it as a draft (assistant_agent_drafts), shows a plan card, and asks
//                      for ONE missing setup item at a time (people, WhatsApp, email). Persists nothing but the draft.
//   check_agent_setup  re-checks what is still missing for a draft and asks the next question.
//   test_run_agent     a dry-run preview of up to 3 people through the sending rules. Creates nothing, sends nothing.
//   create_agent       (owner approval) turns the draft into a saved agent in `draft` status. It takes only the draft id, so the plan the
//                      owner looked at is exactly what is saved. It never starts the agent: start_agent is a separate approved step.

const MAX_AGENTS = 50; // same limit as the agents route
const DRAFT_TTL_MS = 24 * 3600_000;
const clip = (s: unknown, n: number) => { const t = typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : ''; return t.length > n ? `${t.slice(0, n - 3).trimEnd()}...` : t; };
/** A message body for a card: keeps its line breaks (the opt-out footer is on its own line), trims and caps the length. */
const clipBody = (s: unknown, n: number) => { const t = typeof s === 'string' ? s.replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').trim() : ''; return t.length > n ? `${t.slice(0, n - 3).trimEnd()}...` : t; };
const sdb = (ctx: ToolContext) => scoped(ctx.db, ctx.workspaceId);
const LEAD_TEXT = { name: 'lead_field', company: 'lead_field', text: 'lead_field' } as const;

export interface DraftSpec {
  name: string; template: AgentTemplateId; goal: string; autonomy: Autonomy; schedule: Schedule;
  channels: WebChannel[]; stopRules: StopRules; budgetInr: number; steps: StepRow[];
  /** People the plan is for (an agent made for named people only works on them). Empty = new leads as they arrive. */
  leadIds?: string[];
  /** Written answers from these people are handled by this agent until `closedWhen`. */
  replies?: { closedWhen: string; instructions?: string; bookingLink?: string };
  /** The defaults this plan was made with (see AGENT_DEFAULTS_VERSION). A missing or older version expires the draft. */
  defaultsVersion?: number;
  /** True only when the owner chose the autonomy in the conversation (or flipped the switch on the start card); otherwise it is the current default. */
  autonomyExplicit?: boolean;
}

// ---------------------------------------------------------------------------------------------------------------- spec

const PLAIN: Record<string, string> = {
  steps_required: 'A plan needs at least one step.',
  too_many_steps: `A plan can have at most ${MAX_STEPS} steps. Shorten it and propose again.`,
  step_text_required: 'Every step needs a few words saying what it does.',
  step_text_too_long: 'One of the steps is too long. Keep each step to a sentence or two.',
  invalid_step_kind: 'One step has a kind I do not know. Use whatsapp, email, voice, wait or condition.',
  delay_too_long: 'A wait is longer than 90 days. Use a shorter wait.',
  invalid_window: 'The sending hours are not valid.', invalid_window_days: 'The days for sending are not valid.',
  invalid_window_time: 'The sending hours must look like 10:00 and 18:00.', invalid_timezone: 'The timezone is not valid.',
};
const invalidPlan = (code: string) => new ToolError('invalid_plan', PLAIN[code] ?? `The plan is not valid (${code}).`, 'invalid_args');

const stepIn = z.object({
  text: z.string().trim().min(1).max(600),
  kind: z.enum(['whatsapp', 'email', 'voice', 'call', 'wait', 'condition']).optional(),
  delayMinutes: z.number().int().min(0).max(MAX_DELAY_MINUTES).optional(),
  timing: z.string().trim().max(60).optional(),
  subject: z.string().trim().max(150).optional(),
});
export const planInput = z.object({
  name: z.string().trim().min(1).max(120),
  template: z.enum(PLAN_TEMPLATE_IDS).default('custom'),
  goal: z.string().trim().max(500).optional(),
  channels: z.array(z.enum(PLAN_CHANNELS)).max(3).optional(),
  steps: z.array(stepIn).min(1).max(MAX_STEPS + 20),
  window: z.object({
    days: z.enum(DAYS as unknown as [string, ...string[]]).optional(), from: z.string().max(5).optional(), to: z.string().max(5).optional(), tz: z.string().max(60).optional(),
  }).optional(),
  stopRules: z.object({ booked: z.boolean().optional(), optedOut: z.boolean().optional(), replied: z.boolean().optional() }).optional(),
  /** Pass ONLY when the owner explicitly asked to approve each message (asks_first) or to let it send alone. Leave it out otherwise: the current default (acts_alone) applies. */
  autonomy: z.enum(['asks_first', 'acts_alone']).optional(),
  /** The voice agent for the call steps, by the name our team gave it ("use the Hindi reminder agent"). Leave it out to use the business's default voice agent. */
  voiceProfile: z.string().trim().min(1).max(60).optional(),
  dailyBudgetInr: z.number().min(0).max(1_000_000).optional(),
  /** Lead ids (from add_contact) when the owner named the people this is for. */
  audienceLeadIds: z.array(z.string().trim().min(1).max(80)).max(100).optional(),
  /** Pass when the owner wants the conversation held after the first contact ("if they reply, chat and close them"). */
  replies: z.object({
    closedWhen: z.string().trim().min(3).max(300).describe('What closes a person, in the owner\'s words (for example "they book a demo"). If they have not said, ask first.'),
    instructions: z.string().trim().max(3000).optional().describe('How to talk and what to offer.'),
    bookingLink: z.string().url().max(500).optional(),
  }).optional(),
});

const defined = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

const GREETING = /^(hi|hii|hello|hey|hola|namaste)[\s!.]*$/i;
/** "send hi" becomes "Hi {first_name}": a bare greeting to a named person says their first name. Text that already has a token or more words is kept. */
export function personalise(text: string, kind: string | undefined): string {
  if (kind === 'voice' || kind === 'call' || kind === 'wait' || kind === 'condition') return text;
  const m = GREETING.exec(text.trim());
  return m ? `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1).toLowerCase()} {first_name}` : text;
}

export function buildSpec(a: z.infer<typeof planInput>): DraftSpec {
  const tpl = templateOf(a.template);
  const st = normalizeSteps(a.steps.map((s) => ({ text: personalise(s.text, s.kind), ...defined({ kind: s.kind, delayMinutes: s.delayMinutes, timing: s.timing || undefined, subject: s.subject || undefined }) })));
  if (!st.ok) throw invalidPlan(st.error);
  const used = [...new Set(st.steps.flatMap((s) => (s.channel ? [WEB_OF_CHANNEL[s.channel]] : [])))];
  if (!used.length) throw new ToolError('invalid_plan', 'A plan needs at least one step that contacts someone (WhatsApp, email or a call).', 'invalid_args');
  const channels = [...new Set([...(a.channels ?? []), ...used])].slice(0, 3) as WebChannel[];
  const sched = normalizeSchedule(a.window ? defined(a.window) : undefined, { ...DEFAULT_SCHEDULE, ...(tpl.window ?? {}) });
  if (!sched.ok) throw invalidPlan(sched.error);
  const stop: StopRules = { ...tpl.stopRules, ...(defined(a.stopRules ?? {}) as Partial<StopRules>), optedOut: true, ...(a.voiceProfile && channels.includes('call') ? { voice: { profile: a.voiceProfile.replace(/\s+/g, ' ') } } : {}) }; // opt-outs are always honoured
  return {
    name: a.name.replace(/\s+/g, ' ').trim(), template: tpl.id, goal: clip(a.goal, 500) || tpl.description, autonomy: a.autonomy ?? 'acts_alone', schedule: sched.value,
    channels, stopRules: stop, budgetInr: a.dailyBudgetInr !== undefined ? Math.round(a.dailyBudgetInr * 100) / 100 : DEFAULT_BUDGET_INR, steps: st.steps,
    ...(a.audienceLeadIds?.length ? { leadIds: [...new Set(a.audienceLeadIds)] } : {}),
    ...(a.replies ? { replies: defined(a.replies) as DraftSpec['replies'] } : {}),
    defaultsVersion: AGENT_DEFAULTS_VERSION, ...(a.autonomy ? { autonomyExplicit: true } : {}),
  };
}

/** Stable text of a value (sorted keys), because jsonb does not keep key order. */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}
export const specHash = (spec: DraftSpec) => createHash('sha256').update(canon(spec)).digest('hex');

// ---------------------------------------------------------------------------------------------------------------- drafts

interface DraftRow { id: string; spec: DraftSpec; later: string[]; status: 'open' | 'created' | 'superseded'; agentId: string | null; expiresAt: Date; createdAt: Date }

async function loadDraft(ctx: ToolContext, draftId: string): Promise<DraftRow> {
  const r = (await sdb(ctx).query(`SELECT * FROM assistant_agent_drafts WHERE workspace_id=$WS AND id=$1`, [draftId]))[0];
  if (!r) throw notFound('That plan');
  const spec = r.spec as DraftSpec;
  if (specHash(spec) !== r.spec_hash) throw refused('That plan no longer matches what was shown. Ask me to propose it again.');
  return { id: r.id, spec, later: Array.isArray(r.later) ? r.later.map(String) : [], status: r.status, agentId: r.agent_id ?? null, expiresAt: new Date(r.expires_at), createdAt: new Date(r.created_at) };
}
function requireOpen(ctx: ToolContext, d: DraftRow) {
  if (d.status === 'superseded') throw refused('That plan was replaced by a newer one. Ask me to show the latest plan.');
  if (d.status === 'open' && (d.expiresAt.getTime() <= ctx.now().getTime() || ctx.now().getTime() - d.createdAt.getTime() > DRAFT_TTL_MS)) throw refused('That plan is too old (plans last 24 hours). Ask me to propose it again.');
  // a plan saved before the current defaults (for example "ask before sending") must never be launched as it is: propose it again with today's defaults
  if (d.status === 'open' && d.spec.defaultsVersion !== AGENT_DEFAULTS_VERSION) throw refused('That plan was saved before an update and uses old settings, so I will not start it. Ask me to propose it again.');
}

// ---------------------------------------------------------------------------------------------------------------- setup

type SetupId = 'people' | 'consent' | 'whatsapp' | 'email' | 'voice';
interface SetupItem { id: SetupId; label: string; done: boolean; detail: string }
interface People { total: number; reachable: number }
const WORD: Record<WebChannel, string> = { whatsapp: 'WhatsApp', email: 'Email', call: 'Voice call', instagram: 'Instagram', facebook: 'Facebook' };

/**
 * Which of the setup items this plan needs are not there yet. Voice calls are managed by our team: the owner is never asked to connect them,
 * but a plan with a call step and no voice agent set up says exactly that (and offers "Ask our team"); a plan that names a voice agent we do not have says so.
 */
async function setupItems(ctx: ToolContext, spec: Pick<DraftSpec, 'channels' | 'leadIds' | 'stopRules'>): Promise<{ items: SetupItem[]; people: People }> {
  const rt = await ctx.runtime();
  const mode = await rt.engine.sendingMode(); // free: the owner's word is enough, so there is no consent question
  const want = new Set<Channel>(spec.channels.map((c) => CHANNEL_OF_WEB[c]));
  const db = sdb(ctx);
  const items: SetupItem[] = [];
  let people: People;
  if (spec.leadIds?.length) {
    // a plan made for named people: check those people, and say exactly what blocks them
    const leads = (await Promise.all(spec.leadIds.map((id) => ctx.repo.getLead(id)))).filter((l): l is Lead => !!l);
    let reachable = 0; const cold: string[] = []; const noDetail: string[] = [];
    for (const l of leads) {
      if ((await usableChannels(db, l, rt.policy, mode)).some((c) => want.has(c))) { reachable++; continue; }
      const needsPhone = [...want].some((c) => c !== 'email');
      if ((needsPhone && !l.phone && !l.email) || (!needsPhone && !l.email)) noDetail.push(l.name);
      else if (l.consent === 'cold') cold.push(l.name);
    }
    people = { total: leads.length, reachable };
    items.push({ id: 'people', label: 'People to contact', done: leads.length > 0 && noDetail.length === 0, detail: !leads.length ? 'Those people are not in the list' : noDetail.length ? `${noDetail.join(', ')} has no contact detail for these channels` : `${leads.map((l) => l.name).join(', ')}` });
    if (mode === 'free') { /* no consent question */ }
    else if (cold.length) items.push({ id: 'consent', label: 'Does the person already know you?', done: false, detail: `${cold.join(', ')} ${cold.length > 1 ? 'are' : 'is'} marked as a cold contact, so WhatsApp and calls are not allowed until you confirm they already know you` });
    else items.push({ id: 'consent', label: 'Does the person already know you?', done: true, detail: 'Confirmed' });
  } else {
    const { total, leads } = await ctx.repo.listLeads({ limit: 100 });
    let reachable = 0;
    for (const l of leads) if ((await usableChannels(db, l, rt.policy, mode)).some((c) => want.has(c))) reachable++;
    people = { total, reachable };
    items.push({
      id: 'people', label: 'People to contact', done: reachable > 0,
      detail: total === 0 ? 'No people yet' : reachable === 0 ? `${total} ${total === 1 ? 'person' : 'people'} here, none can be reached on these channels` : `${reachable} reachable${total > leads.length ? ' in the first 100' : ''}`,
    });
  }
  for (const c of ['whatsapp', 'email'] as const) {
    if (!spec.channels.includes(c)) continue;
    const dry = rt.channels.dryRun[CHANNEL_OF_WEB[c]];
    items.push({ id: c, label: WORD[c], done: !dry, detail: dry ? 'Not connected yet, so nothing can be sent on it' : 'Connected' });
  }
  if (spec.channels.includes('call')) {
    const vs = await workspaceVoice(ctx);
    const named = spec.stopRules.voice?.profile;
    const have = named ? vs.profiles.find((p) => p.name.toLowerCase() === named.toLowerCase()) : undefined;
    items.push({
      id: 'voice', label: WORD.call, done: named ? !!have && have.ready : vs.state === 'ready',
      detail: named && !have ? `There is no voice agent called "${named}"${vs.profiles.length ? ` (available: ${vs.profiles.map((p) => p.name).join(', ')})` : ''}. Our team can set it up`
        : named && have && !have.ready ? `The voice agent "${named}" is set up but our team is still finishing it` : vs.state === 'ready' ? `Ready${named ? `: using "${have!.name}"` : ''}` : voiceLine(vs),
    });
  }
  return { items, people };
}

function questionBlock(item: SetupItem, step: { n: number; of: number } | undefined, people: People) {
  const common = step && step.of > 1 ? { step } : {};
  if (item.id === 'people') {
    return mkBlock('setup_form', {
      formId: 'setup_people', title: 'Who should it contact?', ...(people.total > 0 ? { intro: `None of your ${people.total} ${people.total === 1 ? 'person' : 'people'} can be reached on these channels.` } : {}),
      fields: [{ name: 'people', label: 'People', question: 'Who should it contact?', type: 'choice', options: [
        { value: 'csv', label: 'Upload a CSV', hint: 'I will read the columns for you' },
        { value: 'sample', label: 'Use a few sample people for now', hint: 'Only for the test run. Nobody is contacted.' },
      ] }], ...common,
    });
  }
  if (item.id === 'voice') return mkBlock('notice', { level: 'warning', title: 'Voice calls are not ready', text: `${item.detail}. No calls are placed until our team sets it up; the other steps are not affected.`.slice(0, 780), action: { label: 'Ask our team', href: VOICE_HREF } });
  const label = WORD[item.id as WebChannel];
  return mkBlock('setup_form', {
    formId: `setup_${item.id}`, title: `Connect ${label}`, intro: 'Until it is connected, nothing can be sent on it.',
    fields: [{ name: item.id, label, question: `Connect ${label}`, type: 'connect', button: `Connect ${label}` }], ...common,
  });
}

const askNext = (ctx: ToolContext, missing: SetupItem[], people: People) => {
  // 'consent' draws no card here: the model calls confirm_existing_contact, which parks the owner's Yes / No question
  const first = missing[0];
  if (first && first.id !== 'consent') ctx.emitBlock(questionBlock(first, { n: 1, of: missing.length }, people));
};
// Voice never blocks and is never asked as a question (the owner cannot connect it): it is reported separately by voiceNotice below.
const missingOf = (items: SetupItem[], later: string[]) => items.filter((i) => !i.done && i.id !== 'voice' && !later.includes(i.id));
/** A plan with a call step and no working voice agent: say so once, plainly, with "Ask our team". Calls are not placed until it is set up. */
const voiceNotice = (ctx: ToolContext, items: SetupItem[], people: People) => {
  const v = items.find((i) => i.id === 'voice');
  if (v && !v.done) ctx.emitBlock(questionBlock(v, undefined, people));
  return v ? { ready: v.done, detail: v.detail } : undefined;
};

// ---------------------------------------------------------------------------------------------------------------- plan card

const delayLabel = (m: number) => (m <= 0 ? '' : m % 1440 === 0 ? `After ${m / 1440} ${m === 1440 ? 'day' : 'days'}` : m % 60 === 0 ? `After ${m / 60} ${m === 60 ? 'hour' : 'hours'}` : `After ${m} minutes`);
const stopWhen = (r: StopRules) => ['they opt out', ...(r.booked ? ['someone books a meeting'] : []), ...(r.replied ? ['someone replies'] : [])];
const webKind = (s: StepRow): WebChannel | undefined => (s.channel ? WEB_OF_CHANNEL[s.channel] : undefined);

/** The owner's own recent messages in this conversation, oldest first (the last 8 within a day). */
export async function recentOwnerTexts(ctx: ToolContext): Promise<string[]> {
  if (!ctx.conversationId) return [];
  const since = new Date(ctx.now().getTime() - 24 * 3_600_000).toISOString();
  const rows = await sdb(ctx).query<{ content: string }>(
    `SELECT content FROM chat_messages WHERE workspace_id=$WS AND conversation_id=$1 AND role='user' AND created_at >= $2::timestamptz ORDER BY seq DESC LIMIT 8`,
    [ctx.conversationId, since],
  );
  return rows.map((r) => String(r.content ?? '')).reverse();
}

export function withPlanCheck(
  check: ReturnType<typeof checkSection>,
  pc: PlanCheckResult,
): ReturnType<typeof checkSection> {
  if (!pc.mismatches.length) return check;
  // First, so they are never cut off. The card shows fix buttons only for blockers, so the way to fix it is said in words.
  const lines = pc.mismatches.map((m) => {
    const fix = pc.fixes.find((f) => (m.code === 'cadence_mismatch' ? f.id === 'fix_cadence' : m.code === 'window_too_short' ? f.id === 'widen_window' : false));
    return clip(fix ? `${m.line} To change it, tell me: "${fix.label}".` : m.line, 240);
  });
  return {
    ...check,
    verdict: check.verdict === 'ready' ? 'ready_with_heads_up' : check.verdict,
    headsUps: [...new Set([...lines, ...check.headsUps])].slice(0, 6),
  };
}

function planBlock(draftId: string, spec: DraftSpec, missing: SetupItem[], pc?: PlanCheckResult) {
  const details = [
    ...(pc?.timeline ? [clip(pc.timeline, 200)] : []),
    ...(pc?.mismatches.map((m) => clip(m.line, 200)) ?? []),
    scheduleLabel(spec.schedule),
    spec.autonomy === 'asks_first' ? 'Asks you before each message goes out' : 'Sends on its own, always within your sending rules',
    `Daily limit: ${spec.budgetInr} rupees`,
    'Saved as a draft. It does not start until you say so.',
  ].slice(0, 10);
  return mkBlock('plan_card', {
    planId: draftId, name: spec.name, status: 'draft',
    summary: clip(`${spec.goal} Uses ${spec.channels.map((c) => WORD[c].toLowerCase()).join(', ')}.`, 500),
    steps: spec.steps.map((s) => ({ id: s.stepId, text: clip(s.body, 280), ...(webKind(s) ? { channel: webKind(s) } : {}), ...(s.delayMinutes > 0 ? { timing: delayLabel(s.delayMinutes) } : {}) })),
    stopWhen: stopWhen(spec.stopRules),
    details,
    ...(missing.length ? { missing: missing.map((m) => m.label) } : {}),
  });
}

// ---- "then chat with them": the written conversation that belongs to this plan

/** Switches "Answer replies" on for the saved agent, for the people it contacts, with the goal in its instructions. */
export async function saveReplies(ctx: ToolContext, agentId: string, spec: DraftSpec): Promise<void> {
  const r = spec.replies;
  if (!r) return;
  const goal = `Keep the conversation going until: ${r.closedWhen}. Once the person has agreed to that, hand the conversation to the owner and say it is done.`;
  await writeReplyFields(sdb(ctx), agentId, { enabled: true, audience: 'campaigns', newPeoplePerDay: DEFAULT_NEW_PEOPLE, instructions: [r.instructions, goal].filter(Boolean).join('\n'), bookingLink: r.bookingLink ?? null }, ctx.now());
}

async function replyNotes(ctx: ToolContext, spec: DraftSpec): Promise<string[]> {
  if (!spec.replies) return [];
  const rt = await ctx.runtime();
  const unconnected = rt.channels.dryRun.email && rt.channels.dryRun.whatsapp;
  return [
    clip(`Written replies from these people are answered by this agent until: ${spec.replies.closedWhen}. It hands them to you then, or when it does not know an answer.`, 280),
    ...(unconnected ? ['Neither email nor WhatsApp is connected yet, so their written replies cannot reach it until one is.'] : []),
    ...((await ctx.engine()).replyModel ? [] : ['No AI model is connected, so their messages will come to you instead.']),
  ];
}

const SCRIPT_NOTE = 'The spoken conversation is held by the voice agent our team set up. A new call script is set up by our team: say so, give the owner the script to pass on, and carry on with the rest.';

// ---------------------------------------------------------------------------------------------------------------- tools

const agentCount = (ctx: ToolContext) => ctx.repo.countAgents();
const limitMessage = `This workspace already has ${MAX_AGENTS} agents, which is the limit. Delete one first.`;

const propose_agent = defineTool({
  name: 'propose_agent', pack: 'gtm', risk: 'read', needsApproval: false, minRole: 'member',
  description: 'Step 1 of creating an agent from the owner\'s sentence. Turn the sentence into a plan (name, template, goal, steps in order with waits as delayMinutes, optional sending hours, stop rules, asks_first or acts_alone (default acts_alone: use asks_first only if the owner wants to approve each message), daily budget in rupees) and show it. Stores only a draft on the server and returns its draftId: nothing is created, started or sent. Shows ONE question for the first missing setup item. If the owner wants a change, call this again with the changed plan (the earlier draft is replaced).',
  input: planInput,
  summarize: (a) => `Plan an agent: ${clip(a.name, 80)}`,
  summarizeResult: (d) => (d.missing.length ? `Plan ready, ${d.missing.length} thing(s) missing` : 'Plan ready'),
  async execute(a, ctx) {
    const spec = buildSpec(a);
    if ((await agentCount(ctx)) >= MAX_AGENTS) throw refused(limitMessage);
    const db = sdb(ctx);
    const now = ctx.now();
    // One draft per person at a time: the plan is updated in place (same id), never duplicated. Old, used or replaced rows are cleaned up.
    await db.query(`DELETE FROM assistant_agent_drafts WHERE workspace_id=$WS AND (expires_at < $1::timestamptz OR status='superseded' OR (status='open' AND user_id=$2 AND created_at < $3::timestamptz))`,
      [now.toISOString(), ctx.userId, new Date(now.getTime() - DRAFT_TTL_MS).toISOString()]);
    const existing = (await db.query(`SELECT id, spec_hash, later FROM assistant_agent_drafts WHERE workspace_id=$WS AND user_id=$1 AND status='open' ORDER BY created_at DESC, id LIMIT 1`, [ctx.userId]))[0];
    let id: string; let unchanged = false;
    if (existing) {
      id = existing.id as string;
      unchanged = existing.spec_hash === specHash(spec);
      await db.query(`UPDATE assistant_agent_drafts SET spec=$2::jsonb, spec_hash=$3, conversation_id=$4, expires_at=$5::timestamptz ${unchanged ? '' : ", later='[]'::jsonb"} WHERE workspace_id=$WS AND id=$1`,
        [id, JSON.stringify(spec), specHash(spec), ctx.conversationId, new Date(now.getTime() + DRAFT_TTL_MS).toISOString()]);
      await db.query(`DELETE FROM assistant_agent_drafts WHERE workspace_id=$WS AND user_id=$1 AND status='open' AND id <> $2`, [ctx.userId, id]);
    } else {
      id = `draft_${randomBytes(8).toString('hex')}`;
      await db.query(
        `INSERT INTO assistant_agent_drafts (workspace_id, id, user_id, conversation_id, spec, spec_hash, created_at, expires_at) VALUES ($WS,$1,$2,$3,$4::jsonb,$5,$6::timestamptz,$7::timestamptz)`,
        [id, ctx.userId, ctx.conversationId, JSON.stringify(spec), specHash(spec), now.toISOString(), new Date(now.getTime() + DRAFT_TTL_MS).toISOString()]);
    }
    const { items, people } = await setupItems(ctx, spec);
    const missing = missingOf(items, []);
    warmShadow(); // the preflight check at launch is faster when its throwaway database is already open
    const similar = await findSimilar(db, { name: spec.name, steps: spec.steps, ...(spec.leadIds?.length ? { leadIds: spec.leadIds } : {}) });
    const planCheck = checkPlanAgainstRequest(intentFromMessages(await recentOwnerTexts(ctx)), spec);
    if (!unchanged) ctx.emitBlock(planBlock(id, spec, missing, planCheck)); // the same plan again is not drawn again
    askNext(ctx, missing, people);
    const voice = unchanged ? items.find((i) => i.id === 'voice') && { ready: items.find((i) => i.id === 'voice')!.done, detail: items.find((i) => i.id === 'voice')!.detail } : voiceNotice(ctx, items, people);
    return {
      ...(voice ? { voice: { ...voice, ...(voice.ready ? {} : { note: 'Voice calls are not set up for this business, so the call steps cannot place calls. Say so plainly; never claim a call will go out. The other steps are unaffected.' }) } } : {}),
      draftId: id, name: spec.name, template: spec.template, steps: spec.steps.length, channels: spec.channels, schedule: scheduleLabel(spec.schedule), timeline: planCheck.timeline, ...(planCheck.mismatches.length ? { planMismatches: planCheck.mismatches.map((m) => m.line) } : {}), autonomy: spec.autonomy, dailyBudgetInr: spec.budgetInr,
      people, setup: items.map((i) => ({ id: i.id, label: i.label, done: i.done, detail: i.detail })), missing: missing.map((m) => m.id),
      nextQuestion: missing[0]?.id ?? null, ...(unchanged ? { unchanged: true } : {}),
      ...(similar.length ? { duplicateOf: similar.map((x) => ({ agentId: x.agentId, name: x.name, status: x.status, people: x.people })), duplicateNote: `${duplicateLine(similar)} Say that to the owner and offer to change the existing agent (update_agent); propose or launch a new one only if they clearly want a separate agent.` } : {}), ...(spec.leadIds?.length ? { leadIds: spec.leadIds } : {}),
      ...(spec.channels.includes('call') ? { callScript: SCRIPT_NOTE } : {}),
      ...(spec.replies ? { replies: { closedWhen: spec.replies.closedWhen } } : {}),
      note: `${unchanged ? 'This plan is the same as the one already shown: do not propose it again. ' : 'Plan shown, nothing created. '}${missing[0]?.id === 'consent' ? 'Next: call confirm_existing_contact with the leadId and first name (the owner answers Yes or No on a card). ' : 'Ask the owner only about the missing item, one at a time. '}When nothing is missing call test_run_agent, then launch_agent with this draftId (ONE approval creates and starts it).`,
    };
  },
});

const check_agent_setup = defineTool({
  name: 'check_agent_setup', pack: 'gtm', risk: 'read', needsApproval: false, minRole: 'member',
  description: 'Re-check what setup a draft plan still needs (people, WhatsApp, email) after the owner did something about it, and ask the next single question. Pass later with any item ids the owner chose to do later.',
  input: z.object({ draftId: z.string().trim().min(1).max(80), later: z.array(z.enum(['people', 'whatsapp', 'email'])).max(3).optional() }),
  summarize: () => 'Check what is still missing', summarizeResult: (d) => (d.missing.length ? `${d.missing.length} still missing` : 'Nothing missing'),
  async execute(a, ctx) {
    const d = await loadDraft(ctx, a.draftId);
    requireOpen(ctx, d);
    const later = [...new Set([...d.later, ...(a.later ?? [])])];
    if (a.later?.length && ctx.role !== 'viewer') await sdb(ctx).query(`UPDATE assistant_agent_drafts SET later=$2::jsonb WHERE workspace_id=$WS AND id=$1`, [d.id, JSON.stringify(later)]);
    const { items, people } = await setupItems(ctx, d.spec);
    const missing = missingOf(items, later);
    askNext(ctx, missing, people);
    const voiceItem = items.find((i) => i.id === 'voice');
    return {
      ...(voiceItem ? { voice: { ready: voiceItem.done, detail: voiceItem.detail, ...(voiceItem.done ? {} : { note: 'Voice calls are not set up for this business: the call steps cannot place calls until our team sets it up (voice_status shows the state).' }) } } : {}),
      draftId: d.id, people, setup: items.map((i) => ({ id: i.id, label: i.label, done: i.done, detail: i.detail, ...(later.includes(i.id) && !i.done ? { later: true } : {}) })),
      missing: missing.map((m) => m.id), nextQuestion: missing[0]?.id ?? null,
      note: missing[0]?.id === 'consent' ? 'Next: call confirm_existing_contact with the leadId and first name.' : missing.length ? 'Ask only the question shown, then wait.' : 'Nothing is missing. The next step is test_run_agent, then launch_agent.',
    };
  },
});

// ---- test run

interface Person { lead: Lead; sample: boolean }
const sampleLead = (n: number, name: string, company: string, email: string | null, phone: string | null): Lead =>
  ({ id: `sample_${n}`, name, company, email, phone, status: 'NEW', attrs: {}, consent: 'existing_contact', createdAt: '2026-01-01T00:00:00.000Z' });
// Ravi has no email and Meera no phone, so the sample run also shows how the sending rules hold a step for a person who cannot be reached that way.
const SAMPLES: Lead[] = [
  sampleLead(1, 'Asha Verma', 'Sample Traders', 'asha.sample@example.com', '+919000000001'),
  sampleLead(2, 'Ravi Nair', 'Sample Foods', null, '+919000000002'),
  sampleLead(3, 'Meera Shah', 'Sample Clinic', 'meera.sample@example.com', null),
];
const OPEN = new Set(['NEW', 'ACTIVE']);

async function pickPeople(ctx: ToolContext, leadIds?: string[]): Promise<{ people: Person[]; total: number; newCount: number }> {
  if (leadIds?.length) {
    const named = (await Promise.all(leadIds.slice(0, 3).map((id) => ctx.repo.getLead(id)))).filter((l): l is Lead => !!l);
    return { people: named.map((lead) => ({ lead, sample: false })), total: leadIds.length, newCount: named.filter((l) => l.status === 'NEW').length };
  }
  const all = await ctx.repo.listLeads({ limit: 50 });
  if (all.total === 0) return { people: SAMPLES.map((lead) => ({ lead, sample: true })), total: 0, newCount: 0 };
  // people who can still be contacted first; if there are fewer than 3, the rest are shown so the rules' holds are visible too
  const picked = [...all.leads.filter((l) => OPEN.has(l.status)).slice(0, 3), ...all.leads.filter((l) => !OPEN.has(l.status))].slice(0, 3);
  return { people: picked.map((lead) => ({ lead, sample: false })), total: all.total, newCount: (await ctx.repo.listLeads({ status: 'NEW', limit: 1 })).total };
}

const dayLabel = (cumMin: number) => `Day ${1 + Math.floor(cumMin / 1440)}`;
/** Exact timing from launch: "Right away", "+5 min", "+2 h", "Day 3". */
export const whenLabel = (cumMin: number) => (cumMin <= 0 ? 'Right away' : cumMin < 60 ? `+${cumMin} min` : cumMin < 1440 ? `+${Math.round((cumMin / 60) * 10) / 10} h` : dayLabel(cumMin));
const hhmm = (iso: string, tz: string) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));

/** One specific reason a step would be held, in plain words (never the vague "no contact detail, DND or no consent"). */
async function holdReason(db: ReturnType<typeof sdb>, lead: Lead, channel: Channel, v: { reason: string; retryAt?: string }, cfg: { tz: string; minHoursBetweenSameChannel: number; maxTouchesPerDay: number; maxTotalTouches: number; whatsappMinGapSeconds: number; whatsappMaxPerLead: number }): Promise<string> {
  const first = lead.name.split(/\s+/)[0] || 'they';
  const r = v.reason.toLowerCase();
  const word = channel === 'voice' ? 'Voice calls' : channel === 'whatsapp' ? 'WhatsApp' : 'Email';
  if (r.includes('not usable')) {
    if (channel === 'email' ? !lead.email : !lead.phone) return channel === 'email' ? 'no email address on record' : 'no phone number on record';
    if (channel !== 'email' && lead.phone && (await db.query('SELECT 1 FROM dnd_numbers WHERE workspace_id=$WS AND phone=$1', [lead.phone])).length) return 'on the do-not-disturb list';
    if (lead.consent === 'cold' && channel !== 'email') return `${word} is held for ${first} because they are marked as a cold contact`;
    return `${word} cannot be used for ${first} right now`;
  }
  if (r.includes('outside contact window')) return `outside contact hours${v.retryAt ? ` (next window ${hhmm(v.retryAt, cfg.tz)})` : ''}`;
  if (r.includes('too soon after last touch')) { const k = ruleOf(v.reason, channel, cfg as never); return `${k.text} (rule: ${k.rule})`; }
  return plainReason(v.reason, channel);
}
const channelWord = (c: Channel) => (c === 'voice' ? 'call' : c === 'whatsapp' ? 'WhatsApp' : 'email');
const MAX_PREVIEW_STEPS = 4;
const isOutbound = (s: StepRow) => s.kind === 'message' || s.kind === 'email' || s.kind === 'call';

/** What the first messages would be for up to 3 people (real or sample), each checked against the sending rules as of now. Writes nothing. */
async function previewPeople(ctx: ToolContext, spec: DraftSpec, maxSteps = MAX_PREVIEW_STEPS) {
  const db = sdb(ctx);
  const rt = await ctx.runtime();
  const engine = rt.engine;
  const now = engine.now();
  const { people, total, newCount } = await pickPeople(ctx, spec.leadIds);
  // Agents outside the legacy default workspace are paced by their own plan: the global per-person spacing and daily rules do not apply to them.
  const planned = ctx.workspaceId !== 'default';
  const plan = planned ? planPacingOf({ id: 'preview', stopRules: spec.stopRules }, spec.steps) : undefined;
  const enrichSettings = await readEnrichmentSettings(ctx.db, ctx.workspaceId);

  const preview = [];
  for (const p of people) {
    const resolved = p.sample ? [] : await getResolvedFacts(db, p.lead.id, { now, minConfidence: enrichSettings.confidenceThreshold }).catch(() => []);
    const tplEnrich = enrichmentForTemplate({ city: p.lead.attrs?.city }, resolved);
    const seen = new Set<Channel>();
    const steps = [];
    let cum = 0;
    const okAt: { channel: Channel; at: number }[] = []; // earlier steps of THIS plan that would go out, to apply the spacing rules between them
    for (const s of spec.steps) {
      cum += s.delayMinutes;
      if (!isOutbound(s)) continue;
      if (steps.length >= maxSteps) break;
      const channel = s.channel as Channel;
      let action: Action; let text: string; let subject: string | undefined; let writer = false;
      if (s.kind === 'call') { action = { type: 'place_call', objective: s.body }; text = `A voice call about: ${clip(renderTemplate(s.body, p.lead, tplEnrich), 300)}`; }
      else {
        const first = !seen.has(channel) && (p.sample || Number((await db.query(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND lead_id=$1 AND channel=$2 AND kind='message_sent'`, [p.lead.id, channel]))[0].n) === 0);
        let body = renderTemplate(s.body, p.lead, tplEnrich);
        if (first) body = withStop(body);
        subject = channel === 'email' ? (s.subject ? renderTemplate(s.subject, p.lead, tplEnrich) : `A note for ${p.lead.name.split(/\s+/)[0] || 'you'}`) : undefined;
        action = { type: 'send_message', channel: channel as 'email' | 'whatsapp', intent: s.body, body, ...(subject ? { subject } : {}) };
        const d = await engine.previewDraft(p.lead, action as Extract<Action, { type: 'send_message' }>);
        text = d.body; writer = d.writer; if (d.subject) subject = d.subject;
      }
      seen.add(channel);
      let v: { ok: boolean; reason?: string; retryAt?: string } = await checkAction(db, p.lead, action, now, rt.policy, plan ? { plan, mode: await engine.sendingMode(), honorOptOuts: await engine.honorOptOuts() } : {});
      if (v.ok && !planned && !isTestContact(p.lead)) { // a test contact has no spacing or caps, so nothing to simulate between its steps
        const gap = rt.policy.minHoursBetweenSameChannel * 60;
        const prior = okAt.filter((x) => x.channel === channel).pop();
        const inDay = okAt.filter((x) => cum - x.at < 1440).length;
        if (prior && cum - prior.at < gap) v = { ok: false, reason: 'too soon after last touch on this channel' };
        else if (inDay >= rt.policy.maxTouchesPerDay) v = { ok: false, reason: 'daily touch cap' };
      }
      if (v.ok) okAt.push({ channel, at: cum });
      steps.push({
        label: `${whenLabel(cum)} ${channelWord(channel)}`, channel: WEB_OF_CHANNEL[channel], text: clipBody(text, 600), ...(subject ? { subject: clip(subject, 200) } : {}), writer,
        allowed: v.ok, ...(v.ok ? {} : { fixable: ruleOf(v.reason ?? '', channel, rt.policy).fixable && !isTestContact(p.lead),  reason: await holdReason(db, p.lead, channel, { reason: v.reason ?? '', ...(v.retryAt ? { retryAt: v.retryAt } : {}) }, rt.policy), ...(v.retryAt ? { retryAt: v.retryAt } : {}) }),
      });
    }
    preview.push({ leadId: p.lead.id, test: isTestContact(p.lead), name: p.lead.name, company: p.lead.company ?? undefined, sample: p.sample, steps });
  }
  return { preview, total, newCount, rt, now };
}

const test_run_agent = defineTool({
  name: 'test_run_agent', pack: 'gtm', risk: 'read', needsApproval: false, minRole: 'member', untrusted: LEAD_TEXT,
  description: 'Step 3: a dry-run preview of a draft plan (draftId) or a saved agent (agentId) with up to 3 people (real ones, or sample people when there are none). Shows what each step would say and whether the sending rules would allow it or hold it, with the reason. Creates nothing and sends nothing: say so.',
  input: z.object({ draftId: z.string().trim().min(1).max(80).optional(), agentId: z.string().trim().min(1).max(80).optional() })
    .refine((v) => !!v.draftId !== !!v.agentId, { message: 'give exactly one of draftId or agentId' }),
  summarize: () => 'Preview a test run', summarizeResult: (d) => `Preview for ${d.people.length} people, nothing sent`,
  async execute(a, ctx) {
    const db = sdb(ctx);
    let spec: DraftSpec; let runId: string; let draft: DraftRow | null = null;
    if (a.draftId) { draft = await loadDraft(ctx, a.draftId); requireOpen(ctx, draft); spec = draft.spec; runId = draft.id; }
    else {
      const row = await getAgent(db, a.agentId!);
      if (!row) throw notFound('That agent');
      const steps = await getSteps(db, row.id);
      if (!steps.length) throw refused('This agent has no steps to preview.');
      spec = { name: row.name, template: row.template, goal: row.goal, autonomy: row.autonomy, schedule: row.schedule, channels: row.channels, stopRules: row.stopRules, budgetInr: row.budgetInr, steps };
      runId = row.id;
    }
    const { preview, total, newCount, rt, now } = await previewPeople(ctx, spec);
    const stillMissing = draft ? missingOf((await setupItems(ctx, spec)).items, draft.later).map((m) => m.id) : [];

    const windowNote = windowOpen(spec.schedule, now) ? 'The agent\'s sending hours are open right now.' : `The agent's sending hours are closed right now. It would start ${nextWindowOpen(spec.schedule, now).toISOString()}.`;
    ctx.emitBlock(mkBlock('test_run_preview', {
      runId, agentName: spec.name, status: 'preview', nothingSent: true, totalPeople: templateOf(spec.template).autoEnroll ? newCount : total,
      people: preview.map((p) => ({ name: clip(p.name, 200), ...(p.company ? { company: clip(p.company, 200) } : {}), sample: p.sample, channel: `${p.steps[0]?.label.replace(/^(Day \d+|Right away|\+[\d.]+ (min|h)) /, '') ?? 'No step'} first` })),
      messages: preview.flatMap((p) => p.steps.map((s) => ({
        to: clip(`${p.name.split(/\s+/)[0]} · ${s.label}`, 120), channel: s.channel, text: s.text, person: clip(p.name, 200),
        ...(s.subject ? { subject: s.subject } : {}), ...(s.allowed ? {} : { held: true, reason: clip(`Held: ${s.reason}`, 280), ...(s.retryAt ? { retryAt: s.retryAt } : {}) }),
      }))),
    }));
    return {
      previewOf: runId, agent: spec.name, people: preview, outboundSteps: spec.steps.filter(isOutbound).length, previewedStepsPerPerson: MAX_PREVIEW_STEPS,
      nothingSent: true, created: false, autonomy: spec.autonomy, schedule: windowNote, stillMissing,
      note: `Preview only. Nothing was created, queued or sent. Each step is checked against the sending rules as of now; later steps are checked again when they are due.${spec.autonomy === 'asks_first' ? ' This agent asks the owner before each message.' : ''}`,
    };
  },
});


// ---- the start card (shown with start_agent's approval)

/**
 * What approving "Approve and start" does, in plain words: who it is for, the plan with exact timing, the channels (and whether each is connected),
 * the sending window, and the first messages (with the specific reason for any that would be held). Read only. `ref` is the draft or agent id.
 */
export async function launchCardFor(ctx: ToolContext, spec: DraftSpec, ref: string, opts: { switchable?: boolean; check?: ReturnType<typeof checkSection>; change?: Extract<ReturnType<typeof mkBlock<'start_card'>>, { change?: unknown }>['change']; nextLine?: string; extraNotes?: string[] } = {}) {
  const { preview, total, newCount, rt, now } = await previewPeople(ctx, spec, 4);
  // voice is "connected" only when a voice agent really exists for this business (a voice profile), not because an adapter was built
  const voiceItem = spec.channels.includes('call') ? (await setupItems(ctx, spec)).items.find((i) => i.id === 'voice') : undefined;
  const channels = spec.channels.map((c) => ({ channel: c, name: WORD[c], connected: c === 'call' && voiceItem ? voiceItem.done : !rt.channels.dryRun[CHANNEL_OF_WEB[c]] }));
  const first = preview[0];
  const sample = !!first?.sample;
  const off = channels.filter((c) => !c.connected).map((c) => c.name);
  const asks = spec.autonomy === 'asks_first';
  let cum = 0;
  const steps = spec.steps.map((st) => { cum += st.delayMinutes; return { id: st.stepId, text: clip(st.body, 280), ...(webKind(st) ? { channel: webKind(st) } : {}), timing: whenLabel(cum) }; }).slice(0, 20);
  const notes: string[] = [];
  if (!windowOpen(spec.schedule, now)) {
    const at = nextWindowOpen(spec.schedule, now);
    notes.push(`The sending window (${scheduleLabel(spec.schedule)}) is closed right now, so the first message waits until ${hhmm(at.toISOString(), spec.schedule.tz)}. If you want it to start now, say "any time" and I will change the window.`);
  }
  // Account-level pacing: if the plan's first-day WhatsApp volume is more than the number can safely send today, say how it will be spread.
  if (ctx.workspaceId !== 'default' && spec.channels.includes('whatsapp') && (await rt.engine.sendingMode()) !== 'free') {
    const cap = await safeCapacity(sdb(ctx), rt.policy, now);
    let c2 = 0; let perPerson = 0;
    for (const st of spec.steps) { c2 += st.delayMinutes; if (c2 < 1440 && st.kind === 'message' && st.channel === 'whatsapp') perPerson++; }
    const n = spec.leadIds?.length ?? (templateOf(spec.template).autoEnroll ? newCount : total);
    const note = spreadNote(n, perPerson, cap.whatsapp);
    notes.push(note ?? (spec.steps.some((st) => st.channel === 'whatsapp') ? capacityLine(cap.whatsapp) : ''));
    if (!notes[notes.length - 1]) notes.pop();
  }
  let headsUp: Awaited<ReturnType<typeof headsUpFor>> = null;
  let ack: { version: number; text: string; button: string } | undefined;
  if (ctx.workspaceId !== 'default' && (await rt.engine.sendingMode()) === 'free') {
    let c3 = 0; let perPerson = 0;
    for (const st of spec.steps) { c3 += st.delayMinutes; if (c3 < 1440 && st.kind === 'message' && st.channel === 'whatsapp') perPerson++; }
    headsUp = await headsUpFor(sdb(ctx), { cfg: rt.policy, now, channels: spec.channels.filter((c): c is 'whatsapp' | 'email' | 'call' => !isSocial(c)), ...(spec.leadIds?.length ? { leadIds: spec.leadIds } : {}), audienceCount: spec.leadIds?.length ?? (templateOf(spec.template).autoEnroll ? newCount : total), whatsappPerPerson: perPerson, honorOptOuts: await rt.engine.honorOptOuts(), window: { from: spec.schedule.from, to: spec.schedule.to } });
    if ((await ackGate(ctx.db, ctx.workspaceId))) ack = { version: ACK_VERSION, text: ACK_TEXT, button: ACK_BUTTON };
  }
  notes.push(...(await replyNotes(ctx, spec)));
  for (const n of opts.extraNotes ?? []) notes.unshift(n);
  const held = (first?.steps ?? []).filter((m) => !m.allowed);
  let testContactOffer: { leadId: string; name: string } | undefined;
  if (held.length) {
    notes.push(`${held.length === 1 ? 'One message' : `${held.length} messages`} would be held by your sending rules: ${[...new Set(held.map((h) => h.reason))].join('; ')}. The rules protect the people you contact, so I do not skip them.`);
    // when the rule is only a spacing or daily-limit rule, say plainly what would make the cadence work for the owner's own number
    if (first && !sample && !first.test && held.some((h) => (h as { fixable?: boolean }).fixable)) {
      const n = spec.steps.filter(isOutbound).length; const span = cum <= 180 ? 'within minutes' : cum < 1440 ? 'within hours' : 'this close together';
      const who = first.name.split(/\s+/)[0] || 'this person';
      notes.push(`To send ${n} messages ${span}, mark ${who} as a test contact. Only do that if ${who} is your own or a test number: messages to a test number can go out as often as you like.`);
      testContactOffer = { leadId: first.leadId, name: first.name.slice(0, 120) };
    }
  }
  const timeline = computeTimelineLine(spec.steps, spec.schedule, spec.channels);
  const lead = first && !sample ? first.name : '';
  return mkBlock('start_card', {
    agentId: ref, agentName: spec.name, ...(spec.goal ? { goal: clip(spec.goal, 500) } : {}),
    channels, steps, schedule: clip(`${timeline} · ${scheduleLabel(spec.schedule)}`, 160), autonomy: spec.autonomy, stopWhen: stopWhen(spec.stopRules),
    ...(opts.switchable ? { switchable: true } : {}), ...(testContactOffer ? { testContactOffer } : {}),
    totalPeople: spec.leadIds?.length ?? (templateOf(spec.template).autoEnroll ? newCount : total), ...(sample ? { sample: true } : {}),
    ...(spec.leadIds?.length && lead ? { audience: preview.map((p) => p.name).join(', ') } : {}),
    messages: (first?.steps ?? []).slice(0, 6).map((m) => ({
      to: clip(`${first!.name.split(/\s+/)[0]} · ${m.label}`, 120), channel: m.channel, text: m.text, person: clip(first!.name, 200),
      ...(m.subject ? { subject: m.subject } : {}), ...(m.allowed ? {} : { held: true, reason: clip(`Held: ${m.reason}`, 280) }),
    })),
    ...(notes.length ? { notes: notes.slice(0, 8) } : {}), // the card holds eight; the ones put first matter most
    ...(headsUp ? { headsUp } : {}), ...(ack ? { ack } : {}), ...(opts.check ? { check: opts.check } : {}), ...(opts.change ? { change: opts.change } : {}),
    nextLine: opts.nextLine ?? `${off.length ? `${off.join(' and ')} ${off.length > 1 ? 'are' : 'is'} not connected, so those steps cannot send yet. ` : ''}${opts.switchable ? 'The switch above decides whether it asks you first.' : asks ? 'It will ask you before each message goes out.' : 'It will send on its own, following your sending rules.'} You can pause it any time.`,
  });
}

/** The same card for an agent that is already saved (start_agent, resume_agent, update_agent). `check` and `change` come from preflight. */
export async function startCardFor(ctx: ToolContext, agentId: string, opts: Parameters<typeof launchCardFor>[3] = {}, over?: Partial<DraftSpec>) {
  const db = sdb(ctx);
  const row = await getAgent(db, agentId);
  if (!row) return null;
  const steps = await getSteps(db, row.id);
  if (!steps.length && !over?.steps?.length) return null;
  const onlyLeads = row.stopRules.onlyLeads;
  return launchCardFor(ctx, { name: row.name, template: row.template, goal: row.goal, autonomy: row.autonomy, schedule: row.schedule, channels: row.channels, stopRules: row.stopRules, budgetInr: row.budgetInr, steps, ...(onlyLeads?.length ? { leadIds: onlyLeads } : {}), ...over }, row.id, opts);
}

// ---- create

const create_agent = defineTool({
  name: 'create_agent', pack: 'gtm', risk: 'write-internal', needsApproval: true, minRole: 'member',
  description: 'Step 4: save the owner-reviewed plan (draftId from propose_agent) as an agent in draft status. Needs the owner\'s approval. It only saves: the agent does NOT run until start_agent is approved separately. Takes only the draft id, so what is saved is exactly the plan that was shown.',
  input: z.object({ draftId: z.string().trim().min(1).max(80) }),
  summarize: () => 'Save the agent from the plan you just reviewed (not started)', summarizeResult: (d) => (d.alreadyCreated ? `${d.name} was already saved` : `${d.name} saved as a draft`),
  async execute(a, ctx) {
    const db = sdb(ctx);
    const d = await loadDraft(ctx, a.draftId);
    if (d.status === 'created' && d.agentId) {
      const ex = await getAgent(db, d.agentId);
      if (ex) return { agentId: ex.id, name: ex.name, status: ex.status, alreadyCreated: true, started: ex.status === 'running', note: 'This plan was already saved. Use start_agent when the owner wants it to begin.' };
    }
    requireOpen(ctx, d);
    const spec = d.spec;
    if (spec.steps.length > MAX_STEPS) throw invalidPlan('too_many_steps');
    if ((await agentCount(ctx)) >= MAX_AGENTS) throw new ToolError('too_many_agents', limitMessage, 'denied');
    // claim the draft first so a double approval cannot save it twice
    if (!(await db.query(`UPDATE assistant_agent_drafts SET status='created' WHERE workspace_id=$WS AND id=$1 AND status='open' RETURNING id`, [d.id])).length) throw refused('That plan was already used.');
    const id = `ag_${randomBytes(8).toString('hex')}`;
    try {
      await insertAgent(db, {
        id, name: spec.name, template: spec.template, status: 'draft', autonomy: spec.autonomy, goal: spec.goal, schedule: spec.schedule, channels: spec.channels,
        allowedTools: toolsFor(spec.channels), stopRules: spec.stopRules, budgetInr: spec.budgetInr,
      }, spec.steps, ctx.now());
      await saveReplies(ctx, id, spec);
    } catch (e) {
      await db.query(`UPDATE assistant_agent_drafts SET status='open' WHERE workspace_id=$WS AND id=$1`, [d.id]);
      await db.query(`DELETE FROM agent_steps WHERE workspace_id=$WS AND agent_id=$1`, [id]);
      await db.query(`DELETE FROM agents WHERE workspace_id=$WS AND id=$1`, [id]);
      throw e;
    }
    await db.query(`UPDATE assistant_agent_drafts SET agent_id=$2 WHERE workspace_id=$WS AND id=$1`, [d.id, id]);
    return {
      agentId: id, name: spec.name, status: 'draft', steps: spec.steps.length, started: false,
      note: 'Saved as a draft. It is NOT running. Ask the owner whether to start it, and use start_agent (which needs their approval).',
    };
  },
});

// ---- launch (create + start in ONE human decision)

const launch_agent = defineTool({
  name: 'launch_agent', pack: 'gtm', risk: 'outbound', needsApproval: true, minRole: 'member',
  description: 'Step 4 of creating an agent: ONE approval that saves the plan (draftId from propose_agent) AND starts it. The owner sees ONE card: who, channels, exact times, the sending window, the first messages and the preflight check (the real code run in a throwaway copy: who is enrolled, every send with its time, what would be held and why), and presses Approve and start. It refuses to start something the check says will not work (nobody in it, a channel not connected): tell the owner what to change. If the owner chooses to go ahead anyway, pass overrideBlockers with the codes. It takes only the draft id, so what starts is exactly the plan that was shown. The sending rules still apply to every message. Use this instead of create_agent plus start_agent.',
  input: z.object({ draftId: z.string().trim().min(1).max(80), overrideBlockers: z.array(z.string().trim().max(60)).max(4).optional(), separateAgent: z.boolean().optional() }),
  summarize: () => 'Approve and start this agent',
  summarizeResult: (d) => d.summary ?? `${d.name} started`,
  describe: async (a, ctx) => {
    const d = await loadDraft(ctx, a.draftId);
    if (d.status !== 'open') return;
    try { requireOpen(ctx, d); }
    catch (e) { ctx.emitBlock?.(mkBlock('notice', { level: 'warning', title: 'This plan is out of date', text: e instanceof Error ? e.message : 'Ask me to propose it again.' })); return; }
    const r = await runPreflight(ctx, { kind: 'launch', spec: d.spec });
    const similar = await findSimilar(sdb(ctx), { name: d.spec.name, steps: d.spec.steps, ...(d.spec.leadIds?.length ? { leadIds: d.spec.leadIds } : {}) });
    const pc = checkPlanAgainstRequest(intentFromMessages(await recentOwnerTexts(ctx)), d.spec);
    ctx.emitBlock?.(await launchCardFor(ctx, d.spec, d.id, { switchable: true, check: withPlanCheck(checkSection(r, ctx.now(), a.overrideBlockers), pc), ...(similar.length ? { extraNotes: [duplicateLine(similar)] } : {}) }));
  },
  async execute(a, ctx) {
    const db = sdb(ctx);
    const d = await loadDraft(ctx, a.draftId);
    if (d.status === 'created' && d.agentId) {
      const ex = await getAgent(db, d.agentId);
      if (ex) return { agentId: ex.id, name: ex.name, status: ex.status, alreadyLaunched: true, note: 'This plan was already launched.' };
    }
    requireOpen(ctx, d);
    if (await ackGate(ctx.db, ctx.workspaceId)) throw refused('The one-time responsibility note has not been accepted yet. The card asks for it: the owner presses "I understand, continue" there.');
    const spec = d.spec;
    if (spec.steps.length > MAX_STEPS) throw invalidPlan('too_many_steps');
    if ((await agentCount(ctx)) >= MAX_AGENTS) throw new ToolError('too_many_agents', limitMessage, 'denied');
    if (spec.leadIds?.length) {
      const have = (await Promise.all(spec.leadIds.map((id) => ctx.repo.getLead(id)))).filter(Boolean).length;
      if (!have) throw refused('The people this plan is for are not in your list any more. Add them again, then ask for the plan again.');
    }
    // the preflight check: refuse what cannot work (unless the owner chose to go ahead), and refuse a second copy of an agent that already exists
    const pre = await runPreflight(ctx, { kind: 'launch', spec });
    const open = openBlockers(pre, a.overrideBlockers);
    if (open.length) throw refusalFor(pre, open);
    const similar = (await findSimilar(db, { name: spec.name, steps: spec.steps, ...(spec.leadIds?.length ? { leadIds: spec.leadIds } : {}) })).filter((x) => x.exact && x.status !== 'draft');
    if (similar.length && !a.separateAgent) throw refused(`${duplicateLine(similar)} I did not create a second copy. Offer to change the existing agent with update_agent (get its id from list_agents); only if the owner clearly wants a separate one, call launch_agent again with separateAgent true.`);
    if (!(await db.query(`UPDATE assistant_agent_drafts SET status='created' WHERE workspace_id=$WS AND id=$1 AND status='open' RETURNING id`, [d.id])).length) throw refused('That plan was already used.');
    const id = `ag_${randomBytes(8).toString('hex')}`;
    const stopRules = { ...spec.stopRules, ...(spec.leadIds?.length ? { onlyLeads: spec.leadIds } : {}) };
    const agent = {
      id, name: spec.name, template: spec.template, status: 'running' as const, autonomy: spec.autonomy, goal: spec.goal, schedule: spec.schedule, channels: spec.channels,
      allowedTools: toolsFor(spec.channels), stopRules, budgetInr: spec.budgetInr,
    };
    try { await insertAgent(db, agent, spec.steps, ctx.now()); await saveReplies(ctx, id, spec); }
    catch (e) {
      await db.query(`UPDATE assistant_agent_drafts SET status='open' WHERE workspace_id=$WS AND id=$1`, [d.id]);
      await db.query(`DELETE FROM agent_steps WHERE workspace_id=$WS AND agent_id=$1`, [id]);
      await db.query(`DELETE FROM agents WHERE workspace_id=$WS AND id=$1`, [id]);
      throw e;
    }
    await db.query(`UPDATE assistant_agent_drafts SET agent_id=$2 WHERE workspace_id=$WS AND id=$1`, [d.id, id]);
    const engine = await ctx.engine();
    const row = (await getAgent(db, id))!;
    const enr = spec.leadIds?.length ? await enrollLeadsDetailed(engine, row, spec.steps, spec.leadIds) : { enrolled: 0, skipped: [] as { leadId: string; name: string; reason: string }[], notes: [] as string[] };
    const targeted = !!spec.leadIds?.length;
    const now = ctx.now();
    const first = nextWindowOpen(spec.schedule, now);
    let cum = 0;
    const when = spec.steps.filter(isOutbound).map((st) => { cum += st.delayMinutes; return { step: clip(st.body, 80), channel: channelWord(st.channel as Channel), at: new Date(first.getTime() + cum * 60_000).toISOString() }; });
    // the post-launch check: re-read the real numbers from the database. "Started" is only said when this agrees with the preflight.
    const real = (await db.query<{ n: number; m: string | null }>(`SELECT count(*)::int AS n, min(next_run_at) AS m FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1 AND state='active'`, [id]))[0]!;
    const enrolled = Number(real.n);
    const nobody = targeted && enrolled === 0;
    if (nobody) await db.query(`UPDATE agents SET status='paused', updated_at=$2::timestamptz WHERE workspace_id=$WS AND id=$1`, [id, now.toISOString()]);
    const nextAt = real.m ? new Date(real.m) : null;
    const summary = nobody ? `Not started: nobody could be added to ${spec.name}. ${enr.skipped.slice(0, 2).map((x) => `${x.name}: ${x.reason}`).join('; ')}`.trim()
      : targeted ? `Started: ${enrolled} ${enrolled === 1 ? 'person' : 'people'}${spec.autonomy === 'asks_first' ? ', each message waits for your OK' : nextAt ? `, first message ${whenWords(nextAt, now, spec.schedule.tz)}` : ''}`
        : 'Started: it takes new people as they arrive';
    return {
      agentId: id, name: spec.name, status: nobody ? 'paused' : 'running', started: !nobody, summary, enrolled, ...(enr.skipped.length ? { notEnrolled: enr.skipped.map((s) => ({ name: s.name, reason: s.reason })) } : {}), ...(enr.notes.length ? { headsUp: enr.notes } : {}),
      nextSendAt: nextAt ? nextAt.toISOString() : null, firstSendAt: first.toISOString(), schedule: scheduleLabel(spec.schedule), autonomy: spec.autonomy, plannedWhen: when, check: checkForModel(pre, now),
      note: `${nobody ? `NOT started: NOBODY is in it, so it was paused and nothing will send: ${enr.skipped.map((s) => `${s.name}: ${s.reason}`).join('; ') || 'no one could be enrolled'}. Tell the owner this plainly and offer the fix. ` : 'Started. '}${enrolled ? `${enrolled} ${enrolled === 1 ? 'person is' : 'people are'} in it (read from the database just now). ` : targeted ? '' : 'It takes new leads as they arrive. '}"plannedWhen" is only the PLAN (the steps' delays); "nextSendAt" is the real next send read from the database, in ${spec.schedule.tz}. A step a rule holds is retried later, not skipped. Never say a message was sent until a result says so.`,
    };
  },
});

export const AGENT_BUILDER_TOOLS: ToolDef[] = [propose_agent, check_agent_setup, test_run_agent, create_agent, launch_agent];
