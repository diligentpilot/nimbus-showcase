// The queue of replies to write (unit 11.2). Filled when a message arrives, drained by src/replies/run.ts.
import type { Engine } from '../engine.js';
import type { Channel } from '../types.js';
import { settingFor, type ReplyChannel } from './store.js';
import { takeOn } from './strangers.js';

/** Wait this long after the last message, so three quick messages get one answer. */
export const QUIET_MS = 20_000;
/** A conversation counts as active this long after the person's last message. */
export const ACTIVE_MS = 48 * 3600 * 1000;

export async function enqueueReply(
  engine: Engine,
  a: { leadId: string; channel: ReplyChannel; triggerEventId: number | null; dueAt?: Date; ownerNote?: string; /** The written follow-up to a call that just ended. */ afterCall?: boolean },
): Promise<boolean> {
  const setting = await settingFor(engine.sdb, a.leadId, a.channel);
  if (!setting) return false;
  if (!(await takeOn(engine, a.leadId, setting))) return true; // covered, but over the new-person limit: saved, not queued
  if (a.triggerEventId !== null) {
    const seen = await engine.sdb.query(`SELECT 1 FROM reply_runs WHERE workspace_id=$WS AND lead_id=$1 AND trigger_event_id >= $2 LIMIT 1`, [a.leadId, a.triggerEventId]);
    if (seen.length) return true;
  }
  await withdrawDrafts(engine, a.leadId);
  const now = engine.now();
  const due = a.dueAt ?? new Date(now.getTime() + QUIET_MS);
  await engine.sdb.query(
    `INSERT INTO reply_runs (workspace_id, lead_id, setting_id, channel, trigger_event_id, due_at, decision, created_at, updated_at)
     VALUES ($WS,$1,$2,$3,$4,$5::timestamptz,$6::jsonb,$7::timestamptz,$7::timestamptz)
     ON CONFLICT (workspace_id, lead_id) WHERE status='pending'
     DO UPDATE SET setting_id=EXCLUDED.setting_id, channel=EXCLUDED.channel, trigger_event_id=coalesce(EXCLUDED.trigger_event_id, reply_runs.trigger_event_id),
                   due_at=EXCLUDED.due_at, decision=reply_runs.decision || EXCLUDED.decision, attempts=0, updated_at=EXCLUDED.updated_at`,
    [a.leadId, setting.id, a.channel, a.triggerEventId, due.toISOString(), JSON.stringify({ ...(a.ownerNote ? { ownerNote: a.ownerNote } : {}), ...(a.afterCall ? { afterCall: true } : {}) }), now.toISOString()],
  );
  return true;
}

/** A newer message makes an unapproved draft stale: it must never be sent. */
async function withdrawDrafts(engine: Engine, leadId: string): Promise<void> {
  const rejected = await engine.sdb.query<{ id: string }>(
    `UPDATE approvals SET status='rejected', decided_at=$2::timestamptz
     WHERE workspace_id=$WS AND lead_id=$1 AND status='pending'
       AND id IN (SELECT (decision->>'approvalId')::bigint FROM reply_runs WHERE workspace_id=$WS AND lead_id=$1 AND decision->>'approvalId' IS NOT NULL)
     RETURNING id`, [leadId, engine.now().toISOString()]);
  if (rejected.length) await engine.log(leadId, 'note', null, 'system', { text: 'A reply waiting for approval was withdrawn because they wrote again.' });
}

/** True while a reply is queued, or a covered conversation is still active: scheduled steps wait. */
export async function replyHold(engine: Engine, leadId: string): Promise<boolean> {
  const queued = await engine.sdb.query(`SELECT 1 FROM reply_runs WHERE workspace_id=$WS AND lead_id=$1 AND status IN ('pending','running') LIMIT 1`, [leadId]);
  if (queued.length) return true;
  // Messages that arrived before replies were switched on never had a run: those people carry on as before.
  if (!(await engine.sdb.query(`SELECT 1 FROM reply_runs WHERE workspace_id=$WS AND lead_id=$1 LIMIT 1`, [leadId])).length) return false;
  const since = new Date(engine.now().getTime() - ACTIVE_MS).toISOString();
  const last = await engine.sdb.query<{ channel: Channel }>(
    `SELECT channel FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received' AND ts > $2::timestamptz ORDER BY ts DESC, id DESC LIMIT 1`, [leadId, since]);
  return !!last[0] && !!(await settingFor(engine.sdb, leadId, last[0].channel));
}
