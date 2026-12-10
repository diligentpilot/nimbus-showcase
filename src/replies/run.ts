// Writing and sending the queued replies (unit 11.2). One pass at a time per workspace; every send goes through the engine's
// policy gate with a send key, so a restart or a second pass cannot send the same reply twice.
import type { Db } from '../db.js';
import type { Engine } from '../engine.js';
import { afterCalls } from '../missions/calls.js';
import { settleAll } from '../missions/store.js';
import type { Action, Lead, LeadContext } from '../types.js';
import { decideReply, PILL_COUNT, type ReplyDecision, type ReplySources } from './decide.js';
import { unsupportedClaims } from './facts.js';
import { getSettingById, type ReplyChannel, type ReplySetting } from './store.js';

const STALE_MS = 5 * 60_000;
const RETRY_MS = 60_000;
const MAX_ATTEMPTS = 3;
const LIMITS = { whatsapp: { count: 30, ms: 3600_000 }, email: { count: 6, ms: 24 * 3600_000 }, instagram: { count: 10, ms: 3600_000 }, facebook: { count: 10, ms: 3600_000 } } as const;
const NO_REPLY = 'I could not write a reply to this message. Please answer it.';

interface Saved { d?: ReplyDecision; claims?: string[]; ownerNote?: string; followUp?: string; afterCall?: boolean; approvalId?: number; note?: string; approved?: boolean }
interface Run { id: string; lead_id: string; setting_id: string; channel: ReplyChannel; attempts: number; decision: Saved }

const queues = new WeakMap<Db, Map<string, Promise<unknown>>>();

export interface RunRepliesOpts {
  limit?: number;
  ownerAnsweredEmail?: (email: string, since: Date) => Promise<boolean>;
}

export function runReplies(engine: Engine, opts: RunRepliesOpts = {}): Promise<number> {
  const q = queues.get(engine.db) ?? new Map<string, Promise<unknown>>();
  queues.set(engine.db, q);
  const run = () => pass(engine, opts.limit ?? 20, opts.ownerAnsweredEmail);
  const next = (q.get(engine.workspaceId) ?? Promise.resolve()).then(run, run);
  q.set(engine.workspaceId, next.catch(() => undefined));
  return next;
}

async function pass(engine: Engine, limit: number, ownerAnsweredEmail?: RunRepliesOpts['ownerAnsweredEmail']): Promise<number> {
  await settleAll(engine.sdb, engine.now()); // nothing is answered for a mission that is over
  await afterCalls(engine); // written follow-ups to mission calls join the queue first
  await recover(engine);
  const attempted: string[] = [];
  for (let i = 0; i < limit; i++) {
    const claimed = await engine.sdb.query<Run>(
      `WITH next_run AS (
         SELECT r.id FROM reply_runs r
         WHERE r.workspace_id=$WS AND r.status='pending' AND r.due_at <= $1::timestamptz AND NOT (r.id = ANY($2::bigint[]))
           AND NOT EXISTS (SELECT 1 FROM reply_runs p WHERE p.workspace_id=$WS AND p.lead_id=r.lead_id AND p.status='running')
         ORDER BY r.due_at, r.id LIMIT 1
       )
       UPDATE reply_runs r SET status='running', claimed_at=$1::timestamptz, updated_at=$1::timestamptz
       FROM next_run WHERE r.workspace_id=$WS AND r.id=next_run.id AND r.status='pending'
       RETURNING r.id, r.lead_id, r.setting_id, r.channel, r.attempts, r.decision`,
      [engine.now().toISOString(), attempted]);
    const run = claimed[0];
    if (!run) break;
    attempted.push(run.id);
    try { await answer(engine, run, ownerAnsweredEmail); }
    catch (e) {
      console.error(`[replies] run ${run.id} in ${engine.workspaceId} failed:`, String(e));
      await retry(engine, run, String(e));
    }
  }
  return attempted.length;
}

/** A claim left behind by a process that died goes back in the queue, unless a newer message already replaced it. */
async function recover(engine: Engine): Promise<void> {
  const stale = new Date(engine.now().getTime() - STALE_MS).toISOString();
  await engine.sdb.query(
    `UPDATE reply_runs r SET status='cancelled', claimed_at=NULL WHERE r.workspace_id=$WS AND r.status='running' AND r.claimed_at < $1::timestamptz
       AND EXISTS (SELECT 1 FROM reply_runs p WHERE p.workspace_id=$WS AND p.lead_id=r.lead_id AND p.status='pending')`, [stale]);
  await engine.sdb.query(`UPDATE reply_runs SET status='pending', claimed_at=NULL WHERE workspace_id=$WS AND status='running' AND claimed_at < $1::timestamptz`, [stale]);
}

/** A reply the owner approved but that cannot go yet: send exactly this text later, without asking again. False when it cannot be queued. */
export async function requeueApproved(engine: Engine, runId: number, draft: { body: string; subject?: string; pills?: string[] }, due: Date): Promise<boolean> {
  const patch: Saved = { approved: true, claims: [], d: { action: 'reply', body: draft.body, ...(draft.subject ? { subject: draft.subject } : {}), ...(draft.pills?.length ? { pills: draft.pills } : {}) } };
  const r = await engine.sdb.query(
    `UPDATE reply_runs r SET status='pending', due_at=$2::timestamptz, decision = r.decision || $3::jsonb, claimed_at=NULL, updated_at=$4::timestamptz
     WHERE r.workspace_id=$WS AND r.id=$1 AND r.status='done'
       AND NOT EXISTS (SELECT 1 FROM reply_runs p WHERE p.workspace_id=$WS AND p.lead_id=r.lead_id AND p.status='pending') RETURNING r.id`,
    [runId, due.toISOString(), JSON.stringify(patch), engine.now().toISOString()]);
  return r.length > 0;
}

async function save(engine: Engine, run: Run, patch: Saved): Promise<void> {
  Object.assign(run.decision, patch);
  await engine.sdb.query(`UPDATE reply_runs SET decision=$2::jsonb, updated_at=$3::timestamptz WHERE workspace_id=$WS AND id=$1`,
    [run.id, JSON.stringify(run.decision), engine.now().toISOString()]);
}

async function end(engine: Engine, run: Run, status: 'done' | 'failed' | 'cancelled', error: string | null = null): Promise<void> {
  await engine.sdb.query(`UPDATE reply_runs SET status=$2, error=$3, claimed_at=NULL, updated_at=$4::timestamptz WHERE workspace_id=$WS AND id=$1 AND status='running'`,
    [run.id, status, error?.slice(0, 500) ?? null, engine.now().toISOString()]);
}

/** Back to the queue for later, unless a newer message has queued its own run meanwhile. */
async function requeue(engine: Engine, run: Run, due: Date, attempts: number, error: string | null = null): Promise<void> {
  const r = await engine.sdb.query(
    `UPDATE reply_runs SET status='pending', due_at=$2::timestamptz, attempts=$3, error=$4, claimed_at=NULL, updated_at=$5::timestamptz
     WHERE workspace_id=$WS AND id=$1 AND status='running'
       AND NOT EXISTS (SELECT 1 FROM reply_runs p WHERE p.workspace_id=$WS AND p.lead_id=$6 AND p.status='pending') RETURNING id`,
    [run.id, due.toISOString(), attempts, error?.slice(0, 500) ?? null, engine.now().toISOString(), run.lead_id]);
  if (!r.length) await end(engine, run, 'cancelled');
}

async function toOwner(engine: Engine, run: Run, reason: string, summary: string, status: 'done' | 'failed' = 'done'): Promise<void> {
  await engine.openHandoff(run.lead_id, reason, summary);
  await end(engine, run, status, status === 'failed' ? reason : null);
}

async function retry(engine: Engine, run: Run, error: string): Promise<void> {
  const attempts = Number(run.attempts) + 1;
  if (attempts >= MAX_ATTEMPTS) { await toOwner(engine, run, NO_REPLY, NO_REPLY, 'failed'); return; }
  await requeue(engine, run, new Date(engine.now().getTime() + RETRY_MS), attempts, error);
}

/** The setting that may still answer this run, or null when nothing should be sent. */
async function stillWanted(engine: Engine, run: Run): Promise<{ lead: Lead; setting: ReplySetting } | null> {
  const lead = await engine.getLead(run.lead_id);
  const setting = await getSettingById(engine.sdb, run.setting_id);
  if (!lead || !setting?.enabled || !setting.channels.includes(run.channel)) return null;
  if (lead.status === 'BOOKED' || lead.status === 'COMPLETED') return null;
  if (lead.status === 'DNC' && (await engine.honorOptOuts())) return null;
  if (await engine.hasOpenHandoff(lead.id)) return null;
  return { lead, setting };
}

const lastEventId = async (engine: Engine, leadId: string, where: string) =>
  Number((await engine.sdb.query<{ id: string | null }>(`SELECT max(id) AS id FROM events WHERE workspace_id=$WS AND lead_id=$1 AND ${where}`, [leadId]))[0]!.id ?? 0);

async function overLimit(engine: Engine, run: Run): Promise<boolean> {
  const limit = LIMITS[run.channel];
  const since = new Date(engine.now().getTime() - limit.ms).toISOString();
  const r = await engine.sdb.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_sent' AND channel=$2 AND ts > $3::timestamptz AND jsonb_exists(payload, 'replyRunId')`,
    [run.lead_id, run.channel, since]);
  return Number(r[0]!.n) >= limit.count;
}

export async function replySources(engine: Engine, setting: Pick<ReplySetting, 'instructions' | 'bookingLink'>, o: { ownerNote?: string; followUp?: string; afterCall?: boolean } = {}): Promise<ReplySources> {
  const facts = await engine.sdb.query<{ text: string }>(
    `SELECT text FROM memory_items WHERE workspace_id=$WS AND kind='fact' AND origin='owner' AND user_id IS NULL AND forgotten_at IS NULL ORDER BY created_at DESC LIMIT 50`);
  return { playbook: engine.playbookText(), ownerFacts: facts.map((f) => f.text), instructions: setting.instructions, bookingLink: setting.bookingLink, ...o };
}

/** One decision, asked once more when it states something found in no source. */
export async function checkedDecision(engine: Engine, lead: Lead, sources: ReplySources, context?: LeadContext): Promise<{ d: ReplyDecision; claims: string[] }> {
  const llm = engine.replyModel!;
  const ctx = context ?? (await engine.buildContext(lead));
  const ask = (fix?: string[]) => engine.metered(() => decideReply(llm, ctx, sources, engine.now(), fix));
  const claimsOf = (d: ReplyDecision) => (d.action === 'reply' ? unsupportedClaims(`${d.subject ?? ''}\n${d.body}`, sources) : []);
  // A button that states something found in no source is simply left off.
  const kept = (d: ReplyDecision): ReplyDecision => (d.action === 'reply' && d.pills ? { ...d, pills: d.pills.filter((p) => !unsupportedClaims(p, sources).length).slice(0, PILL_COUNT) } : d);
  const first = await ask();
  const bad = claimsOf(first);
  if (!bad.length) return { d: kept(first), claims: [] };
  const second = await ask(bad).catch(() => first);
  return { d: kept(second), claims: claimsOf(second) };
}

async function answer(engine: Engine, run: Run, ownerAnsweredEmail?: RunRepliesOpts['ownerAnsweredEmail']): Promise<void> {
  const wanted = await stillWanted(engine, run);
  if (!wanted) { await end(engine, run, 'cancelled'); return; }
  const { lead, setting } = wanted;
  // A send already started for this run (a retry or a restart): finish that same message, never write a new one.
  const started = (await engine.sdb.query(`SELECT 1 FROM outbound_messages WHERE workspace_id=$WS AND send_key IN ($1, $2) LIMIT 1`, [`reply:${run.id}`, `reply:${run.id}:hold`])).length > 0;
  if (!run.decision.approved && (!started || !run.decision.d)) {
    if (await overLimit(engine, run)) {
      await toOwner(engine, run, 'Too many automatic replies to this person', 'The reply agent has answered this person many times in a short while, so it has stopped. Please take a look.');
      return;
    }
    if (!engine.replyModel) { await toOwner(engine, run, NO_REPLY, NO_REPLY, 'failed'); return; }
    const heard = await lastEventId(engine, lead.id, `kind='message_received'`);
    const newest = await lastEventId(engine, lead.id, 'true');
    const sources = await replySources(engine, setting, { ownerNote: run.decision.ownerNote, followUp: run.decision.followUp, afterCall: run.decision.afterCall });
    const result = await checkedDecision(engine, lead, run.decision.afterCall ? { ...sources, channel: run.channel } : sources);
    // The world may have moved while the model was thinking.
    const answeredElsewhere = await lastEventId(engine, lead.id, `kind='message_sent' AND NOT jsonb_exists(payload, 'replyRunId')`);
    if ((await lastEventId(engine, lead.id, `kind='message_received'`)) !== heard || answeredElsewhere > newest || !(await stillWanted(engine, run))) {
      await end(engine, run, 'cancelled');
      return;
    }
    await save(engine, run, result);
  }
  const freshLead = (await engine.getLead(lead.id))!;
  if (run.channel === 'email' && freshLead.email) {
    const lastIn = (await engine.sdb.query<{ ts: string }>(`SELECT ts FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received' AND channel='email' ORDER BY id DESC LIMIT 1`, [lead.id]))[0]?.ts;
    const since = lastIn ? new Date(lastIn) : new Date(0);
    const checkFn = ownerAnsweredEmail ?? ((addr: string, s: Date) => engine.hasOwnerAnsweredEmail(addr, s));
    if (await checkFn(freshLead.email, since)) {
      await engine.log(lead.id, 'note', 'email', 'system', { text: 'Skipped reply: you already answered from your mailbox.' });
      await end(engine, run, 'cancelled');
      return;
    }
  }
  await act(engine, run, freshLead, setting);
}

async function agentExtra(engine: Engine, run: Run, setting: ReplySetting): Promise<Record<string, unknown>> {
  const name = setting.agentId ? (await engine.sdb.query<{ name: string }>(`SELECT name FROM agents WHERE workspace_id=$WS AND id=$1`, [setting.agentId]))[0]?.name : undefined;
  return { replyRunId: Number(run.id), ...(setting.agentId ? { agentId: setting.agentId } : {}), ...(name ? { agentName: name } : {}) };
}

async function message(engine: Engine, run: Run, body: string, subject?: string, pills?: string[]): Promise<Extract<Action, { type: 'send_message' }>> {
  let s: string | undefined;
  if (run.channel === 'email') {
    const last = (await engine.sdb.query<{ subject: string | null }>(
      `SELECT payload->>'subject' AS subject FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received' AND channel='email' ORDER BY id DESC LIMIT 1`, [run.lead_id]))[0]?.subject;
    s = last ? (/^re:/i.test(last) ? last : `Re: ${last}`) : subject || (run.decision.afterCall ? 'After our call' : 'Re: your message');
  }
  return { type: 'send_message', channel: run.channel, intent: 'reply', tag: 'reply', body, ...(s ? { subject: s.slice(0, 200) } : {}), ...(pills?.length ? { pills } : {}) };
}

async function act(engine: Engine, run: Run, lead: Lead, setting: ReplySetting): Promise<void> {
  const d = run.decision.d!;
  const claims = run.decision.claims ?? [];
  const alone = setting.autonomy === 'acts_alone' || run.decision.approved === true;
  switch (d.action) {
    case 'reply': {
      if (claims.length && alone) {
        await toOwner(engine, run, 'A reply needs your check', `Not sent, because it states ${claims.join(', ')}, which I cannot find in your information. The draft was: ${d.body}`);
        return;
      }
      const out = await engine.agentSend(lead, await message(engine, run, d.body, d.subject, d.pills), {
        forceApproval: !alone, useWriter: false, extra: await agentExtra(engine, run, setting), sendKey: `reply:${run.id}`,
      });
      if (out.result === 'approval') { await save(engine, run, { approvalId: out.approvalId }); await end(engine, run, 'done'); return; }
      if (out.result === 'sent' || out.result === 'unknown') { await end(engine, run, 'done'); return; } // unknown: the engine already asked the owner
      if (out.result === 'blocked') {
        const at = out.verdict?.retryAt;
        if (at) { await requeue(engine, run, new Date(Math.max(new Date(at).getTime(), engine.now().getTime() + RETRY_MS)), Number(run.attempts)); return; }
        await toOwner(engine, run, 'A reply could not be sent', `${out.verdict?.reason ?? 'It was blocked'}. The draft was: ${d.body}`);
        return;
      }
      if (out.retry === false) { await toOwner(engine, run, 'A reply could not be sent', `Please answer them yourself. The draft was: ${d.body}`, 'failed'); return; }
      await retry(engine, run, 'send failed');
      return;
    }
    case 'ask_owner': {
      const sources = await replySources(engine, setting, { ownerNote: run.decision.ownerNote });
      if (alone && d.holding && !unsupportedClaims(d.holding, sources).length) {
        await engine.agentSend(lead, await message(engine, run, d.holding), { forceApproval: false, useWriter: false, extra: await agentExtra(engine, run, setting), sendKey: `reply:${run.id}:hold` });
      }
      await toOwner(engine, run, 'The reply agent needs your answer', d.question);
      return;
    }
    case 'wait': {
      const at = new Date(d.until);
      if (setting.agentId) {
        await engine.sdb.query(`UPDATE agent_enrollments SET next_run_at=$3::timestamptz, updated_at=$4::timestamptz WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2 AND state='active'`,
          [setting.agentId, lead.id, at.toISOString(), engine.now().toISOString()]);
      }
      await engine.log(lead.id, 'note', run.channel, 'system', { text: `They asked to hear from you later: ${d.reason}` });
      await end(engine, run, 'done');
      await engine.sdb.query(
        `INSERT INTO reply_runs (workspace_id, lead_id, setting_id, channel, due_at, decision, created_at, updated_at)
         VALUES ($WS,$1,$2,$3,$4::timestamptz,$5::jsonb,$6::timestamptz,$6::timestamptz) ON CONFLICT (workspace_id, lead_id) WHERE status='pending' DO NOTHING`,
        [lead.id, setting.id, run.channel, at.toISOString(), JSON.stringify({ followUp: d.reason }), engine.now().toISOString()]);
      return;
    }
    case 'end': {
      if (setting.agentId) {
        await engine.sdb.query(`UPDATE agent_enrollments SET state='stopped', stop_reason='replied', next_run_at=NULL, updated_at=$3::timestamptz WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2 AND state='active'`,
          [setting.agentId, lead.id, engine.now().toISOString()]);
      }
      await engine.log(lead.id, 'note', run.channel, 'system', { text: `The conversation ended: ${d.reason}` });
      await end(engine, run, 'done');
      return;
    }
    case 'none':
      await engine.log(lead.id, 'note', run.channel, 'system', { text: `No reply needed: ${d.reason}` });
      await end(engine, run, 'done');
  }
}
