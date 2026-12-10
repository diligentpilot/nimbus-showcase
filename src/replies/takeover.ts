// The owner writing to someone themselves (on the linked phone, or on Instagram or Facebook) takes the conversation over (units 11.2, 18).
import type { Engine } from '../engine.js';
import { settingFor, type ReplyChannel } from './store.js';

// Our own sends come back too, sometimes before their id has been saved.
const ECHO_WAIT_MS = 30_000;
const pause = () => new Promise<void>((r) => { setTimeout(r, ECHO_WAIT_MS).unref?.(); });

async function isOurs(engine: Engine, leadId: string, messageIds: string[]): Promise<boolean> {
  const sending = await engine.sdb.query(`SELECT 1 FROM outbound_messages WHERE workspace_id=$WS AND lead_id=$1 AND state='sending' LIMIT 1`, [leadId]);
  if (sending.length) return true;
  if (!messageIds.length) return false;
  const hit = await engine.sdb.query(
    `SELECT 1 FROM outbound_messages WHERE workspace_id=$WS AND lead_id=$1 AND external_id = ANY($2::text[])
     UNION ALL SELECT 1 FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_sent' AND payload->>'externalId' = ANY($2::text[]) LIMIT 1`, [leadId, messageIds]);
  return hit.length > 0;
}

export interface OwnerMessage { phone?: string; leadId?: string; channel?: ReplyChannel; text?: string; messageId?: string; messageIds?: string[] }

export async function ownerWrote(engine: Engine, m: OwnerMessage, wait: () => Promise<void> = pause): Promise<void> {
  const lead = m.leadId ? await engine.getLead(m.leadId) : m.phone ? await engine.findLead({ phone: m.phone }) : null;
  const ids = m.messageIds ?? (m.messageId ? [m.messageId] : []);
  if (!lead || (await isOurs(engine, lead.id, ids))) return;
  await wait();
  if (await isOurs(engine, lead.id, ids)) return;
  if (!(await settingFor(engine.sdb, lead.id, m.channel ?? 'whatsapp'))) return;
  await engine.openHandoff(lead.id, 'You wrote to them yourself, so the agent has stepped back.');
  await engine.sdb.query(`UPDATE reply_runs SET status='cancelled', updated_at=$2::timestamptz WHERE workspace_id=$WS AND lead_id=$1 AND status='pending'`, [lead.id, engine.now().toISOString()]);
}
