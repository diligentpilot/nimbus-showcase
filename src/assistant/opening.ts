import type { Db } from '../db.js';
import { scoped } from '../tenancy/scope.js';
import { sanitizeUntrusted } from './safety.js';

// The hybrid opening rule (docs/product/HOME-AGENT-CONCEPT.md, addendum). The server decides, the web only draws:
//  - welcome: the owner has been away more than AWAY_HOURS, or something needs them, or something they asked to watch moved, or there is news.
//  - resume : back soon and nothing new, so the thread stays where they left off.
// `greeting` says how the welcome opens: a briefing (what happened), a nudge (something needs you / a watch fired) or a plain greeting.

export const AWAY_HOURS = 4;
export const AWAY_MS = AWAY_HOURS * 3600_000;

export interface OpeningFacts {
  now: Date;
  /** When the owner last opened Home (null = never). */
  lastSeenAt: Date | null;
  /** When the last thread message was written (null = empty thread). */
  lastMessageAt: Date | null;
  needsOwner: { approvals: number; handoffs: number };
  /** Replies from people since `lastSeenAt` (all replies when never seen). */
  newReplies: number;
  watches: { id: string; text: string; leadId: string | null; leadName: string | null; replies: number }[];
}

export type OpeningReason = 'first_visit' | 'needs_owner' | 'watch' | 'new_replies' | 'away' | 'back_soon';
export interface Opening {
  mode: 'welcome' | 'resume';
  reason: OpeningReason;
  greeting: 'plain' | 'briefing' | 'nudge' | null;
  awayMinutes: number | null;
  awayThresholdHours: number;
  needsOwner: { approvals: number; handoffs: number; total: number };
  since: { at: string | null; replies: number };
  watches: { id: string; text: string; leadId: string | null; leadName: string | null; replies: number }[];
  /** One line for the arrival state. Plain English, built from counts only (never from outsider text). */
  briefing: string;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Pure decision: same facts, same answer. */
export function decideOpening(f: OpeningFacts): Opening {
  const total = f.needsOwner.approvals + f.needsOwner.handoffs;
  const hits = f.watches.filter((w) => w.replies > 0);
  const ref = f.lastSeenAt ?? f.lastMessageAt;
  const awayMs = ref ? Math.max(0, f.now.getTime() - ref.getTime()) : null;
  const away = awayMs !== null && awayMs > AWAY_MS;

  const parts: string[] = [];
  if (f.needsOwner.approvals) parts.push(`${plural(f.needsOwner.approvals, 'thing', 'things')} waiting for your OK`);
  if (f.needsOwner.handoffs) parts.push(`${plural(f.needsOwner.handoffs, 'person', 'people')} who need${f.needsOwner.handoffs === 1 ? 's' : ''} you`);
  if (f.newReplies) parts.push(`${plural(f.newReplies, 'new reply', 'new replies')}`);
  for (const w of hits.slice(0, 2)) parts.push(`${w.leadName ? sanitizeUntrusted(w.leadName).replace(/\s+/g, ' ').slice(0, 60) : 'Someone you are watching'} replied`);
  const briefing = parts.length ? `${f.lastSeenAt ? 'Since you were last here: ' : 'Right now: '}${parts.join(', ')}.` : '';

  const base = {
    awayMinutes: awayMs === null ? null : Math.round(awayMs / 60_000), awayThresholdHours: AWAY_HOURS,
    needsOwner: { ...f.needsOwner, total }, since: { at: f.lastSeenAt ? f.lastSeenAt.toISOString() : null, replies: f.newReplies }, watches: f.watches, briefing,
  };
  if (!f.lastSeenAt && !f.lastMessageAt) return { ...base, mode: 'welcome', reason: 'first_visit', greeting: parts.length ? 'briefing' : 'plain' };
  if (total > 0) return { ...base, mode: 'welcome', reason: 'needs_owner', greeting: 'nudge' };
  if (hits.length) return { ...base, mode: 'welcome', reason: 'watch', greeting: 'nudge' };
  if (f.newReplies > 0) return { ...base, mode: 'welcome', reason: 'new_replies', greeting: 'briefing' };
  if (away) return { ...base, mode: 'welcome', reason: 'away', greeting: 'plain' };
  return { ...base, mode: 'resume', reason: 'back_soon', greeting: null };
}

/** Collect the facts for one person in one workspace (all reads go through a ScopedDb). */
export async function gatherOpeningFacts(db: Db, workspaceId: string, userId: string, now: Date): Promise<OpeningFacts> {
  const s = scoped(db, workspaceId);
  const conv = (await s.query(`SELECT last_seen_at, (SELECT max(created_at) FROM chat_messages m WHERE m.workspace_id = $WS AND m.conversation_id = c.id) AS last_msg FROM chat_conversations c WHERE c.workspace_id = $WS AND c.user_id = $1`, [userId]))[0];
  const lastSeenAt: Date | null = conv?.last_seen_at ? new Date(conv.last_seen_at) : null;
  const lastMessageAt: Date | null = conv?.last_msg ? new Date(conv.last_msg) : null;
  const since = (lastSeenAt ?? new Date(0)).toISOString();
  const n = async (sql: string, p: unknown[] = []) => Number((await s.query(sql, p))[0]?.n ?? 0);
  const toolApprovals = await n(`SELECT count(*)::int AS n FROM assistant_pending WHERE workspace_id = $WS AND status = 'pending' AND expires_at > $1::timestamptz`, [now.toISOString()]);
  const draftApprovals = await n(`SELECT count(*)::int AS n FROM approvals WHERE workspace_id = $WS AND status = 'pending'`);
  const handoffs = await n(`SELECT count(*)::int AS n FROM handoffs WHERE workspace_id = $WS AND status = 'open'`);
  const newReplies = await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id = $WS AND kind = 'message_received' AND ts > $1::timestamptz`, [since]);
  const wrows = await s.query(
    `SELECT m.id, m.text, m.lead_id, l.name AS lead_name,
            (SELECT count(*)::int FROM events e WHERE e.workspace_id = $WS AND e.lead_id = m.lead_id AND e.kind = 'message_received' AND e.ts > $2::timestamptz) AS replies
       FROM memory_items m LEFT JOIN leads l ON l.id = m.lead_id AND l.workspace_id = $WS
      WHERE m.workspace_id = $WS AND m.kind = 'watch' AND m.forgotten_at IS NULL AND (m.user_id IS NULL OR m.user_id = $1) ORDER BY m.created_at, m.id LIMIT 20`,
    [userId, since],
  );
  return {
    now, lastSeenAt, lastMessageAt, needsOwner: { approvals: toolApprovals + draftApprovals, handoffs }, newReplies,
    watches: wrows.map((r) => ({ id: r.id, text: String(r.text).slice(0, 200), leadId: r.lead_id ?? null, leadName: r.lead_name ?? null, replies: Number(r.replies ?? 0) })),
  };
}

/** Record that the owner has now seen Home (called when the arrival state is shown or the owner sends a message). */
export async function markSeen(db: Db, workspaceId: string, userId: string, now: Date): Promise<void> {
  await scoped(db, workspaceId).query(`UPDATE chat_conversations SET last_seen_at = $1::timestamptz WHERE workspace_id = $WS AND user_id = $2`, [now.toISOString(), userId]);
}
