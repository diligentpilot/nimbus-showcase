import { existsSync, readFileSync, statSync } from 'node:fs';
import type { Db } from '../db.js';
import { ws } from '../tenancy/scope.js';
import { rowToEvent } from '../engine.js';
import { checkAction } from '../policy.js';
import type { Channel, Lead, LeadEvent } from '../types.js';
import { emailProviderFromEnv, eaConfig } from '../channels/emailingagents.js';
import { loadPlaybook } from '../agents/index.js';
import { whatsappHealth } from './whatsapp-health.js';
import { metaLeadsEnabled } from './meta-leads.js';
import type { UiCtx } from './ui-api.js';

// Read models for the redesigned operator UI: one conversation per person (a merged timeline across WhatsApp, email and
// calls), the Today numbers and the Setup checklist. Everything here is read-only. Text that came from outsiders (replies,
// transcripts, research) is returned as plain strings; the browser puts it on screen with textContent only.
// Nothing here returns an env value, key, token or secret.

type Env = Record<string, string | undefined>;

export const CONVERSATION_STATUSES = ['needs_you', 'you', 'waiting_ok', 'ai', 'new', 'booked', 'stopped'] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];
const STATUS_LABEL: Record<ConversationStatus, string> = {
  needs_you: 'Needs you', you: "You're replying", waiting_ok: 'Waiting for OK', ai: 'AI replying', new: 'New', booked: 'Booked', stopped: 'Stopped',
};
const CHANNELS: Channel[] = ['whatsapp', 'email', 'voice', 'instagram', 'facebook'];
const CHANNEL_WORD: Record<Channel, string> = { whatsapp: 'WhatsApp', email: 'Email', voice: 'Calls', instagram: 'Instagram', facebook: 'Facebook' };
export const TOOK_OVER_REASON = 'you took over';

const MAX_TIMELINE_EVENTS = 300;
const MAX_TRANSCRIPT_LINES = 200;
const likeEsc = (s: string) => s.replace(/[\\%_]/g, (c) => '\\' + c);
const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');
const oneLine = (v: unknown, n: number) => clip(typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '', n);
const iso = (v: unknown) => new Date(v as any).toISOString();

export function fmtWhen(d: Date | string, tz: string): string {
  try {
    return new Intl.DateTimeFormat('en-IN', { timeZone: tz, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(d));
  } catch {
    return new Date(d).toISOString();
  }
}

type Meeting = { startsAt: string | null; source: string | null; bookedAt: string; inPast: boolean };
type Learned = { interestLevel: string | null; summary: string | null; notes: string | null; budget: string | null; timeline: string | null; updatedAt: string | null };

/** The latest booking for a person, as the contact card shows it. startsAt is null when a meeting was booked without a time. */
export async function latestMeeting(db: Db, leadId: string, now: Date): Promise<Meeting | null> {
  db = ws(db);
  const r = (await db.query(`SELECT starts_at, source, created_at FROM bookings WHERE workspace_id=$WS AND lead_id=$1 ORDER BY id DESC LIMIT 1`, [leadId]))[0];
  if (!r) return null;
  const startsAt = r.starts_at ? iso(r.starts_at) : null;
  return { startsAt, source: r.source ? oneLine(r.source, 40) : null, bookedAt: iso(r.created_at), inPast: !!startsAt && new Date(startsAt).getTime() < now.getTime() };
}

/** What the latest call learned: the newest call_ended event that carried a qualification, else the copy kept on the lead. */
export async function latestLearned(db: Db, lead: Pick<Lead, 'id' | 'attrs'>): Promise<Learned | null> {
  db = ws(db);
  const row = (await db.query(`SELECT payload, ts FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='call_ended' AND payload->'qualification' IS NOT NULL ORDER BY ts DESC, id DESC LIMIT 1`, [lead.id]))[0];
  const fromLead = (lead.attrs ?? {}).qualification;
  const q = (row?.payload?.qualification ?? fromLead) as Record<string, unknown> | undefined;
  if (!q || typeof q !== 'object') return null;
  const at = row ? row.ts : (q as any).capturedAt;
  const out: Learned = {
    interestLevel: oneLine(q.interestLevel, 20).toLowerCase() || null, summary: oneLine(q.summary, 1200) || null, notes: oneLine(q.notes, 500) || null,
    budget: oneLine(q.budget, 200) || null, timeline: oneLine(q.timeline, 200) || null,
    updatedAt: at && !isNaN(new Date(at).getTime()) ? iso(at) : null,
  };
  return out.interestLevel || out.summary || out.notes || out.budget || out.timeline ? out : null;
}

/** Plain-language reason for a rule that held something back. `channel` makes "too soon after the last email" possible. */
export function plainReason(reason: string, channel?: string | null): string {
  const r = String(reason || '').toLowerCase();
  const word = channel === 'email' ? 'email' : channel === 'whatsapp' ? 'WhatsApp message' : channel === 'voice' ? 'call' : 'message';
  const pacing = /^(plan )?pacing:\s*(.+)$/i.exec(String(reason || ''));
  if (pacing) return pacing[2]!;
  if (r.includes('outside contact window')) return 'outside calling hours';
  if (r.includes('too soon after last touch')) return `too soon after the last ${word}`;
  if (r.includes('conversation reply cap')) return "we've already replied to them several times today";
  if (r.includes('daily touch cap')) return "we've already contacted them enough today";
  if (r.includes('max total touches')) return "we've already contacted them the maximum number of times";
  if (r.includes('email inbox daily cap')) return "today's email limit is used up";
  if (r.includes('whatsapp paused: repeated send errors')) return 'WhatsApp is paused after repeated errors';
  if (r.includes('whatsapp paused: many sends')) return 'WhatsApp is paused because many messages got no replies';
  if (r.includes('max whatsapp messages')) return "we've sent the most WhatsApp messages we allow to one person";
  if (r.includes('whatsapp daily cap')) return "today's WhatsApp limit for this number is used up";
  if (r.includes('whatsapp spacing')) return 'WhatsApp messages need a short gap between sends';
  if (r.includes('lead is dnc')) return 'they asked us to stop';
  if (r.includes('lead is booked')) return 'a meeting is already booked';
  if (r.includes('lead is completed')) return 'this conversation is closed';
  if (r.includes('suppression list')) return 'they asked us to stop';
  if (r.includes('not usable for this lead')) return `we can't use ${channel ? CHANNEL_WORD[channel as Channel]?.toLowerCase() ?? channel : 'that channel'} for this person (no contact detail, on the do-not-disturb list, or no consent)`;
  return oneLine(reason, 160) || 'a safety rule';
}

const sentence = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

function sourceLabel(lead: Lead): string {
  const a = (lead.attrs ?? {}) as Record<string, unknown>;
  const src = typeof a.source === 'string' ? a.source : typeof a.import_source === 'string' ? a.import_source : '';
  const map: Record<string, string> = {
    csv: 'a CSV file you uploaded', webhook: 'a form on your website', meta_ad: 'a Meta ad', admin_test: 'you added them by hand',
  };
  if (src && map[src]) return map[src]!;
  if (src) return oneLine(src, 60);
  return lead.consent === 'inbound' ? 'they contacted you first' : 'your list';
}

/** Parse "agent: ..." / "user: ..." transcript text into lines. Untrusted text, returned as plain strings. */
export function parseTranscript(text: unknown): { who: 'ai' | 'lead'; text: string }[] {
  if (typeof text !== 'string' || !text.trim()) return [];
  const out: { who: 'ai' | 'lead'; text: string }[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(assistant|agent|bot|ai|user|customer|lead|caller|human|person)\s*:\s*(.*)$/i.exec(line);
    if (m) {
      const who = /^(assistant|agent|bot|ai)$/i.test(m[1]!) ? 'ai' : 'lead';
      out.push({ who, text: clip(m[2], 1000) });
    } else if (out.length) {
      const last = out[out.length - 1]!;
      last.text = clip(last.text + ' ' + line, 1000);
    } else {
      out.push({ who: 'lead', text: clip(line, 1000) });
    }
    if (out.length >= MAX_TRANSCRIPT_LINES) break;
  }
  return out;
}

function dncText(reason: string): string {
  const r = reason.toLowerCase();
  if (/operator|by a human|by you|web ui/.test(r)) return 'You marked them do-not-contact';
  if (/asked to stop|unsubscribe|spam complaint|stop/.test(r)) return 'They asked us to stop';
  return 'Marked do-not-contact';
}

export interface TimelineItem {
  id: string;
  eid: number | null; // newest source event id (null for drafts): lets the browser tell what changed after a click
  type: 'message' | 'email' | 'call' | 'system' | 'draft';
  at: string;
  channel: Channel | null;
  direction: 'in' | 'out' | 'system';
  author: 'ai' | 'human' | 'lead' | 'system';
  label: string;
  text: string;
  dryRun: boolean;
  [k: string]: unknown;
}

/** Normalise raw events, pending drafts into the typed items the conversation screen draws. Oldest first. */
export function normaliseTimeline(
  events: LeadEvent[],
  drafts: any[],
  lead: Pick<Lead, 'name'>,
  dryRun: Partial<Record<Channel, boolean>>,
  tz: string,
): TimelineItem[] {
  const items: TimelineItem[] = [];
  const sys = (e: LeadEvent, text: string, tone: 'info' | 'warn' | 'good' | 'error' = 'info'): void => {
    items.push({ id: `e${e.id}`, eid: e.id, type: 'system', at: e.ts, channel: e.channel, direction: 'system', author: 'system', label: 'System', text, tone, dryRun: false });
  };
  const wasDry = (e: LeadEvent) => (e.payload as any)?.dryRun === true || (!!e.channel && (e.payload as any)?.dryRun === undefined && !!dryRun[e.channel]);
  const openCalls: TimelineItem[] = [];

  for (const e of events) {
    const p = (e.payload ?? {}) as Record<string, any>;
    const at = iso(e.ts);
    switch (e.kind) {
      case 'lead_created':
        // The header says where they came from; a quiet first line anchors the thread.
        items.push({ id: `e${e.id}`, eid: e.id, type: 'system', at, channel: null, direction: 'system', author: 'system', label: 'System', text: `${lead.name} arrived`, tone: 'info', dryRun: false });
        break;
      case 'message_sent': {
        const human = p.by === 'human';
        const email = e.channel === 'email';
        items.push({
          id: `e${e.id}`, eid: e.id, type: email ? 'email' : 'message', at, channel: e.channel, direction: 'out', author: human ? 'human' : 'ai',
          label: human ? 'You' : 'AI', text: clip(p.body, 5000), ...(email ? { subject: oneLine(p.subject, 200) } : {}),
          dryRun: wasDry(e), ...(p.conversational ? { quickReply: true } : {}),
        });
        break;
      }
      case 'message_received': {
        const email = e.channel === 'email';
        items.push({
          id: `e${e.id}`, eid: e.id, type: email ? 'email' : 'message', at, channel: e.channel, direction: 'in', author: 'lead', label: lead.name,
          text: clip(p.text, 5000), ...(email ? { subject: oneLine(p.subject, 200) } : {}), dryRun: false,
        });
        break;
      }
      case 'call_placed': {
        const it: TimelineItem = {
          id: `e${e.id}`, eid: e.id, type: 'call', at, channel: 'voice', direction: 'out', author: 'ai', label: 'AI', text: '', dryRun: wasDry(e),
          answered: null, durationSec: null, transcript: [], outcome: '', objective: oneLine(p.objective, 300), status: 'placed',
        };
        items.push(it);
        openCalls.push(it);
        break;
      }
      case 'call_ended': {
        const placed = openCalls.length ? openCalls.pop()! : null;
        const answered = p.answered === true;
        const q = p.qualification && typeof p.qualification === 'object' ? (p.qualification as Record<string, any>) : null;
        const fields = {
          answered, status: 'ended', endedAt: at, eid: e.id,
          durationSec: Number.isFinite(Number(p.durationSec)) && Number(p.durationSec) > 0 ? Number(p.durationSec) : null,
          transcript: parseTranscript(p.transcript),
          outcome: q?.summary ? oneLine(q.summary, 400) : answered ? 'Spoke with them' : 'Not answered',
          ...(q ? { qualification: { interest: oneLine(q.interestLevel, 30), budget: oneLine(q.budget, 120), timeline: oneLine(q.timeline, 120), summary: oneLine(q.summary, 400) } } : {}),
        };
        if (placed && new Date(e.ts).getTime() - new Date(placed.at).getTime() < 12 * 3600 * 1000) Object.assign(placed, fields);
        else items.push({ id: `e${e.id}`, type: 'call', at, channel: 'voice', direction: 'in', author: 'lead', label: lead.name, text: '', dryRun: false, objective: '', ...fields } as TimelineItem);
        break;
      }
      case 'policy_block': {
        const why = plainReason(String(p.reason ?? ''), e.channel);
        sys(e, p.by === 'human' ? `Not sent: ${why}` : `Held back: ${why}`, 'warn');
        break;
      }
      case 'error': {
        if (p.where === 'triage') sys(e, "Couldn't read their last message automatically", 'error');
        else sys(e, `Couldn't send${e.channel ? ' the ' + (e.channel === 'voice' ? 'call' : e.channel === 'email' ? 'email' : 'WhatsApp message') : ''}: ${oneLine(p.error ?? p.where, 160) || 'unknown error'}`, 'error');
        break;
      }
      case 'handoff': {
        if (p.action === 'opened') {
          const reason = oneLine(p.reason, 200);
          sys(e, reason.toLowerCase() === TOOK_OVER_REASON ? 'You took over from the AI' : `AI handed this over to you${reason ? `: ${reason}` : ''}`, 'warn');
        } else if (p.action === 'resolved') {
          const n = oneLine(p.note, 200);
          if (p.resolution === 'resume') sys(e, `You handed this back to the AI${n ? `. Your note: ${n}` : ''}`);
          else if (p.resolution === 'closed') sys(e, `You closed this as not interested${n ? `. Your note: ${n}` : ''}`);
        }
        break; // "inbound" while waiting: the message itself is already in the thread
      }
      case 'booked': {
        const when = p.startsAt && !isNaN(new Date(p.startsAt).getTime()) ? ` for ${fmtWhen(p.startsAt, tz)}` : '';
        sys(e, `Meeting booked${when}`, 'good');
        break;
      }
      case 'dnc':
        sys(e, dncText(String(p.reason ?? '')), 'warn');
        break;
      case 'decision':
        if (p.rejectedByHuman) sys(e, 'You discarded a draft');
        else if (typeof p.completed === 'string' && !/^closed by a human/.test(p.completed)) sys(e, `AI stopped following up: ${oneLine(p.completed, 200)}`);
        break;
      case 'note':
        if (p.text) sys(e, oneLine(p.text, 300));
        break;
      default:
        break; // wake, approval_pending (the draft itself is shown), research (shown in the header)
    }
  }

  for (const a of drafts) {
    const action = (a.action ?? {}) as Record<string, any>;
    const isCall = action.type === 'place_call';
    const channel: Channel = isCall ? 'voice' : action.channel === 'whatsapp' ? 'whatsapp' : 'email';
    const draft = (a.draft ?? {}) as Record<string, any>;
    items.push({
      id: `a${a.id}`, eid: null, type: 'draft', at: iso(a.created_at), channel, direction: 'out', author: 'ai', label: 'AI', approvalId: Number(a.id),
      kind: isCall ? 'call' : channel, subject: isCall ? '' : oneLine(draft.subject, 200), text: clip(isCall ? action.objective : draft.body, 5000),
      canEdit: !isCall, dryRun: !!dryRun[channel],
    });
  }

  const order = (x: TimelineItem) => (x.type === 'draft' ? Number.MAX_SAFE_INTEGER : (x.eid ?? 0));
  items.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime() || order(a) - order(b));
  return items;
}

function clipBrief(payload: Record<string, any> | null) {
  if (!payload) return null;
  const b = payload.brief && typeof payload.brief === 'object' ? payload.brief : payload;
  const s = (v: unknown, n: number) => clip(typeof v === 'string' ? v : '', n);
  const list = (v: unknown) => (Array.isArray(v) ? v.slice(0, 8).map((x) => s(x, 300)).filter(Boolean) : []);
  const brief = {
    companySummary: s(b.companySummary, 800), whatTheyDo: s(b.whatTheyDo, 600),
    recentSignals: (Array.isArray(b.recentSignals) ? b.recentSignals : []).slice(0, 6).map((x: any) => ({ text: s(x?.text, 300), sourceUrl: s(x?.sourceUrl, 500) })).filter((x: any) => x.text),
    likelyPainPoints: list(b.likelyPainPoints), personalizationHooks: list(b.personalizationHooks), doNotMention: list(b.doNotMention),
    confidence: s(b.confidence, 20),
    sources: (Array.isArray(b.sources) ? b.sources : []).slice(0, 6).map((x: any) => ({ title: s(x?.title, 200), url: s(x?.url, 500) })).filter((x: any) => x.url),
    researchedAt: s(b.researchedAt, 40),
  };
  return brief.companySummary || brief.whatTheyDo || brief.recentSignals.length ? brief : null;
}

type Base = { sql: string; params: unknown[] };

/** Leads joined with their open handoff and pending drafts; `cstatus` is the status chip key. */
function baseQuery(q: string, channel: string | null): Base {
  const where: string[] = ['l.workspace_id=$WS'];
  const params: unknown[] = [];
  if (q) {
    params.push(`%${likeEsc(q.toLowerCase())}%`);
    const i = params.length;
    let cond = `lower(l.name) LIKE $${i} OR lower(coalesce(l.company,'')) LIKE $${i} OR lower(coalesce(l.email,'')) LIKE $${i}`;
    const digits = q.replace(/\D/g, '');
    if (digits.length >= 3) { params.push(`%${digits}%`); cond += ` OR replace(coalesce(l.phone,''),'+','') LIKE $${params.length}`; }
    where.push(`(${cond})`);
  }
  if (channel) {
    params.push(channel);
    where.push(`EXISTS (SELECT 1 FROM events ev WHERE ev.workspace_id=$WS AND ev.lead_id = l.id AND ev.channel = $${params.length} AND ev.kind IN ('message_sent','message_received','call_placed','call_ended'))`);
  }
  const sql = `SELECT l.id, l.name, l.company, l.email, l.phone, l.status, l.consent, l.created_at,
      (SELECT starts_at FROM bookings b WHERE b.workspace_id=$WS AND b.lead_id = l.id ORDER BY b.id DESC LIMIT 1) AS meeting_at,
      oh.id AS oh_id, oh.reason AS oh_reason, coalesce(ap.n, 0) AS drafts,
      (SELECT max(e.ts) FROM events e WHERE e.workspace_id=$WS AND e.lead_id = l.id AND e.kind IN ('message_sent','message_received','call_placed','call_ended','handoff','booked','dnc')) AS last_at,
      CASE WHEN l.status IN ('DNC','COMPLETED') THEN 'stopped'
           WHEN l.status = 'BOOKED' THEN 'booked'
           WHEN oh.id IS NOT NULL AND lower(coalesce(oh.reason,'')) = '${TOOK_OVER_REASON}' THEN 'you'
           WHEN oh.id IS NOT NULL THEN 'needs_you'
           WHEN coalesce(ap.n, 0) > 0 THEN 'waiting_ok'
           WHEN l.status = 'ACTIVE' THEN 'ai'
           ELSE 'new' END AS cstatus
    FROM leads l
    LEFT JOIN handoffs oh ON oh.workspace_id=$WS AND oh.lead_id = l.id AND oh.status = 'open'
    LEFT JOIN (SELECT lead_id, count(*)::int AS n FROM approvals WHERE workspace_id=$WS AND status = 'pending' GROUP BY lead_id) ap ON ap.lead_id = l.id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`;
  return { sql, params };
}

function previewOf(e: LeadEvent, leadName: string): { text: string; channel: Channel | null } {
  const p = (e.payload ?? {}) as Record<string, any>;
  switch (e.kind) {
    case 'message_sent': return { text: `${p.by === 'human' ? 'You' : 'AI'}: ${oneLine(p.body ?? p.subject, 140)}`, channel: e.channel };
    case 'message_received': return { text: oneLine(p.text, 140), channel: e.channel };
    case 'call_placed': return { text: 'Calling them', channel: 'voice' };
    case 'call_ended': return { text: p.answered === true ? 'Call: spoke with them' : 'Call: not answered', channel: 'voice' };
    case 'booked': return { text: 'Meeting booked', channel: null };
    case 'dnc': return { text: dncText(String(p.reason ?? '')), channel: null };
    case 'handoff': return { text: p.action === 'opened' ? oneLine(p.reason, 140) : oneLine(p.text, 140), channel: null };
    default: return { text: leadName, channel: null };
  }
}

export async function listConversations(ctx: UiCtx, q: URLSearchParams) {
  const db = ws(ctx.db);
  const limit = Math.min(Math.max(Number(q.get('limit')) || 50, 1), 100);
  const offset = Math.max(Number(q.get('offset')) || 0, 0);
  const status = q.get('status') || '';
  const channel = q.get('channel') || '';
  const search = (q.get('q') || '').trim().slice(0, 100);
  if (status && status !== 'all' && !(CONVERSATION_STATUSES as readonly string[]).includes(status)) return { error: 'unknown status' } as const;
  if (channel && channel !== 'all' && !CHANNELS.includes(channel as Channel)) return { error: 'unknown channel' } as const;

  const base = baseQuery(search, channel && channel !== 'all' ? channel : null);
  const params = [...base.params];
  let filter = '';
  if (status && status !== 'all') { params.push(status); filter = `WHERE cstatus = $${params.length}`; }
  const total = Number((await db.query(`SELECT count(*)::int AS n FROM (${base.sql}) t ${filter}`, params))[0].n);
  const rows = await db.query(
    `SELECT * FROM (${base.sql}) t ${filter} ORDER BY (cstatus = 'needs_you') DESC, coalesce(last_at, created_at) DESC, id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  );
  const countRows = await db.query(`SELECT cstatus, count(*)::int AS n FROM (${base.sql}) t GROUP BY cstatus`, base.params);
  const counts: Record<string, number> = { all: 0 };
  for (const s of CONVERSATION_STATUSES) counts[s] = 0;
  for (const r of countRows) { counts[r.cstatus] = Number(r.n); counts.all += Number(r.n); }

  const latest = new Map<string, LeadEvent>();
  if (rows.length) {
    const ph = rows.map((_, i) => `$${i + 1}`).join(',');
    const ev = await db.query(
      `SELECT DISTINCT ON (lead_id) * FROM events WHERE workspace_id=$WS AND lead_id IN (${ph}) AND kind IN ('message_sent','message_received','call_placed','call_ended','booked','dnc')
       ORDER BY lead_id, ts DESC, id DESC`,
      rows.map((r) => r.id),
    );
    for (const r of ev) latest.set(r.lead_id, rowToEvent(r));
  }
  return {
    total, limit, offset, counts, paused: ctx.state.paused, dryRun: ctx.dryRun,
    conversations: rows.map((r) => {
      const e = latest.get(r.id);
      const pv = e ? previewOf(e, r.name) : { text: 'No messages yet', channel: null as Channel | null };
      const key = r.cstatus as ConversationStatus;
      return {
        leadId: r.id, name: clip(r.name, 200), company: r.company ? clip(r.company, 200) : null, phone: r.phone ?? null, email: r.email ?? null,
        status: key, statusLabel: key === 'stopped' && r.status === 'COMPLETED' ? 'Closed' : STATUS_LABEL[key],
        drafts: Number(r.drafts), needsYou: key === 'needs_you',
        lastAt: r.last_at ? iso(r.last_at) : null, createdAt: iso(r.created_at),
        lastChannel: pv.channel, preview: pv.text, meetingAt: r.meeting_at ? iso(r.meeting_at) : null,
      };
    }),
  };
}

async function channelStates(ctx: UiCtx, lead: Lead) {
  const { policy, engine, env } = ctx;
  const db = ws(ctx.db);
  const now = engine.now();
  const out: any[] = [];
  const base = (channel: Channel) => ({ channel, label: CHANNEL_WORD[channel], testMode: !!ctx.dryRun[channel] });
  const stopped = lead.status === 'DNC';
  for (const channel of ['whatsapp', 'email'] as const) {
    const st: any = { ...base(channel), usable: false, reason: null as string | null, note: null as string | null, retryAt: null as string | null };
    if (channel === 'email' && !lead.email) st.reason = 'No email address for this person';
    else if (channel === 'whatsapp' && !lead.phone) st.reason = 'No phone number for this person';
    else {
      const v = await checkAction(db, lead, { type: 'send_message', channel, intent: 'human reply', body: 'x' }, now, policy);
      if (v.ok) st.usable = true;
      else {
        const why = stopped ? 'they asked us to stop' : plainReason(v.reason, channel);
        st.reason = sentence(channel === 'whatsapp' && /not usable/.test(v.reason) ? "WhatsApp can't be used for this person (on the do-not-disturb list, or no consent)" : why);
        if (v.retryAt) st.retryAt = v.retryAt;
      }
    }
    if (channel === 'whatsapp' && st.usable && !ctx.dryRun.whatsapp && (env.WHATSAPP_MODE || 'cloud').toLowerCase() !== 'baileys') {
      // Official API: free-form text only works inside 24 hours of their last message; otherwise a pre-approved template goes out.
      const open = (await db.query(`SELECT 1 FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received' AND channel='whatsapp' AND ts > $2::timestamptz LIMIT 1`, [lead.id, new Date(now.getTime() - 24 * 3600e3).toISOString()])).length > 0;
      if (!open && !env.WHATSAPP_TEMPLATE_NAME) { st.usable = false; st.reason = 'Outside the 24-hour WhatsApp window, and no message template is set up'; }
      else if (!open) st.note = 'It has been over 24 hours since they wrote, so your approved template message goes out instead of your text.';
    }
    if (st.usable && st.testMode) st.note = 'Test mode: your message is recorded here but not sent.';
    out.push(st);
  }
  out.push({ ...base('voice'), usable: false, reason: 'Calling from here is not available yet. Use your own phone.', note: null, retryAt: null });
  return out;
}

export async function getConversation(ctx: UiCtx, leadId: string) {
  const { engine, env } = ctx;
  const db = ws(ctx.db);
  const tz = env.TZ || 'Asia/Kolkata';
  const lead = await engine.getLead(leadId);
  if (!lead) return null;
  const evRows = await db.query(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 ORDER BY ts DESC, id DESC LIMIT ${MAX_TIMELINE_EVENTS + 1}`, [lead.id]);
  const truncated = evRows.length > MAX_TIMELINE_EVENTS;
  const events = evRows.slice(0, MAX_TIMELINE_EVENTS).map(rowToEvent).reverse();
  const drafts = await db.query(`SELECT * FROM approvals WHERE workspace_id=$WS AND lead_id=$1 AND status='pending' ORDER BY id LIMIT 20`, [lead.id]);
  const handoff = await engine.getOpenHandoff(lead.id);
  const researchRow = await db.query(`SELECT payload FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='research' ORDER BY ts DESC, id DESC LIMIT 1`, [lead.id]);
  const bookings = await db.query(`SELECT starts_at, source, created_at FROM bookings WHERE workspace_id=$WS AND lead_id=$1 ORDER BY id DESC LIMIT 5`, [lead.id]);
  const meeting = await latestMeeting(db, lead.id, engine.now());
  const learned = await latestLearned(db, lead);
  const tookOver = !!handoff && handoff.reason.toLowerCase() === TOOK_OVER_REASON;
  const status: ConversationStatus =
    lead.status === 'DNC' || lead.status === 'COMPLETED' ? 'stopped' : lead.status === 'BOOKED' ? 'booked' : handoff ? (tookOver ? 'you' : 'needs_you') : drafts.length ? 'waiting_ok' : lead.status === 'ACTIVE' ? 'ai' : 'new';
  const a = (lead.attrs ?? {}) as Record<string, unknown>;
  return {
    lead: {
      id: lead.id, name: clip(lead.name, 200), company: lead.company ? clip(lead.company, 200) : null, phone: lead.phone, email: lead.email, status: lead.status,
      source: sourceLabel(lead), cameAt: lead.createdAt ? iso(lead.createdAt) : null,
      ...(typeof a.consent_text === 'string' ? { consentNote: oneLine(a.consent_text, 200) } : {}),
    },
    status, statusLabel: status === 'stopped' && lead.status === 'COMPLETED' ? 'Closed' : STATUS_LABEL[status],
    handoff: handoff ? { id: handoff.id, reason: oneLine(handoff.reason, 300), summary: clip(handoff.summary, 1500), createdAt: handoff.createdAt, tookOver } : null,
    paused: ctx.state.paused, dryRun: ctx.dryRun,
    research: clipBrief(researchRow[0]?.payload ?? null),
    bookings: bookings.map((b) => ({ startsAt: b.starts_at ? iso(b.starts_at) : null, source: b.source ?? null, bookedAt: iso(b.created_at) })),
    meeting, learned,
    channels: await channelStates(ctx, lead),
    timeline: normaliseTimeline(events, drafts, lead, ctx.dryRun, tz),
    truncated,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Today
// ---------------------------------------------------------------------------------------------------------------------
export async function needsYouCount(db: Db): Promise<number> {
  const r = await ws(db).query(
    `SELECT (SELECT count(*)::int FROM handoffs WHERE workspace_id=$WS AND status='open') + (SELECT count(DISTINCT lead_id)::int FROM approvals WHERE workspace_id=$WS AND status='pending') AS n`,
  );
  return Number(r[0].n);
}

export async function buildToday(ctx: UiCtx, startOfDay: Date) {
  const { engine } = ctx;
  const db = ws(ctx.db);
  const now = engine.now();
  const one = async (sql: string, p: unknown[] = []) => Number((await db.query(sql, p))[0].n);
  const dayAgo = new Date(now.getTime() - 24 * 3600e3).toISOString();
  const handoffs = await db.query(
    `SELECT h.*, l.name, l.company FROM handoffs h JOIN leads l ON l.workspace_id = h.workspace_id AND l.id = h.lead_id WHERE h.workspace_id=$WS AND h.status='open' ORDER BY h.created_at, h.id LIMIT 50`,
  );
  const lastCh = await db.query(
    `SELECT DISTINCT ON (lead_id) lead_id, channel FROM events WHERE workspace_id=$WS AND kind IN ('message_received','call_ended') AND lead_id IN (SELECT lead_id FROM handoffs WHERE workspace_id=$WS AND status='open') ORDER BY lead_id, ts DESC, id DESC`,
  );
  const lastChannel = new Map(lastCh.map((r) => [r.lead_id, r.channel]));
  const draftPeople = await db.query(
    `SELECT a.lead_id, l.name, count(*)::int AS n FROM approvals a JOIN leads l ON l.workspace_id = a.workspace_id AND l.id = a.lead_id WHERE a.workspace_id=$WS AND a.status='pending' GROUP BY a.lead_id, l.name ORDER BY min(a.id) LIMIT 5`,
  );
  const draftCount = await one(`SELECT count(*)::int AS n FROM approvals WHERE workspace_id=$WS AND status='pending'`);
  const draftPeopleCount = await one(`SELECT count(DISTINCT lead_id)::int AS n FROM approvals WHERE workspace_id=$WS AND status='pending'`);
  const next = await db.query(`SELECT min(run_at) AS at FROM wakeups WHERE workspace_id=$WS AND status='pending' AND run_at > $1::timestamptz`, [now.toISOString()]);
  const meetingRows = await db.query(
    `SELECT b.lead_id, l.name, l.company, b.starts_at, b.source FROM bookings b JOIN leads l ON l.workspace_id = b.workspace_id AND l.id = b.lead_id
     WHERE b.workspace_id=$WS AND b.starts_at > $1::timestamptz AND b.id = (SELECT max(id) FROM bookings WHERE workspace_id=$WS AND lead_id = b.lead_id) ORDER BY b.starts_at, b.id LIMIT 5`,
    [now.toISOString()],
  );
  return {
    paused: ctx.state.paused, dryRun: ctx.dryRun, approvalMode: ctx.approval,
    counts: {
      newLeadsToday: await one(`SELECT count(*)::int AS n FROM leads WHERE workspace_id=$WS AND created_at >= $1::timestamptz`, [startOfDay.toISOString()]),
      talkingNow: await one(
        `SELECT count(DISTINCT l.id)::int AS n FROM leads l JOIN events e ON e.workspace_id = l.workspace_id AND e.lead_id = l.id
         WHERE l.workspace_id=$WS AND l.status = 'ACTIVE' AND e.ts >= $1::timestamptz AND e.kind IN ('message_sent','message_received','call_placed','call_ended')
           AND NOT EXISTS (SELECT 1 FROM handoffs h WHERE h.workspace_id=$WS AND h.lead_id = l.id AND h.status = 'open')`, [dayAgo]),
      meetingsUpcoming: await one(`SELECT count(*)::int AS n FROM bookings b WHERE b.workspace_id=$WS AND b.starts_at > $1::timestamptz AND b.id = (SELECT max(id) FROM bookings WHERE workspace_id=$WS AND lead_id = b.lead_id)`, [now.toISOString()]),
    },
    needsYou: handoffs.map((h) => ({
      leadId: h.lead_id, name: clip(h.name, 200), company: h.company ? clip(h.company, 200) : null,
      reason: oneLine(h.reason, 300), summary: oneLine(String(h.summary ?? '').split('\n')[0], 200),
      since: iso(h.created_at), lastChannel: lastChannel.get(h.lead_id) ?? null,
      tookOver: String(h.reason ?? '').toLowerCase() === TOOK_OVER_REASON,
    })),
    drafts: { count: draftCount, people: draftPeopleCount, first: draftPeople.map((r) => ({ leadId: r.lead_id, name: clip(r.name, 200), count: Number(r.n) })) },
    needsYouCount: await needsYouCount(db),
    meetings: meetingRows.map((m) => ({ leadId: m.lead_id, name: clip(m.name, 200), company: m.company ? clip(m.company, 200) : null, startsAt: iso(m.starts_at), source: m.source ? oneLine(m.source, 40) : null })),
    nextAt: next[0]?.at ? iso(next[0].at) : null,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------------------------------------
type Detail = { label: string; value: string; ok?: boolean };

export async function buildSetup(ctx: UiCtx) {
  const { env, dryRun, db, policy, engine } = ctx;
  const set = (k: string) => !!(env[k] && env[k]!.trim());
  const provider = emailProviderFromEnv(env);
  let playbookChars = 0;
  let playbookPreview = '';
  try {
    const t = loadPlaybook(env as NodeJS.ProcessEnv); // newest saved playbook, else the file
    playbookChars = t.length;
    playbookPreview = t.replace(/\s+/g, ' ').trim().slice(0, 300);
  } catch { /* unreadable: treated as missing */ }

  const business = {
    id: 'business', title: 'Your business', done: set('COMPANY_NAME') && playbookChars > 50,
    summary: set('COMPANY_NAME') && playbookChars > 50 ? `${env.COMPANY_NAME!.trim().slice(0, 80)}` : 'Add your company name and your playbook',
    details: [
      { label: 'Company name', value: set('COMPANY_NAME') ? env.COMPANY_NAME!.trim().slice(0, 120) : 'Not set', ok: set('COMPANY_NAME') },
      { label: 'Sender name', value: set('SENDER_NAME') ? env.SENDER_NAME!.trim().slice(0, 120) : 'Not set', ok: set('SENDER_NAME') },
      { label: 'Founder name', value: set('FOUNDER_NAME') ? env.FOUNDER_NAME!.trim().slice(0, 120) : 'Not set', ok: set('FOUNDER_NAME') },
      { label: 'Playbook', value: playbookChars > 50 ? `Found, ${playbookChars} characters` : 'Not found or empty', ok: playbookChars > 50 },
    ] as Detail[],
    preview: playbookPreview,
    how: 'The playbook is the file playbook.md on the server (the offer, tone and proof points). Company, sender and founder names are settings: COMPANY_NAME, SENDER_NAME and FOUNDER_NAME. Ask your technical person to change them. Editing here comes later.',
  };

  const ea = provider === 'emailingagents' ? eaConfig(env) : null;
  const emailLive = !dryRun.email;
  const inboundOk = provider === 'emailingagents' ? set('EA_WEBHOOK_SECRET') : set('RESEND_WEBHOOK_SECRET');
  const email = {
    id: 'email', title: 'Email', done: emailLive && inboundOk,
    summary: emailLive ? (inboundOk ? 'Live' : 'Connected, but replies are not coming in yet') : 'Test mode: emails are recorded, not sent',
    details: [
      { label: 'Provider', value: provider === 'emailingagents' ? 'emailingagents' : 'Resend' },
      { label: 'Sending address', value: (provider === 'emailingagents' ? env.EA_INBOX_EMAIL : env.EMAIL_FROM)?.trim().slice(0, 160) || 'Not set', ok: !!(provider === 'emailingagents' ? env.EA_INBOX_EMAIL : env.EMAIL_FROM)?.trim() },
      { label: 'Mode', value: emailLive ? 'Live' : 'Test mode (nothing is sent)', ok: emailLive },
      { label: 'Replies and bounces', value: inboundOk ? 'Coming in' : 'Not connected: set the webhook secret and add the webhook', ok: inboundOk },
      { label: 'Daily limit', value: policy.emailDailyCapPerInbox ? `${policy.emailDailyCapPerInbox} emails per 24 hours` : 'No limit set' },
    ] as Detail[],
    problems: ea ? ea.problems.slice(0, 6) : [],
    testable: emailLive,
    how: provider === 'emailingagents'
      ? 'Add your emailingagents key, inbox and webhook secret to the server settings (docs/EMAILINGAGENTS.md), then restart.'
      : 'Add your Resend key, sending address and webhook secret to the server settings (docs/CHANNELS-SETUP.md), then restart.',
  };

  const wm = (env.WHATSAPP_MODE || 'cloud').toLowerCase();
  const mode = wm === 'baileys' ? 'baileys' : wm === 'off' || dryRun.whatsapp ? 'dry-run' : 'cloud';
  const waState = mode === 'baileys' ? (ctx.baileys?.status() ?? 'closed') : mode === 'cloud' ? 'cloud' : 'dry-run';
  const health = await whatsappHealth(db, policy, engine.now());
  const waDone = mode === 'cloud' || (mode === 'baileys' && waState === 'open');
  const whatsapp = {
    id: 'whatsapp', title: 'WhatsApp', done: waDone,
    summary: waDone ? (health.gate.ok ? 'Connected' : 'Connected, but paused') : mode === 'dry-run' ? 'Test mode: messages are recorded, not sent' : waState === 'logged_out' ? 'Logged out: needs a new scan' : 'Not connected yet',
    details: [
      { label: 'Connection', value: mode === 'cloud' ? 'Official WhatsApp Business API' : mode === 'baileys' ? 'Linked phone (unofficial, uses a spare number)' : 'Not connected (test mode)', ok: waDone },
      { label: 'Status', value: { open: 'Connected', connecting: 'Connecting', closed: 'Disconnected', logged_out: 'Logged out', cloud: 'Managed by Meta, no scan needed', 'dry-run': 'Messages are only recorded' }[waState] ?? waState },
      { label: 'Today', value: `${health.sentLast24h} of ${health.dailyCap} messages used` },
      { label: 'Sending', value: health.gate.ok ? 'Allowed' : `Paused: ${plainReason(health.gate.reason, 'whatsapp')}`, ok: health.gate.ok },
    ] as Detail[],
    pairing: mode === 'baileys' && waState !== 'open',
    paused: ctx.state.paused,
    how: mode === 'dry-run' ? 'Pair a spare number (docs/BAILEYS-SETUP.md) or add the official API keys (docs/CHANNELS-SETUP.md), then restart.' : '',
  };

  const vprov = (env.VOICE_PROVIDER || 'bolna').toLowerCase() === 'sarvam' ? 'sarvam' : 'bolna';
  const callsLive = !dryRun.voice;
  const number = (vprov === 'sarvam' ? env.SARVAM_AGENT_PHONE_NUMBER : env.VOICE_FROM_NUMBER)?.trim().slice(0, 40) || '';
  const calls = {
    id: 'calls', title: 'Calls', done: callsLive,
    summary: callsLive ? 'Live' : 'Test mode: calls are recorded, nobody is called',
    details: [
      { label: 'Provider', value: vprov === 'sarvam' ? 'Sarvam' : 'Bolna' },
      { label: 'Calling from', value: number || 'Not set', ok: !!number },
      { label: 'Mode', value: callsLive ? 'Live' : 'Test mode (nobody is called)', ok: callsLive },
    ] as Detail[],
    testable: callsLive,
    how: callsLive ? 'Use the test call button with your own phone number. Setup guides: docs/SARVAM-SETUP.md or docs/VOICE-SETUP.md.' : 'Add your calling provider details under Setup, then place a test call to your own phone. Setup guides: docs/SARVAM-SETUP.md or docs/VOICE-SETUP.md.',
  };

  const steps = [business, email, whatsapp, calls];
  const publicUrl = (env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const hooks: { label: string; path: string; note?: string }[] = [
    { label: 'Lead form (website, Zapier, Make)', path: '/webhooks/leads', note: 'Send the secret in the x-webhook-secret header or ?secret=' },
    provider === 'emailingagents' ? { label: 'Email replies (emailingagents)', path: '/webhooks/emailingagents' } : { label: 'Email replies (Resend)', path: '/webhooks/email' },
    { label: 'WhatsApp (official API)', path: '/webhooks/whatsapp' },
    vprov === 'sarvam' ? { label: 'Call results (Sarvam)', path: '/webhooks/sarvam', note: 'Add ?secret= with your Sarvam secret' } : { label: 'Call results (Bolna)', path: '/webhooks/voice', note: 'Add ?secret= with your Bolna secret' },
    { label: 'Mid-call tools', path: '/voice-tools' },
    { label: 'Meeting bookings (Cal.com)', path: '/webhooks/calcom' },
    ...(metaLeadsEnabled(env) ? [{ label: 'Meta lead ads', path: '/webhooks/meta-leads' }] : []),
  ];
  return {
    progress: { done: steps.filter((s) => s.done).length, total: steps.length },
    steps, publicUrl: publicUrl || null, webhooks: hooks,
    testMode: { email: !!dryRun.email, whatsapp: !!dryRun.whatsapp, voice: !!dryRun.voice },
  };
}
