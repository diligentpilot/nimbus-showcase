import { z } from 'zod';
import { scoped } from '../../tenancy/scope.js';
import { BLOCKER_KINDS, JobStore, STEP_STATES, applyUpdate, blockerWords, closeJob, doneCount, ownerLine, retryStep, type Job } from '../jobs.js';
import { IncidentStore, FLAGGED_NOTE, redactIncidentText } from '../incidents.js';
import { defineTool, type ToolContext, type ToolDef } from './registry.js';

// The job ledger and self-diagnosis tools (unit 6.7). job_update and job_close only record state in the assistant's own table; nothing here
// sends, deletes or changes consent. The diagnosis tools are read-only, workspace scoped and secret-free; recent_issues is for owner/admin.

const stores = (ctx: ToolContext) => ({ jobs: new JobStore(ctx.db, ctx.workspaceId, ctx.now), incidents: new IncidentStore(ctx.db, ctx.workspaceId, ctx.now) });
const view = (j: Job) => ({
  jobId: j.id, goal: j.goal, status: j.status, steps: j.steps.map((s) => ({ id: s.id, text: s.text, state: s.state, ...(s.result ? { result: s.result } : {}), ...(s.kind ? { kind: s.kind } : {}) })),
  blocker: j.blocker, nextAction: j.nextAction, line: ownerLine(j),
});

/** Which tools were called in this turn: the route reads this to enforce "a job that took action must show progress". */
export const JOB_TOOL_NAMES = ['job_update', 'job_close'] as const;

const stepInput = z.object({
  id: z.string().max(20).optional().describe('Step id from the ledger (s1, s2...). Leave out for a new step.'),
  text: z.string().max(160).optional().describe('What the step is, in plain words.'),
  state: z.enum(STEP_STATES).optional(),
  result: z.string().max(200).optional().describe('One line on what happened.'),
  kind: z.enum(['internal', 'outbound']).optional().describe('outbound = it sends a message to a person (never retried automatically).'),
});

const job_update = defineTool({
  name: 'job_update', pack: 'core', risk: 'write-internal', needsApproval: false, minRole: 'member',
  description: 'Keep the job ledger up to date. Call it at the END of each step you take for a task the owner asked for: first to open the job (goal in the owner\'s words plus the steps), then to mark steps done or failed, name what blocks it (blocker kind plus a short detail) or set the next action. A new ask that matches an open job updates that job; there are never more than 2 open jobs. When you name a blocker the result tells you which resolver to use and never repeats one that already failed without progress.',
  input: z.object({
    jobId: z.string().max(40).optional(),
    goal: z.string().max(200).optional().describe('What the owner wants, in their words. Required to open a job.'),
    status: z.enum(['planning', 'working', 'waiting_on_owner', 'blocked']).optional(),
    steps: z.array(stepInput).max(12).optional(),
    nextAction: z.string().max(200).optional(),
    blocker: z.object({ kind: z.enum(BLOCKER_KINDS), detail: z.string().max(240).optional() }).nullable().optional().describe('What is stopping progress. null clears it.'),
  }),
  summarize: (a) => `Update the job${a.goal ? `: ${a.goal.slice(0, 60)}` : ''}`,
  summarizeResult: (d) => (d.ok === false ? d.message : d.line),
  async execute(a, ctx) {
    const { jobs } = stores(ctx);
    const r = await applyUpdate(jobs, { conversationId: ctx.conversationId, userId: ctx.userId }, a);
    if (!r.ok) return { ok: false, code: r.code, message: r.message, ...(r.open ? { openJobs: r.open.map(view) } : {}) };
    ctx.turn.jobUpdated = true;
    return {
      ok: true, created: r.created, progressed: r.progressed, ...view(r.job),
      ...(r.resolution ? { resolver: r.resolution.resolver, doNow: r.resolution.instruction, ...(r.resolution.repeated ? { note: 'This blocker was already answered this way without progress, so the strategy changed.' } : {}), ...(r.resolution.escalate ? { escalate: 'Stop repeating. Be honest about what is stuck; call report_gap if the product cannot do it.' } : {}) } : {}),
    };
  },
});

const job_close = defineTool({
  name: 'job_close', pack: 'core', risk: 'write-internal', needsApproval: false, minRole: 'member',
  description: 'Close a job: done (the goal is reached and a result says so), failed (it cannot be done; say why in the note) or cancelled (the owner dropped it). Never mark done on a guess.',
  input: z.object({ jobId: z.string().max(40).optional(), status: z.enum(['done', 'failed', 'cancelled']), note: z.string().max(200).optional() }),
  summarize: (a) => `Close the job as ${a.status}`,
  summarizeResult: (d) => (d.ok === false ? d.message : d.line),
  async execute(a, ctx) {
    const { jobs } = stores(ctx);
    const r = await closeJob(jobs, { conversationId: ctx.conversationId }, a);
    if (!r.ok) return { ok: false, message: r.message };
    ctx.turn.jobUpdated = true;
    return { ok: true, ...view(r.job) };
  },
});

const diagnose_job = defineTool({
  name: 'diagnose_job', pack: 'core', risk: 'read', needsApproval: false, minRole: 'viewer',
  description: 'Why is this job not progressing? Returns the last failed step, the blocker, what was already tried (so you do not repeat it) and the next resolver to use. Read-only.',
  input: z.object({ jobId: z.string().max(40).optional() }),
  summarize: () => 'Look at why the job is stuck',
  summarizeResult: (d) => d.summary,
  async execute(a, ctx) {
    const { jobs, incidents } = stores(ctx);
    const open = await jobs.listOpen(ctx.conversationId);
    const j = a.jobId ? await jobs.get(a.jobId) : open[0] ?? (await jobs.listRecent(ctx.conversationId, 1))[0];
    if (!j || j.conversationId !== ctx.conversationId) return { summary: 'No job to look at.', found: false };
    const failed = [...j.steps].reverse().find((s) => s.state === 'failed');
    const done = doneCount(j.steps);
    const tried = j.tried.filter((t) => t.done === done).map((t) => ({ blocker: t.kind, resolver: t.resolver, at: t.at }));
    const inc = (await incidents.list({ status: 'open', limit: 50 })).filter((i) => i.jobId === j.id)[0];
    return {
      found: true, summary: `${ownerLine(j)}${failed ? `; last failed step: ${failed.text}` : ''}`, ...view(j), lastFailedStep: failed ? { id: failed.id, text: failed.text, result: failed.result ?? null, attempts: failed.attempts ?? 0 } : null,
      triedWithoutProgress: tried, stalledTurns: j.stalled, blockerMeaning: j.blocker ? blockerWords(j.blocker.kind) : null, ...(inc ? { incidentId: inc.id } : {}),
    };
  },
});

const channel_health = defineTool({
  name: 'channel_health', pack: 'core', risk: 'read', needsApproval: false, minRole: 'viewer',
  description: 'Health of the sending channels: whether each is connected, whether the phone is linked (pairing), when something last went out, and the class of the last error. No secrets. Use it before saying a channel works or does not.',
  input: z.object({}),
  summarize: () => 'Check the channels',
  summarizeResult: (d) => d.summary,
  async execute(_a, ctx) {
    const rt = await ctx.runtime();
    const dry = rt.channels.dryRun;
    const pairing = ctx.services.whatsappPairing?.(ctx.workspaceId);
    const state = (ch: 'whatsapp' | 'email' | 'voice') => ch === 'whatsapp' ? (pairing === 'waiting' ? 'waiting_for_scan' : pairing === 'connected' || !dry.whatsapp ? 'connected' : 'not_connected') : !dry[ch] ? 'connected' : 'not_connected';
    const db = scoped(ctx.db, ctx.workspaceId);
    const out: Record<string, unknown> = {};
    for (const ch of ['whatsapp', 'email', 'voice'] as const) {
      const lastOk = (await db.query<{ ts: string }>(`SELECT max(ts) AS ts FROM events WHERE workspace_id = $WS AND kind IN ('message_sent','call_placed') AND channel = $1`, [ch]))[0]?.ts ?? null;
      const err = (await db.query<{ ts: string; payload: any }>(`SELECT ts, payload FROM events WHERE workspace_id = $WS AND kind = 'error' AND channel = $1 ORDER BY ts DESC LIMIT 1`, [ch]))[0];
      const errClass = err ? (/auth|token|unauthor|forbidden|401|403/i.test(JSON.stringify(err.payload)) ? 'credentials' : /timeout|timed out|ECONN|network|ENOTFOUND/i.test(JSON.stringify(err.payload)) ? 'network' : /rate|429|limit/i.test(JSON.stringify(err.payload)) ? 'rate_limit' : 'other') : null;
      out[ch] = { state: state(ch), pairing: ch === 'whatsapp' ? (pairing ?? 'not_applicable') : 'not_applicable', lastSuccess: lastOk ? new Date(lastOk).toISOString() : null, lastErrorClass: errClass, lastErrorAt: err ? new Date(err.ts).toISOString() : null };
    }
    const w = out.whatsapp as { state: string }, e = out.email as { state: string };
    return { ...out, summary: `WhatsApp ${w.state.replace(/_/g, ' ')}; email ${e.state.replace(/_/g, ' ')}.` };
  },
});

const recent_issues = defineTool({
  name: 'recent_issues', pack: 'core', risk: 'read', needsApproval: false, minRole: 'admin',
  description: 'The last problems Nimbus ran into in this business (kind, how often, status) and whether the team has looked at them. For the owner or an admin who asks "what went wrong". Short summaries only.',
  input: z.object({ limit: z.number().int().min(1).max(10).optional() }),
  summarize: () => 'Look at recent problems',
  summarizeResult: (d) => `${d.issues.length} recent ${d.issues.length === 1 ? 'issue' : 'issues'}`,
  async execute(a, ctx) {
    const { incidents } = stores(ctx);
    const list = await incidents.list({ limit: a.limit ?? 5 });
    return { issues: list.map((i) => ({ id: i.id, kind: i.kind, times: i.count, status: i.status, lastSeen: i.lastSeen })) };
  },
});

const retry_step = defineTool({
  name: 'retry_step', pack: 'core', risk: 'write-internal', needsApproval: false, minRole: 'member',
  description: 'Safely retry ONE failed internal step of the job (a lookup, a setup check, a draft). It never retries a step that sends a message (those are refused: a message that went out must not go out twice), tries each step at most 3 times, and each attempt has an idempotency key. It marks the step pending again: then do the step with the normal tool.',
  input: z.object({ jobId: z.string().max(40).optional(), stepId: z.string().max(20) }),
  summarize: () => 'Retry a failed step',
  summarizeResult: (d) => (d.ok === false ? d.message : 'Retrying the step'),
  async execute(a, ctx) {
    const { jobs } = stores(ctx);
    const r = await retryStep(jobs, { conversationId: ctx.conversationId }, a);
    if (!r.ok) return { ok: false, message: r.message };
    ctx.turn.jobUpdated = true;
    return { ok: true, idempotencyKey: r.key, step: { id: r.step.id, text: r.step.text, attempts: r.step.attempts }, doNow: 'Do this step again now with the right tool, then job_update its state.' };
  },
});

const report_gap = defineTool({
  name: 'report_gap', pack: 'core', risk: 'write-internal', needsApproval: false, minRole: 'member',
  description: 'The owner asked for something the product cannot do yet. Records it for the team (once) so it gets built. Say in the same answer what you cannot do, the closest thing you can do now, and that you flagged it. Never promise a date.',
  input: z.object({ what: z.string().min(3).max(200).describe('What the owner wanted, in a few words.'), closest: z.string().max(200).optional().describe('The closest thing you can do now.') }),
  summarize: (a) => `Flag a gap: ${a.what.slice(0, 60)}`,
  summarizeResult: (d) => d.summary,
  async execute(a, ctx) {
    const { jobs, incidents } = stores(ctx);
    const open = await jobs.listOpen(ctx.conversationId);
    const r = await incidents.record({
      kind: 'capability_gap', conversationId: ctx.conversationId, ...(open[0] ? { jobId: open[0].id } : {}), blocker: `gap:${redactIncidentText(a.what).toLowerCase().replace(/[^a-z ]/g, '').split(' ').filter((w) => w.length > 3).slice(0, 5).join('-')}`,
      context: { steps: [], tools: [{ name: 'report_gap', ok: true, ms: 0 }], turn: { reason: 'stop', steps: 0, textChars: 0, model: '' }, messages: [{ role: 'user', text: a.what }], note: a.closest ? `closest: ${a.closest}` : '' },
    });
    ctx.turn.flagged = true;
    return { ok: true, incidentId: r.id, firstTime: r.created, summary: r.created ? 'Flagged for the team' : 'Already flagged', say: r.created ? FLAGGED_NOTE : 'Already flagged earlier: do not say it again, just say what you can do now.' };
  },
});

export const JOB_TOOLS: ToolDef[] = [job_update, job_close, diagnose_job, channel_health, recent_issues, retry_step, report_gap];
