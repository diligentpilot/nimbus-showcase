import { createHash } from 'node:crypto';
import type { Db } from '../db.js';
import { looksLikeStop, type Engine } from '../engine.js';
import type { SocialInfo } from '../channels/zernio.js';
import { findSocialLead } from '../social/store.js';
import { admitStranger, automatedHeaders } from '../replies/strangers.js';
import { isSocial, type SocialChannel } from '../types.js';

export interface InboundMessage {
  channel: 'email' | 'whatsapp' | SocialChannel;
  /** Who and where, on Instagram or Facebook (they have no email or phone). */
  social?: SocialInfo;
  email?: string;
  phone?: string;
  text: string;
  providerMessageId?: string;
  subject?: string;
  /** The sender's display name, when the channel gives one. */
  name?: string;
  /** Mail headers, lower-cased names, when the provider sends them. */
  headers?: Record<string, string>;
  meta?: Record<string, unknown>;
}

export type Accepted =
  | { status: 'accepted'; key: string }
  | { status: 'duplicate' }
  | { status: 'unknown_sender' };

const acceptQueues = new WeakMap<Engine, Promise<unknown>>();

function serialize<T>(engine: Engine, fn: () => Promise<T>): Promise<T> {
  const prev = acceptQueues.get(engine) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.then(() => undefined, () => undefined);
  acceptQueues.set(engine, settled);
  return next;
}

// The Auto-Submitted header or the subject line decides, never the body, because real replies also mention being out of office. A message that asks us to stop
// is never treated as automatic. A missed auto-reply is handled like any reply; a real reply must never be filed away.
export function isAutomaticReply(m: InboundMessage): boolean {
  if (m.channel !== 'email' || looksLikeStop(m.text)) return false;
  const auto = m.headers?.['auto-submitted']?.trim().toLowerCase();
  if (auto && !auto.startsWith('no')) return true;
  return /^(automatic reply|out of office|auto-reply)\b/i.test((m.subject ?? '').trim());
}

export function acceptInbound(engine: Engine, m: InboundMessage): Promise<Accepted> {
  return serialize(engine, async () => {
    const known = m.social ? await findSocialLead(engine, m.social) : await engine.findLead({ email: m.email, phone: m.phone });
    const fromMailbox = m.meta?.fromMailbox === true;
    const lead = known ?? (await admitStranger(engine, m, { allowWithoutResponder: fromMailbox }));
    if (!lead) {
      if (isSocial(m.channel)) return { status: 'unknown_sender' };
      await engine.handleInbound({
        email: m.email,
        phone: m.phone,
        channel: m.channel,
        text: m.text,
        meta: m.meta,
      });
      return { status: 'unknown_sender' };
    }

    const now = engine.now();
    const nowIso = now.toISOString();
    const automatic = isAutomaticReply(m);
    const meta: Record<string, unknown> = {
      ...(m.meta ?? {}),
      ...(fromMailbox && !known ? { newlyAdmittedStranger: true } : {}),
      ...(m.providerMessageId ? { messageId: m.providerMessageId } : {}),
      ...(m.subject ? { subject: m.subject } : {}),
    };

    let dedupeKey: string;
    if (m.providerMessageId) {
      dedupeKey = `id:${m.providerMessageId}`;
    } else {
      const sender = (m.channel === 'email' ? m.email : m.phone)?.trim().toLowerCase() ?? lead.id;
      const hash = createHash('sha256').update(`${sender}\0${m.text.trim()}`).digest('hex');
      const cutoff = new Date(now.getTime() - 2 * 60 * 1000).toISOString();
      const recent = await engine.sdb.query(
        `SELECT 1 FROM inbound_messages
         WHERE workspace_id=$WS AND channel=$1 AND lead_id=$2 AND dedupe_key LIKE $3 AND received_at >= $4::timestamptz
         LIMIT 1`,
        [m.channel, lead.id, `h:${hash}:%`, cutoff],
      );
      if (recent.length > 0) return { status: 'duplicate' };
      dedupeKey = `h:${hash}:${now.getTime()}`;
    }

    const inserted = await engine.sdb.query<{ dedupe_key: string }>(
      `INSERT INTO inbound_messages (workspace_id, channel, dedupe_key, lead_id, text, meta, automatic, received_at)
       VALUES ($WS, $1, $2, $3, $4, $5::jsonb, $6, $7::timestamptz)
       ON CONFLICT (workspace_id, channel, dedupe_key) DO NOTHING
       RETURNING dedupe_key`,
      [m.channel, dedupeKey, lead.id, m.text, JSON.stringify(meta), automatic, nowIso],
    );
    if (!inserted[0]) return { status: 'duplicate' };
    return { status: 'accepted', key: dedupeKey };
  });
}

interface InboundRow {
  channel: 'email' | 'whatsapp' | SocialChannel;
  dedupe_key: string;
  lead_id: string;
  text: string;
  meta: Record<string, unknown>;
  automatic: boolean;
  attempts: number;
}

const processQueues = new WeakMap<Db, Map<string, Promise<unknown>>>();

// The webhook and the timer both ask for processing. One pass at a time per workspace (keyed on the database, so a
// rebuilt engine shares the queue); this assumes one server process, like the send lock.
export function processInbound(engine: Engine, opts?: { limit?: number }): Promise<number> {
  const queues = processQueues.get(engine.db) ?? new Map<string, Promise<unknown>>();
  processQueues.set(engine.db, queues);
  const run = () => processPass(engine, opts);
  const next = (queues.get(engine.workspaceId) ?? Promise.resolve()).then(run, run);
  queues.set(engine.workspaceId, next.catch(() => undefined));
  return next;
}

async function processPass(engine: Engine, opts?: { limit?: number }): Promise<number> {
  const limit = opts?.limit ?? 50;
  const now = engine.now();
  const nowIso = now.toISOString();
  const staleBefore = new Date(now.getTime() - 5 * 60 * 1000).toISOString();

  await engine.sdb.query(
    `UPDATE inbound_messages
     SET status='received', claimed_at=NULL
     WHERE workspace_id=$WS AND status='processing' AND claimed_at < $1::timestamptz`,
    [staleBefore],
  );

  let completed = 0;
  const attempted: string[] = [];
  for (let i = 0; i < limit; i++) {
    const claimed = await engine.sdb.query<InboundRow>(
      `WITH next_row AS (
         SELECT m.channel, m.dedupe_key
         FROM inbound_messages m
         WHERE m.workspace_id=$WS
           AND m.status='received'
           AND NOT ((m.channel || ':' || m.dedupe_key) = ANY($2::text[]))
           AND NOT EXISTS (
             SELECT 1 FROM inbound_messages p
             WHERE p.workspace_id=$WS AND p.lead_id=m.lead_id AND p.status='processing'
           )
         ORDER BY m.received_at ASC, m.dedupe_key ASC
         LIMIT 1
       )
       UPDATE inbound_messages m
       SET status='processing', claimed_at=$1::timestamptz
       FROM next_row
       WHERE m.workspace_id=$WS AND m.channel=next_row.channel AND m.dedupe_key=next_row.dedupe_key AND m.status='received'
       RETURNING m.channel, m.dedupe_key, m.lead_id, m.text, m.meta, m.automatic, m.attempts`,
      [nowIso, attempted],
    );
    const row = claimed[0];
    if (!row) break;

    const intakeKey = `${row.channel}:${row.dedupe_key}`;
    attempted.push(intakeKey);
    const meta: Record<string, unknown> = { ...(row.meta ?? {}), intakeKey };

    try {
      if (row.automatic) {
        await engine.log(row.lead_id, 'note', row.channel, 'in', {
          automatic: true,
          text: row.text,
          intakeKey,
          ...(meta.messageId ? { messageId: meta.messageId } : {}),
        });
      } else {
        await engine.handleInbound({
          leadId: row.lead_id,
          channel: row.channel,
          text: row.text,
          meta,
        });
      }
      await engine.sdb.query(
        `UPDATE inbound_messages
         SET status='done', done_at=$1::timestamptz, claimed_at=NULL, error=NULL
         WHERE workspace_id=$WS AND channel=$2 AND dedupe_key=$3`,
        [engine.now().toISOString(), row.channel, row.dedupe_key],
      );
      completed++;
    } catch (e) {
      const attempts = Number(row.attempts) + 1;
      const errMsg = String(e).slice(0, 500);
      if (attempts >= 5) {
        await engine.sdb.query(
          `UPDATE inbound_messages
           SET status='failed', attempts=$1, error=$2, done_at=$3::timestamptz, claimed_at=NULL
           WHERE workspace_id=$WS AND channel=$4 AND dedupe_key=$5`,
          [attempts, errMsg, engine.now().toISOString(), row.channel, row.dedupe_key],
        );
        await engine.openHandoff(
          row.lead_id,
          'inbound processing failed',
          'A message from this person could not be processed. Please read it and reply.',
        ).catch(() => undefined);
      } else {
        await engine.sdb.query(
          `UPDATE inbound_messages
           SET status='received', attempts=$1, error=$2, claimed_at=NULL
           WHERE workspace_id=$WS AND channel=$3 AND dedupe_key=$4`,
          [attempts, errMsg, row.channel, row.dedupe_key],
        );
      }
    }
  }
  return completed;
}
