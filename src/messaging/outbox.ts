import type { ScopedDb } from '../tenancy/scope.js';
import type { ChannelAdapter, Lead, SendResult } from '../types.js';

export type SendOnce =
  | { kind: 'sent'; externalId?: string; replayed: boolean; pillsDropped?: boolean }
  | { kind: 'failed'; result: SendResult }
  | { kind: 'unknown'; becameUnknown?: boolean }
  | { kind: 'busy' };

const STALE_SENDING_MS = 5 * 60_000;

export async function sendOnce(
  sdb: ScopedDb,
  a: {
    key: string;
    lead: Lead;
    channel: 'email' | 'whatsapp' | 'voice';
    draft: { subject?: string; body: string; pills?: string[] };
    adapter: ChannelAdapter;
    /** How to ask the provider, when it is not a plain message (a call). */
    perform?: () => Promise<SendResult>;
    now: Date;
  },
): Promise<SendOnce> {
  const nowIso = a.now.toISOString();
  const inserted = await sdb.query<{ send_key: string }>(
    `INSERT INTO outbound_messages (workspace_id, send_key, lead_id, channel, state, draft, created_at, updated_at)
     VALUES ($WS, $1, $2, $3, 'sending', $4::jsonb, $5::timestamptz, $5::timestamptz)
     ON CONFLICT (workspace_id, send_key) DO NOTHING
     RETURNING send_key`,
    [a.key, a.lead.id, a.channel, JSON.stringify(a.draft), nowIso],
  );

  if (!inserted[0]) {
    const existing = (
      await sdb.query<{ state: string; external_id: string | null; updated_at: string }>(
        `SELECT state, external_id, updated_at FROM outbound_messages WHERE workspace_id=$WS AND send_key=$1`,
        [a.key],
      )
    )[0];
    if (!existing) return { kind: 'busy' };
    if (existing.state === 'sent') {
      return { kind: 'sent', ...(existing.external_id ? { externalId: existing.external_id } : {}), replayed: true };
    }
    if (existing.state === 'unknown') {
      return { kind: 'unknown', becameUnknown: false };
    }
    if (existing.state === 'sending') {
      const staleBefore = new Date(a.now.getTime() - STALE_SENDING_MS).toISOString();
      if (new Date(existing.updated_at).getTime() < a.now.getTime() - STALE_SENDING_MS) {
        const flipped = await sdb.query<{ send_key: string }>(
          `UPDATE outbound_messages
           SET state='unknown', error='stale sending claim', updated_at=$3::timestamptz
           WHERE workspace_id=$WS AND send_key=$1 AND state='sending' AND updated_at < $2::timestamptz
           RETURNING send_key`,
          [a.key, staleBefore, nowIso],
        );
        return { kind: 'unknown', becameUnknown: flipped.length > 0 };
      }
      return { kind: 'busy' };
    }
    // state === 'failed': re-claim for retry
    const claimed = await sdb.query<{ send_key: string }>(
      `UPDATE outbound_messages
       SET state='sending', draft=$2::jsonb, error=NULL, updated_at=$3::timestamptz
       WHERE workspace_id=$WS AND send_key=$1 AND state='failed'
       RETURNING send_key`,
      [a.key, JSON.stringify(a.draft), nowIso],
    );
    if (!claimed[0]) return { kind: 'busy' };
  }

  let res: SendResult;
  try {
    res = await (a.perform ? a.perform() : a.adapter.send(a.lead, a.draft));
  } catch (e) {
    const err = String((e as Error)?.message ?? e).slice(0, 500);
    await sdb.query(
      `UPDATE outbound_messages SET state='unknown', error=$2, updated_at=$3::timestamptz WHERE workspace_id=$WS AND send_key=$1`,
      [a.key, err, a.now.toISOString()],
    );
    return { kind: 'unknown', becameUnknown: true };
  }

  if (res.ok) {
    await sdb.query(
      `UPDATE outbound_messages SET state='sent', external_id=$2, error=NULL, updated_at=$3::timestamptz WHERE workspace_id=$WS AND send_key=$1`,
      [a.key, res.externalId ?? null, a.now.toISOString()],
    );
    return { kind: 'sent', ...(res.externalId ? { externalId: res.externalId } : {}), replayed: false, ...(res.pillsDropped ? { pillsDropped: true } : {}) };
  }

  if (res.uncertain) {
    await sdb.query(
      `UPDATE outbound_messages SET state='unknown', error=$2, updated_at=$3::timestamptz WHERE workspace_id=$WS AND send_key=$1`,
      [a.key, (res.error ?? 'uncertain send error').slice(0, 500), a.now.toISOString()],
    );
    return { kind: 'unknown', becameUnknown: true };
  }

  await sdb.query(
    `UPDATE outbound_messages SET state='failed', error=$2, updated_at=$3::timestamptz WHERE workspace_id=$WS AND send_key=$1`,
    [a.key, (res.error ?? 'send failed').slice(0, 500), a.now.toISOString()],
  );
  return { kind: 'failed', result: res };
}
