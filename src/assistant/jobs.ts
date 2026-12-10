import { randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import { scoped } from '../tenancy/scope.js';
import { sanitizeUntrusted } from './safety.js';

// The job ledger (unit 6.7): what Nimbus is working on for the owner, kept between turns so it never re-plans from scratch.
// This module is the whole of the logic: the store (workspace scoped through $WS), the blocker taxonomy with its resolver ladder, the
// repetition guard, and the plain-words lines the owner and the model see. The tools (tools/jobs.ts) and the route are thin wrappers.
// Nothing here sends anything or touches another table: a job only RECORDS the state of work the other tools do.

export const JOB_STATUSES = ['planning', 'working', 'waiting_on_owner', 'blocked', 'done', 'failed', 'cancelled'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export const OPEN_STATUSES: readonly JobStatus[] = ['planning', 'working', 'waiting_on_owner', 'blocked'];
export const STEP_STATES = ['pending', 'doing', 'done', 'failed', 'skipped'] as const;
export type StepState = (typeof STEP_STATES)[number];
export const MAX_OPEN_JOBS = 2;
export const MAX_STEPS = 12;

export const BLOCKER_KINDS = ['missing_channel', 'missing_consent', 'missing_info', 'policy_hold', 'outside_window', 'tool_error', 'provider_error', 'timeout', 'capability_gap', 'ambiguous_request', 'no_progress'] as const;
export type BlockerKind = (typeof BLOCKER_KINDS)[number];

export interface JobStep { id: string; text: string; state: StepState; result?: string; /** 'outbound' steps are never retried by retry_step: a message that went out must not go out twice. */ kind?: 'internal' | 'outbound'; attempts?: number }
export interface Blocker { kind: BlockerKind; detail: string; resolver: string; since: string }
export interface Tried { kind: BlockerKind; resolver: string; at: string; /** How many steps were done when it was tried: progress = this number grew. */ done: number }
export interface Job {
  id: string; conversationId: string; userId: string; goal: string; status: JobStatus; steps: JobStep[]; blocker: Blocker | null; tried: Tried[]; nextAction: string;
  stalled: number; createdAt: string; updatedAt: string; closedAt: string | null;
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : '');
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** Owner-supplied text kept in the ledger: control characters and our delimiter removed, whitespace folded, capped. */
export const clean = (s: unknown, n: number) => clip(sanitizeUntrusted(typeof s === 'string' ? s : '').replace(/\s+/g, ' ').trim(), n);

// ------------------------------------------------------------------------------------------------------------------ resolvers
/**
 * One ladder per blocker kind. A resolver is a strategy, not code: the instruction is what the model must do next (the model does it with
 * its tools). `nextResolver` walks the ladder, skipping what was already tried without progress, so the same answer is never given twice.
 */
export type Resolver =
  | 'show_connect_card' | 'say_alternative_route'
  | 'ask_choice' | 'continue_without_person'
  | 'ask_with_defaults' | 'proceed_with_default'
  | 'explain_reason_and_alternatives' | 'offer_alternative'
  | 'say_when_and_offer_any_time' | 'proceed_in_window'
  | 'retry_once' | 'alternative_route' | 'report_with_incident'
  | 'say_gap_and_alternative' | 'record_gap'
  | 'propose_likely_reading'
  | 'change_strategy' | 'escalate';

export const LADDER: Record<BlockerKind, Resolver[]> = {
  missing_channel: ['show_connect_card', 'say_alternative_route', 'escalate'],
  missing_consent: ['ask_choice', 'continue_without_person', 'escalate'],
  missing_info: ['ask_with_defaults', 'proceed_with_default', 'escalate'],
  policy_hold: ['explain_reason_and_alternatives', 'offer_alternative', 'escalate'],
  outside_window: ['say_when_and_offer_any_time', 'proceed_in_window', 'escalate'],
  tool_error: ['retry_once', 'alternative_route', 'report_with_incident'],
  provider_error: ['retry_once', 'alternative_route', 'report_with_incident'],
  timeout: ['retry_once', 'alternative_route', 'report_with_incident'],
  capability_gap: ['say_gap_and_alternative', 'record_gap', 'escalate'],
  ambiguous_request: ['propose_likely_reading', 'ask_with_defaults', 'escalate'],
  no_progress: ['change_strategy', 'escalate'],
};

export const INSTRUCTION: Record<Resolver, string> = {
  show_connect_card: 'Call check_readiness (focus the channel) so the owner gets the Connect button, say in one sentence what is missing, and stop. When the app tells you the channel is connected, continue the job from the next step without asking again.',
  say_alternative_route: 'The channel is still not connected. Say so once, plainly, and offer the closest alternative route to the same goal (another channel the person can be reached on), or ask the owner to connect it. Do not show the same card again.',
  ask_choice: 'Ask the ONE Yes or No question with confirm_existing_contact (or mark_test_contact for the owner\'s own number). Never ask it in words as well.',
  continue_without_person: 'The owner has not answered the consent question. Do not ask it a third time: carry on with everyone else (or the channels that need no consent) and tell the owner in one sentence who is left out and how to include them.',
  ask_with_defaults: 'Ask ONE question and offer the sensible default as a button or a "use the default" answer. Say what the default is.',
  proceed_with_default: 'The owner did not answer. Proceed with the default you offered (it is reversible and internal), say what you chose, and note it in the job.',
  explain_reason_and_alternatives: 'Say the specific reason the rule is holding this (explain_hold or get_agent nextSend gives it) and the allowed alternatives. Never look for a way around it.',
  offer_alternative: 'The hold stays. Offer one concrete alternative the rules allow (another channel, another time, another person) and wait for the owner. Do not repeat the explanation.',
  say_when_and_offer_any_time: 'Say when it will go out (read nextSend with get_agent), and offer "any time" (a wider sending window) as one choice.',
  proceed_in_window: 'The owner left the timing as it is. Let it go out in the window and tell them the exact time once.',
  retry_once: 'Retry the failed step once with retry_step (or call the same read tool again). If it fails again, do not retry a third time.',
  alternative_route: 'Reach the same goal another way (a different tool or channel that still respects the rules). Say what you changed.',
  report_with_incident: 'Stop trying. Say honestly what did not work and what is already done, and tell the owner you flagged it for the team (the incident id is in diagnose_job). Offer what they can do meanwhile.',
  say_gap_and_alternative: 'Say what cannot be done yet and the closest thing you can do now, and offer it. Then call report_gap once.',
  record_gap: 'Call report_gap (once) so the team sees it, then tell the owner you flagged it and what you can do now.',
  propose_likely_reading: 'The ask is vague. State the most likely reading in one sentence and go ahead with it if it is reversible and internal (a draft, a plan, a lookup); the owner can say "no" or change it.',
  change_strategy: 'You did a lot of work without recording progress. Update the job now (job_update: mark what is done, name the blocker) and answer the owner in words.',
  escalate: 'You have already tried the usual answers. Stop repeating yourself: say plainly what is stuck and ask the owner for the ONE thing you need, or call report_gap so the team looks at it.',
};

/** Owner-resolvable blockers wait for the owner; the rest are blocked (something else has to change). */
const OWNER_KINDS = new Set<BlockerKind>(['missing_channel', 'missing_consent', 'missing_info', 'ambiguous_request', 'outside_window', 'policy_hold']);

export interface Resolution { resolver: Resolver; instruction: string; escalate: boolean; repeated: boolean }

export const doneCount = (steps: JobStep[]) => steps.filter((s) => s.state === 'done').length;

/**
 * The repetition guard. Resolvers already tried for this blocker kind WITHOUT progress since (no new step done) are skipped; when the whole
 * ladder was used the answer is `escalate` (or `report_with_incident` for errors): the same blocker is never answered the same way twice.
 */
export function nextResolver(job: Pick<Job, 'steps' | 'tried'>, kind: BlockerKind): Resolution {
  const done = doneCount(job.steps);
  const used = new Set(job.tried.filter((t) => t.kind === kind && t.done === done).map((t) => t.resolver));
  const ladder = LADDER[kind];
  const pick = ladder.find((r) => !used.has(r));
  if (pick) return { resolver: pick, instruction: INSTRUCTION[pick], escalate: pick === 'escalate' || pick === 'report_with_incident' || pick === 'record_gap', repeated: used.size > 0 };
  const last = ladder[ladder.length - 1]!;
  return { resolver: last, instruction: INSTRUCTION[last], escalate: true, repeated: true };
}

/** Plain words for a blocker, as the owner reads it ("waiting for you: connect WhatsApp"). */
const BLOCKER_WORDS: Record<BlockerKind, string> = {
  missing_channel: 'connect a channel', missing_consent: 'confirm who already knows you', missing_info: 'one detail from you', policy_hold: 'a sending rule is holding it',
  outside_window: 'waiting for the sending window', tool_error: 'something went wrong', provider_error: 'the assistant service had a problem', timeout: 'it took too long',
  capability_gap: 'not possible yet', ambiguous_request: 'which way you want it', no_progress: 'I need to change approach',
};
export const blockerWords = (k: BlockerKind) => BLOCKER_WORDS[k];

/** The compact line the owner sees: "Working on: Send hi to Prakhar · step 2 of 3 · waiting for you: confirm consent". */
export function ownerLine(j: Pick<Job, 'goal' | 'status' | 'steps' | 'blocker'>): string {
  const total = j.steps.length;
  const at = Math.min(total, doneCount(j.steps) + (j.steps.some((s) => s.state === 'doing' || s.state === 'pending') ? 1 : 0));
  const head = j.status === 'done' ? 'Done' : j.status === 'failed' ? 'Could not finish' : j.status === 'cancelled' ? 'Cancelled' : 'Working on';
  const bits = [`${head}: ${j.goal}`];
  if (total && OPEN_STATUSES.includes(j.status)) bits.push(`step ${Math.max(at, 1)} of ${total}`);
  if (j.blocker) bits.push(`${OWNER_KINDS.has(j.blocker.kind) ? 'waiting for you' : 'stuck'}: ${blockerWords(j.blocker.kind)}`);
  else if (j.status === 'waiting_on_owner') bits.push('waiting for you');
  return bits.join(' · ');
}

/** The ledger as the model sees it in the snapshot. Our own words only: the goal and step texts are the owner's request as the model wrote it, capped and cleaned. */
export function snapshotLines(jobs: Job[]): string[] {
  if (!jobs.length) return [];
  const out = ['- Open jobs (your own ledger, update it with job_update; never start a second job for the same ask; never repeat a resolver listed under tried):'];
  for (const j of jobs) {
    const steps = j.steps.length ? ` Steps: ${j.steps.map((s) => `${s.id} ${s.state}${s.text ? ` "${clip(s.text, 60)}"` : ''}`).join('; ')}.` : '';
    const tried = j.tried.filter((t) => t.done === doneCount(j.steps)).map((t) => `${t.kind}/${t.resolver}`);
    out.push(`  - ${j.id} [${j.status}] "${clip(j.goal, 120)}".${steps}${j.blocker ? ` Blocker: ${j.blocker.kind} (${clip(j.blocker.detail, 100)}), resolver ${j.blocker.resolver}.` : ''}${tried.length ? ` Already tried without progress: ${[...new Set(tried)].join(', ')}.` : ''}${j.nextAction ? ` Next: ${clip(j.nextAction, 100)}.` : ''}`);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------------------ store
const rowToJob = (r: any): Job => ({
  id: r.id, conversationId: r.conversation_id, userId: r.user_id, goal: r.goal, status: r.status, steps: Array.isArray(r.steps) ? r.steps : [], blocker: r.blocker ?? null,
  tried: Array.isArray(r.tried) ? r.tried : [], nextAction: r.next_action ?? '', stalled: Number(r.stalled ?? 0), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), closedAt: r.closed_at ? iso(r.closed_at) : null,
});

export class JobStore {
  constructor(private db: Db, readonly workspaceId: string, readonly now: () => Date = () => new Date()) {}
  private s = () => scoped(this.db, this.workspaceId);

  async get(id: string): Promise<Job | null> {
    if (typeof id !== 'string' || !id || id.length > 80) return null;
    const r = await this.s().query(`SELECT * FROM assistant_jobs WHERE workspace_id = $WS AND id = $1`, [id]);
    return r[0] ? rowToJob(r[0]) : null;
  }
  /** Open jobs of one conversation, oldest first. */
  async listOpen(conversationId: string): Promise<Job[]> {
    const r = await this.s().query(`SELECT * FROM assistant_jobs WHERE workspace_id = $WS AND conversation_id = $1 AND status IN ('planning','working','waiting_on_owner','blocked') ORDER BY created_at, id LIMIT 10`, [conversationId]);
    return r.map(rowToJob);
  }
  async listRecent(conversationId: string, limit = 5): Promise<Job[]> {
    const r = await this.s().query(`SELECT * FROM assistant_jobs WHERE workspace_id = $WS AND conversation_id = $1 ORDER BY updated_at DESC, id LIMIT $2`, [conversationId, limit]);
    return r.map(rowToJob);
  }
  async create(o: { conversationId: string; userId: string; goal: string; status?: JobStatus; steps?: JobStep[]; nextAction?: string }): Promise<Job> {
    const id = `job_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const at = this.now().toISOString();
    await this.s().query(
      `INSERT INTO assistant_jobs (workspace_id, id, conversation_id, user_id, goal, status, steps, next_action, created_at, updated_at) VALUES ($WS, $1, $2, $3, $4, $5, $6::jsonb, $7, $8::timestamptz, $8::timestamptz)`,
      [id, o.conversationId, o.userId, o.goal, o.status ?? 'planning', JSON.stringify(o.steps ?? []), o.nextAction ?? '', at]);
    return (await this.get(id))!;
  }
  /** Expire jobs with no activity: 24 hours for ones being worked on, 7 days for ones waiting on the owner or blocked. */
  async expireStale(conversationId: string, runningMs = 24 * 3_600_000, waitingMs = 7 * 24 * 3_600_000): Promise<Job[]> {
    const now = this.now();
    const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
    const rows = await this.s().query(
      `UPDATE assistant_jobs SET status = 'cancelled', closed_at = $1::timestamptz, updated_at = $1::timestamptz, next_action = 'Expired after a long time without activity.'
       WHERE workspace_id = $WS AND conversation_id = $2
         AND ((status IN ('planning','working') AND updated_at <= $3::timestamptz) OR (status IN ('waiting_on_owner','blocked') AND updated_at <= $4::timestamptz))
       RETURNING *`,
      [now.toISOString(), conversationId, ago(runningMs), ago(waitingMs)],
    );
    return rows.map(rowToJob);
  }
  /** Replace the mutable fields of a job (the caller computed them from the loaded row). */
  async save(j: Job): Promise<void> {
    await this.s().query(
      `UPDATE assistant_jobs SET goal=$1, status=$2, steps=$3::jsonb, blocker=$4::jsonb, tried=$5::jsonb, next_action=$6, stalled=$7, updated_at=$8::timestamptz, closed_at=$9::timestamptz WHERE workspace_id = $WS AND id = $10`,
      [j.goal, j.status, JSON.stringify(j.steps), j.blocker ? JSON.stringify(j.blocker) : null, JSON.stringify(j.tried), j.nextAction, j.stalled, this.now().toISOString(), j.closedAt, j.id]);
  }
}

// ------------------------------------------------------------------------------------------------------------------ updates
export interface StepInput { id?: string; text?: string; state?: StepState; result?: string; kind?: 'internal' | 'outbound' }
export interface JobUpdate {
  jobId?: string; goal?: string; status?: JobStatus; steps?: StepInput[]; nextAction?: string;
  blocker?: { kind: BlockerKind; detail?: string } | null;
}
export type UpdateOutcome =
  | { ok: true; job: Job; created: boolean; resolution?: Resolution; progressed: boolean }
  | { ok: false; code: 'too_many_open' | 'no_goal' | 'closed' | 'not_found'; message: string; open?: Job[] };

const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2));
/** Same ask? Word overlap of the goals (Jaccard). */
export function sameAsk(a: string, b: string): boolean {
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return false;
  let both = 0; for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both) >= 0.4;
}

/** Merge model-supplied steps into the job's steps: by id, else by same text, else appended. */
function mergeSteps(cur: JobStep[], inc: StepInput[]): JobStep[] {
  const out = cur.map((s) => ({ ...s }));
  for (const s of inc) {
    const text = s.text ? clean(s.text, 160) : '';
    let t = s.id ? out.find((x) => x.id === s.id) : undefined;
    if (!t && text) t = out.find((x) => x.text.toLowerCase() === text.toLowerCase());
    if (!t) {
      if (!text || out.length >= MAX_STEPS) continue;
      out.push({ id: s.id && /^[a-z0-9_-]{1,20}$/i.test(s.id) ? s.id : `s${out.length + 1}`, text, state: s.state ?? 'pending', ...(s.result ? { result: clean(s.result, 200) } : {}), ...(s.kind ? { kind: s.kind } : {}) });
      continue;
    }
    if (text) t.text = text;
    if (s.state) t.state = s.state;
    if (s.result !== undefined) t.result = clean(s.result, 200);
    if (s.kind) t.kind = s.kind;
  }
  return out;
}

const stateSig = (steps: JobStep[]) => steps.map((s) => `${s.id}:${s.state}`).join(',');

/**
 * Apply one `job_update`. Finds the job (by id, else the open job this ask matches, else the only open one), creates one when none matches
 * (never more than MAX_OPEN_JOBS per conversation), merges steps, and when a blocker is named picks the resolver through the repetition guard
 * and records it in `tried`. Progress (a step moved on, or a blocker named) resets the stall counter.
 */
export async function applyUpdate(store: JobStore, who: { conversationId: string; userId: string }, u: JobUpdate): Promise<UpdateOutcome> {
  const open = await store.listOpen(who.conversationId);
  let job: Job | undefined;
  if (u.jobId) {
    const j = await store.get(u.jobId);
    if (!j || j.conversationId !== who.conversationId) return { ok: false, code: 'not_found', message: 'That job was not found. Use the id from the snapshot.' };
    if (!OPEN_STATUSES.includes(j.status)) return { ok: false, code: 'closed', message: 'That job is already closed. Start a new one only if the owner asks for something new.' };
    job = j;
  } else if (u.goal) job = open.find((j) => sameAsk(j.goal, u.goal!));
  else if (open.length === 1) job = open[0];
  let created = false;
  if (!job) {
    if (!u.goal) return { ok: false, code: 'no_goal', message: open.length ? 'Say which job (jobId) or give the goal of a new one.' : 'A new job needs a goal in the owner\'s words.', ...(open.length ? { open } : {}) };
    if (open.length >= MAX_OPEN_JOBS) return { ok: false, code: 'too_many_open', message: `There are already ${MAX_OPEN_JOBS} open jobs. Finish, cancel or update one of them instead (job_close or job_update with its jobId).`, open };
    job = await store.create({ conversationId: who.conversationId, userId: who.userId, goal: clean(u.goal, 200), status: 'planning' });
    created = true;
  }
  const before = stateSig(job.steps), doneBefore = doneCount(job.steps);
  if (u.goal && !created) job.goal = clean(u.goal, 200);
  if (u.steps?.length) job.steps = mergeSteps(job.steps, u.steps);
  if (u.nextAction !== undefined) job.nextAction = clean(u.nextAction, 200);
  const progressed = created || stateSig(job.steps) !== before;

  let resolution: Resolution | undefined;
  if (u.blocker) {
    resolution = nextResolver(job, u.blocker.kind);
    job.blocker = { kind: u.blocker.kind, detail: clean(u.blocker.detail ?? '', 240), resolver: resolution.resolver, since: job.blocker?.kind === u.blocker.kind ? job.blocker.since : store.now().toISOString() };
    job.tried = [...job.tried, { kind: u.blocker.kind, resolver: resolution.resolver, at: store.now().toISOString(), done: doneCount(job.steps) }].slice(-24);
    job.status = u.status && OPEN_STATUSES.includes(u.status) ? u.status : OWNER_KINDS.has(u.blocker.kind) ? 'waiting_on_owner' : 'blocked';
  } else {
    if (u.blocker === null || u.status === 'working' || doneCount(job.steps) > doneBefore) job.blocker = null; // a step finishing, or the model saying so, clears it; a failed step does not
    if (u.status && OPEN_STATUSES.includes(u.status)) job.status = u.status;
    else if (job.status === 'planning' && job.steps.length) job.status = 'working';
    else if ((job.status === 'waiting_on_owner' || job.status === 'blocked') && !job.blocker) job.status = 'working';
  }
  job.stalled = progressed || u.blocker ? 0 : job.stalled;
  await store.save(job);
  return { ok: true, job, created, progressed, ...(resolution ? { resolution } : {}) };
}

export async function closeJob(store: JobStore, who: { conversationId: string }, o: { jobId?: string; status: 'done' | 'failed' | 'cancelled'; note?: string }): Promise<{ ok: true; job: Job } | { ok: false; message: string }> {
  const open = await store.listOpen(who.conversationId);
  const job = o.jobId ? await store.get(o.jobId) : open.length === 1 ? open[0] : null;
  if (!job || job.conversationId !== who.conversationId) return { ok: false, message: open.length > 1 ? 'Say which job (jobId) to close.' : 'No open job to close.' };
  if (!OPEN_STATUSES.includes(job.status)) return { ok: true, job }; // closing twice is harmless
  job.status = o.status;
  job.steps = job.steps.map((s) => (s.state === 'pending' || s.state === 'doing' ? { ...s, state: o.status === 'done' ? 'done' : 'skipped' } : s));
  job.blocker = null;
  job.nextAction = o.note ? clean(o.note, 200) : '';
  job.closedAt = store.now().toISOString();
  await store.save(job);
  return { ok: true, job };
}

/**
 * End-of-turn rule: a job in `working` must show progress or an explicit blocker. A turn that took action but recorded neither bumps the
 * stall counter; the second one in a row turns it into an explicit `no_progress` blocker (so the next turn changes strategy). Returns the
 * job when it just became blocked (the caller records an incident).
 */
export async function enforceProgress(store: JobStore, conversationId: string, o: { tookAction: boolean; updatedThisTurn: boolean }): Promise<{ stalledJob?: Job }> {
  if (o.updatedThisTurn || !o.tookAction) return {};
  const jobs = (await store.listOpen(conversationId)).filter((j) => j.status === 'working');
  let blocked: Job | undefined;
  for (const j of jobs) {
    j.stalled += 1;
    if (j.stalled >= 2) {
      const r = nextResolver(j, 'no_progress');
      j.blocker = { kind: 'no_progress', detail: 'Two turns in a row took action without recording progress.', resolver: r.resolver, since: store.now().toISOString() };
      j.tried = [...j.tried, { kind: 'no_progress' as const, resolver: r.resolver, at: store.now().toISOString(), done: doneCount(j.steps) }].slice(-24);
      j.status = 'blocked'; j.stalled = 0;
      blocked = j;
    }
    await store.save(j);
  }
  return blocked ? { stalledJob: blocked } : {};
}

/** Retry one failed internal step. Outbound steps are refused (a message that went out must never go out again); each attempt has an idempotency key, so a repeated call for the same attempt does nothing. */
export async function retryStep(store: JobStore, who: { conversationId: string }, o: { jobId?: string; stepId: string }): Promise<{ ok: true; job: Job; key: string; step: JobStep } | { ok: false; message: string }> {
  const open = await store.listOpen(who.conversationId);
  const job = o.jobId ? await store.get(o.jobId) : open.length === 1 ? open[0] : null;
  if (!job || job.conversationId !== who.conversationId || !OPEN_STATUSES.includes(job.status)) return { ok: false, message: 'No open job to retry a step of.' };
  const step = job.steps.find((s) => s.id === o.stepId);
  if (!step) return { ok: false, message: 'That step is not in the job.' };
  if (step.kind === 'outbound') return { ok: false, message: 'That step sends a message to a person. I will not retry it: if it already went out, sending again would double it. Check the agent\'s activity instead.' };
  if (step.state !== 'failed') return { ok: false, message: `That step is ${step.state}, not failed, so there is nothing to retry.` };
  if ((step.attempts ?? 0) >= 3) return { ok: false, message: 'That step has already been tried three times. Change approach or report the problem instead of retrying.' };
  const key = `${job.id}:${step.id}:${(step.attempts ?? 0) + 1}`;
  step.state = 'pending'; step.attempts = (step.attempts ?? 0) + 1;
  job.tried = [...job.tried, { kind: 'tool_error' as const, resolver: 'retry_once', at: store.now().toISOString(), done: doneCount(job.steps) }].slice(-24);
  await store.save(job);
  return { ok: true, job, key, step };
}
