import { randomBytes } from 'node:crypto';
import { missionRoutes } from './missions.js';
import type { Db } from '../db.js';
import { rowToEvent, rowToLead } from '../engine.js';
import { scoped } from '../tenancy/scope.js';
import { MAX_MEMORY_ITEMS, MEMORY_KINDS, MemoryError, MemoryStore, type MemoryItem, type MemoryKind } from '../assistant/memory.js';
import type { Channel, Lead, LeadEvent } from '../types.js';
import { buildReport } from '../ops/analytics.js';
import { fmtWhen, parseTranscript, plainReason, TOOK_OVER_REASON, needsYouCount } from '../ops/conversations.js';
import { localYmd, startOfLocalDay } from '../ops/ui-api.js';
import { emailProviderFromEnv } from '../channels/emailingagents.js';
import type { WorkspaceRuntimeManager } from '../runtime/workspaces.js';
import { importLeads, loadDnd, parseCsv, type Consent } from '../cli/import.js';
import { setTestContact } from '../ops/test-contact.js';
import { RateLimiter } from '../auth/rate-limit.js';
import { can, type Action } from './permissions.js';
import type { Actor } from './service.js';
import type { Role, ScopedDb } from '../tenancy/scope.js';
import { ackGate, ACK_VERSION, readSending, recentWarnings, recordAck, resumeWhatsapp, setHonorOptOuts, setPaceBursts, setSendingMode } from '../sending.js';
import { safeCapacity } from '../agents/pacing.js';
import { exportCallsCsv, getCallDetail, listCalls } from '../voice/calls.js';
import { creditsView } from '../credits/view.js';
import { isSocial, SOCIAL_NAME } from '../types.js';
import {
  CONFIDENCE_LEVELS,
  SOURCE_METHODS,
  enrichLead,
  getFacts,
  getResolvedFacts,
  getUsageSummary,
  listRuns,
  previewEnrichmentBatch,
  readEnrichmentSettings,
  resolveFactsByField,
  valuesConflict,
  writeEnrichmentSettings,
  type Confidence,
  type EnrichmentFact,
  type EnrichmentProvider,
  type EnrichmentSettings,
  type SourceMethod,
} from '../enrichment/index.js';

// Workspace-scoped data endpoints (unit 3.1), mounted by routes.ts under /api/v1/workspaces/:id/<sub>. Auth, membership (404 for
// non-members), CSRF and JSON-only bodies are handled by routes.ts before anything here runs; this module adds role gates, reads
// through a scoped Db ($WS on every statement) and the workspace's own engine, and writes audit rows. Text that came from outsiders
// (replies, transcripts) is returned as plain strings; clients must render it as text.

type Env = Record<string, string | undefined>;
export type DataResult = { status: number; body: unknown };
type Json = { ok: true; body: Record<string, unknown> } | { ok: false; status: number; error: string };

export interface DataRequest {
  wid: string;
  role: Role;
  actor: Actor;
  method: string;
  sub: string;
  rest: string[];
  query: URLSearchParams;
  json: () => Promise<Json>;
  /** Raw text body (CSV import). Reads at most `max` bytes; 413 when larger. Absent in unit tests that only exercise JSON routes. */
  raw?: (max: number) => Promise<{ ok: true; contentType: string; text: string } | { ok: false; status: number; error: string }>;
}

export interface WorkspaceDataDeps {
  db: Db;
  runtime: WorkspaceRuntimeManager;
  audit: (workspaceId: string | null, actor: Actor, action: string, target?: { type: string; id: string }, meta?: Record<string, unknown>) => Promise<void>;
  /** Agent routes (unit 3.2): built by the caller so this module does not depend on them. */
  agents?: { handle: (req: DataRequest) => Promise<DataResult> };
  /** The in-process pause flag of workspace `default` (it has no row-level pause; the legacy /admin pause owns it). */
  defaultPaused?: () => boolean;
  /** Shared rate limiter (people import). */
  limiter?: RateLimiter;
  /** Enrichment providers for this workspace (injected in tests to avoid real network/LLM calls). */
  enrichmentProviders?: (ws: string) => EnrichmentProvider[];
}

export const IMPORT_MAX_BYTES = 5 * 1024 * 1024;
export const IMPORT_MAX_ROWS = 5000;
const IMPORT_CONSENTS = ['inbound', 'existing_contact', 'cold'] as const;
const INVALID_REASONS: Record<string, string> = {
  'no valid email or phone': 'No valid email or phone number',
  'no email or phone': 'No email or phone number',
  'no name': 'No name',
};

const ok = (body: unknown, status = 200): DataResult => ({ status, body });
const fail = (status: number, error: string, extra: Record<string, unknown> = {}): DataResult => ({ status, body: { error, ...extra } });
const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');
const one = (v: unknown, n: number) => clip(typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '', n);
const iso = (v: unknown) => new Date(v as any).toISOString();
const likeEsc = (s: string) => s.replace(/[\\%_]/g, (c) => '\\' + c);
const intParam = (v: string | null, def: number, min: number, max: number) => { const n = Number(v); return Number.isFinite(n) && v !== null && v !== '' ? Math.min(Math.max(Math.trunc(n), min), max) : def; };

export const CONTACT_STATUSES = ['new', 'contacted', 'replied', 'meeting_booked', 'opted_out', 'customer'] as const;
const WEB_CHANNELS = ['whatsapp', 'email', 'call', 'instagram', 'facebook'] as const;
type WebChannel = (typeof WEB_CHANNELS)[number];
const toWeb = (c: Channel | null | undefined): WebChannel | undefined => (c === 'voice' ? 'call' : c === 'email' || c === 'whatsapp' || isSocial(c) ? c : undefined);
const CHANNEL_WORD: Record<Channel, string> = { whatsapp: 'WhatsApp message', email: 'email', voice: 'call', instagram: 'Instagram message', facebook: 'Facebook message' };
const written = (c: Channel | null | undefined, email: string) => (c === 'email' ? email : isSocial(c) ? SOCIAL_NAME[c] : 'WhatsApp');
const MSG_KINDS = `('message_sent','message_received','call_placed','call_ended')`;
export { MEMORY_KINDS };
const MEMORY_GROUP: Record<MemoryKind, 'business' | 'preferences' | 'people'> = { fact: 'business', watch: 'business', preference: 'preferences', contact_note: 'people' };
const MAX_REPLY = 5000;

const SOURCE_LABEL: Record<string, string> = { csv: 'CSV import', webhook: 'Website form', meta_ad: 'Meta ad', admin_test: 'Added by hand' };
function sourceOf(attrs: Record<string, unknown>, consent: string): string {
  const s = typeof attrs.source === 'string' ? attrs.source : typeof attrs.import_source === 'string' ? attrs.import_source : '';
  if (s) return SOURCE_LABEL[s] ?? one(s, 60);
  return consent === 'inbound' ? 'Contacted us first' : 'Your list';
}
function dncText(reason: string): string {
  const r = reason.toLowerCase();
  if (/operator|by a human|by you|web ui/.test(r)) return 'You marked them do-not-contact';
  if (/asked to stop|unsubscribe|spam complaint|stop/.test(r)) return 'They asked us to stop';
  return 'Marked do-not-contact';
}
const maskTail = (v: string | undefined | null) => (v ? `••••${v.slice(-4)}` : null);

interface ContactEventOut { id: string; at: string; kind: 'added' | 'assigned' | 'message' | 'call' | 'status'; text: string; channel?: WebChannel; by?: 'contact' | 'agent' | 'owner' }
interface ThreadMessageOut {
  id: string; direction: 'in' | 'out'; by: 'contact' | 'agent' | 'owner'; channel: WebChannel; text: string; at: string; /** The channel was not connected: this message never left. */ notSent?: boolean; /** Tappable buttons sent under it. */ pills?: string[];
  call?: { durationSec: number; outcome: string; lines: { who: 'agent' | 'contact'; text: string }[] };
}

/** One event mapped to the web shapes (any of the three may be absent for events that carry no user-facing meaning). */
function mapEvent(e: LeadEvent, lead: { name: string; source: string }, tz: string): { timeline?: ContactEventOut; message?: ThreadMessageOut } {
  const p = (e.payload ?? {}) as Record<string, any>;
  const at = iso(e.ts);
  const id = `e${e.id}`;
  const ch = toWeb(e.channel);
  switch (e.kind) {
    case 'lead_created':
      return { timeline: { id, at, kind: 'added', text: `Added from ${lead.source}` } };
    case 'message_sent': {
      const owner = p.by === 'human';
      const body = one(p.body, 2000);
      const word = CHANNEL_WORD[e.channel ?? 'email'] ?? 'message';
      const notSent = p.dryRun === true; // the channel was not connected: say so, never "Sent"
      const channelName = written(e.channel, 'Email');
      return {
        timeline: { id, at, kind: 'message', text: notSent ? `Not sent: ${channelName} isn't connected` : `${owner ? 'You sent' : 'Sent'} ${/^[aeiou]/i.test(word) ? 'an' : 'a'} ${word}${body ? `: ${body.slice(0, 120)}` : ''}`, ...(ch ? { channel: ch } : {}), by: owner ? 'owner' : 'agent' },
        message: ch ? { id, direction: 'out', by: owner ? 'owner' : 'agent', channel: ch, text: clip(p.body, 5000), at, ...(notSent ? { notSent: true } : {}), ...(Array.isArray(p.pills) && p.pills.length ? { pills: p.pills.slice(0, 13).map((x: unknown) => clip(x, 40)) } : {}) } : undefined,
      };
    }
    case 'message_received': {
      const body = clip(p.text, 5000);
      return {
        timeline: { id, at, kind: 'message', text: `${lead.name} replied${one(body, 120) ? `: ${one(body, 120)}` : ''}`, ...(ch ? { channel: ch } : {}), by: 'contact' },
        message: ch ? { id, direction: 'in', by: 'contact', channel: ch, text: body, at } : undefined,
      };
    }
    case 'call_placed':
      return { timeline: { id, at, kind: 'call', text: 'Call placed', channel: 'call', by: 'agent' } };
    case 'call_ended': {
      const answered = p.answered === true;
      const q = p.qualification && typeof p.qualification === 'object' ? (p.qualification as Record<string, any>) : null;
      const dur = Number(p.durationSec);
      const durationSec = Number.isFinite(dur) && dur > 0 ? Math.round(dur) : 0;
      const outcome = q?.summary ? one(q.summary, 400) : answered ? 'Spoke with them' : 'Not answered';
      const lines = parseTranscript(p.transcript).map((l) => ({ who: l.who === 'ai' ? ('agent' as const) : ('contact' as const), text: l.text }));
      return {
        timeline: { id, at, kind: 'call', text: answered ? `Call answered${durationSec ? `, ${Math.max(1, Math.round(durationSec / 60))} min` : ''}` : 'Call not answered', channel: 'call', by: answered ? 'contact' : 'agent' },
        message: { id, direction: 'out', by: 'agent', channel: 'call', text: outcome, at, call: { durationSec, outcome, lines } },
      };
    }
    case 'booked': {
      const when = p.startsAt && !isNaN(new Date(p.startsAt).getTime()) ? ` for ${fmtWhen(p.startsAt, tz)}` : '';
      return { timeline: { id, at, kind: 'status', text: `Meeting booked${when}` } };
    }
    case 'dnc':
      return { timeline: { id, at, kind: 'status', text: dncText(String(p.reason ?? '')) } };
    case 'note': // an agent's step runner: started, stopped, finished, skipped a step
      if (typeof p.agentEvent === 'string' && p.text) return { timeline: { id, at, kind: p.agentEvent === 'enrolled' ? 'assigned' : 'status', text: one(p.text, 200), by: 'agent' } };
      return {};
    case 'handoff':
      if (p.action === 'opened') {
        const reason = one(p.reason, 200);
        return { timeline: { id, at, kind: 'assigned', text: reason.toLowerCase() === TOOK_OVER_REASON ? 'You took over' : `Handed to you${reason ? `: ${reason}` : ''}`, by: reason.toLowerCase() === TOOK_OVER_REASON ? 'owner' : 'agent' } };
      }
      if (p.action === 'resolved') return { timeline: { id, at, kind: 'assigned', text: p.resolution === 'resume' ? 'Handed back to the AI' : `Handled by you (${one(p.resolution, 20) || 'resolved'})`, by: 'owner' } };
      return {};
    default:
      return {};
  }
}

export const CONTACT_SELECT = `SELECT l.*,
    (SELECT max(e.ts) FROM events e WHERE e.workspace_id=$WS AND e.lead_id=l.id AND e.kind IN ('message_sent','message_received','call_placed','call_ended')) AS last_touch,
    CASE WHEN l.status='DNC' THEN 'opted_out'
         WHEN l.status='BOOKED' THEN 'meeting_booked'
         WHEN EXISTS (SELECT 1 FROM events e WHERE e.workspace_id=$WS AND e.lead_id=l.id AND (e.kind='message_received' OR (e.kind='call_ended' AND e.payload->>'answered'='true'))) THEN 'replied'
         WHEN EXISTS (SELECT 1 FROM events e WHERE e.workspace_id=$WS AND e.lead_id=l.id AND e.kind IN ('message_sent','call_placed')) OR l.status='COMPLETED' THEN 'contacted'
         ELSE 'new' END AS cstatus
  FROM leads l WHERE l.workspace_id=$WS`;


export function contactOut(r: any) {
  const a = (r.attrs ?? {}) as Record<string, unknown>;
  return {
    id: r.id as string, name: clip(r.name, 200), company: clip(r.company, 200), phone: r.phone ?? '', email: r.email ?? '', city: one(a.city, 80),
    source: sourceOf(a, r.consent), addedAt: iso(r.created_at), status: r.cstatus as string,
    ...(typeof a.agent_id === 'string' && a.agent_id ? { agentId: one(a.agent_id, 80) } : {}),
    ...(typeof a.agent_name === 'string' && a.agent_name ? { agentName: one(a.agent_name, 120) } : {}),
    ...(r.last_touch ? { lastTouchAt: iso(r.last_touch) } : {}),
    ...(typeof a.note === 'string' && a.note ? { note: one(a.note, 500) } : {}),
    ...(a.test_contact === true ? { testContact: true } : {}),
  };
}

export function activityOut(e: LeadEvent, name: string, tz: string) {
  const p = (e.payload ?? {}) as Record<string, any>;
  const ch = toWeb(e.channel);
  const base = { id: `e${e.id}`, agentId: '', at: iso(e.ts), contactName: name, ...(ch ? { channel: ch } : {}) };
  switch (e.kind) {
    case 'message_sent': {
      const human = p.by === 'human';
      const word = CHANNEL_WORD[e.channel ?? 'email'];
      const dry = p.dryRun === true; // the channel was not connected: nothing left the system, and the activity line must say so
      return { ...base, text: dry ? `Could not send ${/^[aeiou]/i.test(word) ? 'an' : 'a'} ${word} to ${name}` : `${human ? 'You sent' : 'Sent'} a ${word} to ${name}`,
        why: human ? 'You wrote this reply yourself.' : p.intent ? `Reason: ${one(p.intent, 200)}.` : 'Part of the outreach plan.', result: dry ? `Not sent: ${written(e.channel, 'Email')} isn't connected` : 'Sent' };
    }
    case 'message_received':
      return { ...base, text: `${name} replied on ${written(e.channel, 'email')}`, why: p.intent ? `Read as: ${one(p.intent, 40).replace(/_/g, ' ')}.` : 'They wrote back.', result: 'Reply received' };
    case 'call_placed':
      return { ...base, text: `Called ${name}`, why: one(p.objective, 300) || 'Part of the outreach plan.', result: p.dryRun === true ? 'Not placed: voice calls are not set up yet' : 'Call placed' };
    case 'call_ended':
      return { ...base, text: `Call with ${name} ended`, why: 'The call finished.', result: p.answered === true ? 'Spoke with them' : 'Not answered' };
    case 'booked':
      return { ...base, text: `Meeting booked with ${name}`, why: 'They agreed to a meeting.', result: p.startsAt && !isNaN(new Date(p.startsAt).getTime()) ? fmtWhen(p.startsAt, tz) : 'Booked' };
    case 'dnc':
      return { ...base, text: `${name} will not be contacted again`, why: dncText(String(p.reason ?? '')) + '.', result: 'Stopped' };
    case 'policy_warning': {
      const c = Number(p.count ?? 1);
      return { ...base, text: `Heads-up: ${one(p.message, 240)}${c > 1 ? ` (${c} messages)` : ''}`, why: one(p.advice, 300) || 'Sent anyway: you decide who you message and when.', result: 'Sent, with a heads-up' };
    }
    case 'policy_block':
      return { ...base, text: `Held back a message to ${name}`, why: `Not sent because ${plainReason(String(p.reason ?? ''), e.channel)}.`, result: 'Held back' };
    case 'error':
      return { ...base, text: `Something went wrong with ${name}`, why: one(p.error ?? p.where, 160) || 'An unknown error.', result: 'Error' };
    case 'handoff':
      return { ...base, text: p.action === 'opened' ? `Needs you: ${name}` : p.action === 'resolved' ? `Handled: ${name}` : `${name} wrote while waiting on you`,
        why: one(p.reason ?? p.text, 300) || 'A person was needed.', result: p.action === 'resolved' ? 'Resolved' : 'Waiting on you' };
    default:
      return { ...base, text: p.completed ? `Stopped following up with ${name}` : `Planned the next step for ${name}`, why: one(p.rationale ?? p.completed, 300) || 'Decided by the planner.', result: p.completed ? 'Stopped' : 'Planned' };
  }
}


export function createWorkspaceData(d: WorkspaceDataDeps) {
  const limiter = d.limiter ?? new RateLimiter();

  // ---------------------------------------------------------------- people import (reuses the legacy importer on this workspace's engine)
  async function importPeople(req: DataRequest, db: ScopedDb): Promise<DataResult> {
    if (req.method !== 'POST') return fail(405, 'method_not_allowed');
    if (!req.raw) return fail(404, 'not_found');
    const hit = [limiter.hit(`people-import:ws:${req.wid}`, { max: 20, windowMs: 3_600_000 }), limiter.hit(`people-import:actor:${req.actor.type}:${req.actor.id}`, { max: 10, windowMs: 600_000 })].find((r) => !r.ok);
    if (hit && !hit.ok) return fail(429, 'rate_limited', { retryAfterSec: hit.retryAfterSec });
    const raw = await req.raw(IMPORT_MAX_BYTES * 2 + 4096);
    if (!raw.ok) return fail(raw.status, raw.error, raw.status === 413 ? { maxBytes: IMPORT_MAX_BYTES } : {});
    let csv = raw.text;
    let dnd = '';
    let consent = (req.query.get('consent') ?? '').trim();
    if (/json/i.test(raw.contentType)) {
      let j: unknown;
      try { j = JSON.parse(raw.text || '{}'); } catch { return fail(400, 'invalid_json'); }
      if (!j || typeof j !== 'object' || Array.isArray(j)) return fail(400, 'invalid_json');
      const o = j as Record<string, unknown>;
      csv = typeof o.csv === 'string' ? o.csv : '';
      dnd = typeof o.dnd === 'string' ? o.dnd : '';
      if (typeof o.consent === 'string') consent = o.consent.trim();
    } else if (!/^(text\/csv|text\/plain|application\/csv)\b/i.test(raw.contentType)) {
      return fail(415, 'unsupported_media_type');
    }
    if (!consent) return fail(400, 'consent_required', { message: 'Say how you know these people: inbound, existing_contact or cold.' });
    if (!(IMPORT_CONSENTS as readonly string[]).includes(consent)) return fail(400, 'invalid_consent', { allowed: IMPORT_CONSENTS });
    if (Buffer.byteLength(csv) > IMPORT_MAX_BYTES || Buffer.byteLength(dnd) > IMPORT_MAX_BYTES) return fail(413, 'body_too_large', { maxBytes: IMPORT_MAX_BYTES });
    if (!csv.trim()) return fail(400, 'empty_file');
    const rows = parseCsv(csv);
    if (!rows.length) return fail(400, 'empty_file');
    if (rows.length > IMPORT_MAX_ROWS) return fail(413, 'too_many_rows', { maxRows: IMPORT_MAX_ROWS, rows: rows.length });

    const rt = await d.runtime.get(req.wid);
    let dndResult: { loaded: number; invalid: number } | undefined;
    if (dnd.trim()) dndResult = await loadDnd(db, dnd); // before the import so listed numbers are flagged as it runs
    const s = await importLeads(rt.engine, rows, { consent: consent as Consent });
    const dupes = s.skipped.filter((k) => k.reason === 'duplicate within file' || k.reason === 'already exists').length;
    const invalid = s.skipped.filter((k) => k.reason in INVALID_REASONS);
    const skipped = s.skipped.length - dupes - invalid.length;
    await d.audit(req.wid, req.actor, 'people.import', { type: 'workspace', id: req.wid },
      { created: s.imported, duplicates: dupes, skipped, invalid: invalid.length, consent, ...(dndResult ? { dndLoaded: dndResult.loaded } : {}) });
    return ok({
      created: s.imported, duplicates: dupes, skipped,
      invalid: invalid.slice(0, 50).map((k) => ({ row: k.row, reason: INVALID_REASONS[k.reason]! })), invalidCount: invalid.length,
      consent, warnings: s.warnings.slice(0, 20), ...(dndResult ? { dnd: dndResult } : {}),
    });
  }

  // ---------------------------------------------------------------- people
  /** PATCH /people/:id {testContact: boolean}: the owner's own or a test number (lifts the spacing and caps for this person only). A human decision: member+ (the route gate), audited. */
  async function patchPerson(req: DataRequest, db: ScopedDb, id: string): Promise<DataResult> {
    const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
    if (typeof b.body.testContact !== 'boolean') return fail(400, 'test_contact_must_be_boolean');
    if (!(await db.query(`SELECT 1 FROM leads WHERE workspace_id=$WS AND id=$1`, [id])).length) return fail(404, 'not_found');
    const r = await setTestContact((await d.runtime.get(req.wid)).engine, id, b.body.testContact, 'drawer');
    if (!r) return fail(404, 'not_found');
    if (r.changed) await d.audit(req.wid, req.actor, 'lead.test_contact_set', { type: 'lead', id }, { testContact: r.testContact, retried: r.retried });
    return ok({ ok: true, testContact: r.testContact, changed: r.changed, retried: r.retried });
  }

  async function personEnrichmentGet(db: ScopedDb, id: string, now: Date): Promise<DataResult> {
    const rows = await db.query(`SELECT id, attrs FROM leads WHERE workspace_id=$WS AND id=$1`, [id]);
    if (!rows[0]) return fail(404, 'not_found');
    const facts = await getResolvedFacts(db, id, { now });
    const summary = ((rows[0].attrs as Record<string, unknown> | undefined)?.enrichment ?? null);
    const runs = await listRuns(db, { leadId: id, limit: 10 });
    return ok({ facts, summary, runs });
  }

  async function personEnrichmentRun(req: DataRequest, db: ScopedDb, id: string, now: Date): Promise<DataResult> {
    const rows = await db.query(`SELECT * FROM leads WHERE workspace_id=$WS AND id=$1`, [id]);
    if (!rows[0]) return fail(404, 'not_found');
    const lead = rowToLead(rows[0]);
    const providers = d.enrichmentProviders?.(req.wid) ?? [];
    const res = await enrichLead(d.db, req.wid, lead, providers, { now });
    const facts = await getResolvedFacts(db, id, { now });
    const afterRow = (await db.query(`SELECT attrs FROM leads WHERE workspace_id=$WS AND id=$1`, [id]))[0];
    const summary = ((afterRow?.attrs as Record<string, unknown> | undefined)?.enrichment ?? null);
    const runs = await listRuns(db, { leadId: id, limit: 10 });
    await d.audit(req.wid, req.actor, 'lead.enrich', { type: 'lead', id }, { status: res.status, factsFound: res.facts.length, costInr: res.run.costInr });
    return ok({
      result: { status: res.status, run: res.run, factsFound: res.facts.length, ...(res.reason ? { reason: res.reason } : {}) },
      facts,
      summary,
      runs,
    });
  }

  async function personEnrichmentApply(req: DataRequest, db: ScopedDb, id: string, now: Date): Promise<DataResult> {
    const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
    const field = b.body.field;
    if (field !== 'business_email' && field !== 'business_phone') return fail(400, 'invalid_field');
    if (b.body.value !== undefined && typeof b.body.value !== 'string') return fail(400, 'invalid_value');
    const rows = await db.query(`SELECT * FROM leads WHERE workspace_id=$WS AND id=$1`, [id]);
    if (!rows[0]) return fail(404, 'not_found');

    const matching = (await getFacts(db, id, { now })).filter((f) => f.field === field);
    if (!matching.length) return fail(404, 'fact_not_found');

    let chosen: EnrichmentFact | undefined = resolveFactsByField(matching, { now })[0]?.primary;
    if (typeof b.body.value === 'string') {
      const wanted = b.body.value.trim();
      if (!wanted) return fail(400, 'invalid_value');
      chosen = matching.find((f) =>
        field === 'business_email'
          ? String(f.value).trim().toLowerCase() === wanted.toLowerCase()
          : !valuesConflict(f.value, wanted, field),
      );
    }
    if (!chosen) return fail(404, 'fact_not_found');

    if (field === 'business_email') {
      const email = String(chosen.value).trim().toLowerCase();
      if (!/^[^\s@<>'"\\]+@[^\s@<>'"\\]+\.[^\s@<>'"\\]+$/.test(email)) return fail(400, 'invalid_email');
      await db.query(`UPDATE leads SET email = $2 WHERE workspace_id=$WS AND id=$1`, [id, email]);
    } else {
      const phone = String(chosen.value).trim();
      const digits = phone.replace(/\D/g, '');
      if (!/^[\d\s+().-]{7,30}$/.test(phone) || digits.length < 7 || digits.length > 15) return fail(400, 'invalid_phone');
      await db.query(`UPDATE leads SET phone = $2 WHERE workspace_id=$WS AND id=$1`, [id, phone]);
    }

    await d.audit(req.wid, req.actor, 'lead.enrichment_applied', { type: 'lead', id }, { field, sourceUrl: chosen.sourceUrl });
    const updated = (await db.query(`SELECT * FROM (${CONTACT_SELECT}) t WHERE id = $1`, [id]))[0];
    return ok({ contact: contactOut(updated) });
  }

  async function people(req: DataRequest, db: ScopedDb, tz: string, now: Date): Promise<DataResult> {
    const [id, part, subPart] = req.rest;
    if (id === 'import' && !part) return importPeople(req, db);
    if (id && !part && req.method === 'PATCH') return patchPerson(req, db, id.slice(0, 120));
    if (id && part === 'enrichment' && !subPart) {
      const leadId = id.slice(0, 120);
      if (req.method === 'GET') return personEnrichmentGet(db, leadId, now);
      if (req.method === 'POST') return personEnrichmentRun(req, db, leadId, now);
      return fail(405, 'method_not_allowed');
    }
    if (id && part === 'enrichment' && subPart === 'apply' && req.rest.length === 3) {
      if (req.method !== 'POST') return fail(405, 'method_not_allowed');
      return personEnrichmentApply(req, db, id.slice(0, 120), now);
    }
    if (req.method !== 'GET') return fail(405, 'method_not_allowed');
    if (!id) {
      const q = req.query;
      const status = q.get('status') || 'all';
      if (status !== 'all' && !(CONTACT_STATUSES as readonly string[]).includes(status)) return fail(400, 'unknown_status');
      const params: unknown[] = [];
      const where: string[] = [];
      const search = (q.get('search') ?? q.get('q') ?? '').trim().slice(0, 100);
      if (search) {
        params.push(`%${likeEsc(search.toLowerCase())}%`);
        const i = params.length;
        let cond = `lower(name) LIKE $${i} OR lower(coalesce(company,'')) LIKE $${i} OR lower(coalesce(email,'')) LIKE $${i}`;
        const digits = search.replace(/\D/g, '');
        if (digits.length >= 3) { params.push(`%${digits}%`); cond += ` OR replace(coalesce(phone,''),'+','') LIKE $${params.length}`; }
        where.push(`(${cond})`);
      }
      if (status !== 'all') { params.push(status); where.push(`cstatus = $${params.length}`); }
      const agent = (q.get('agentId') ?? q.get('agent') ?? '').trim().slice(0, 80);
      if (agent) { params.push(agent); where.push(`attrs->>'agent_id' = $${params.length}`); }
      const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const limit = intParam(q.get('limit'), 50, 1, 200);
      const offset = intParam(q.get('offset'), 0, 0, 1_000_000);
      const total = Number((await db.query(`SELECT count(*)::int AS n FROM (${CONTACT_SELECT}) t ${w}`, params))[0].n);
      const rows = await db.query(`SELECT * FROM (${CONTACT_SELECT}) t ${w} ORDER BY created_at DESC, id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]);
      return ok({ total, limit, offset, contacts: rows.map(contactOut) });
    }
    const rows = await db.query(`SELECT * FROM (${CONTACT_SELECT}) t WHERE id = $1`, [id.slice(0, 120)]);
    if (!rows[0]) return fail(404, 'not_found');
    const contact = contactOut(rows[0]);
    if (!part) return ok({ contact });
    if (part !== 'timeline' && part !== 'transcript') return fail(404, 'not_found');
    const evRows = await db.query(`SELECT * FROM (SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 ORDER BY ts DESC, id DESC LIMIT 300) t ORDER BY ts ASC, id ASC`, [id]);
    const mapped = evRows.map(rowToEvent).map((e) => mapEvent(e, { name: contact.name, source: contact.source }, tz));
    if (part === 'timeline') return ok({ events: mapped.flatMap((m) => (m.timeline ? [m.timeline] : [])).reverse() });
    return ok({ messages: mapped.flatMap((m) => (m.message ? [m.message] : [])) });
  }

  // ---------------------------------------------------------------- threads (one per person; see decision log)
  async function threadRows(db: ScopedDb, leadIds: string[]) {
    const handoffs = new Map<string, string>();
    const drafts = new Map<string, number>();
    const unread = new Map<string, number>();
    if (leadIds.length) {
      for (const r of await db.query(`SELECT lead_id, reason FROM handoffs WHERE workspace_id=$WS AND status='open' AND lead_id = ANY($1::text[])`, [leadIds])) handoffs.set(r.lead_id, String(r.reason ?? ''));
      for (const r of await db.query(`SELECT lead_id, count(*)::int AS n FROM approvals WHERE workspace_id=$WS AND status='pending' AND lead_id = ANY($1::text[]) GROUP BY lead_id`, [leadIds])) drafts.set(r.lead_id, Number(r.n));
      for (const r of await db.query(
        `SELECT e.lead_id, count(*)::int AS n FROM events e WHERE e.workspace_id=$WS AND e.lead_id = ANY($1::text[]) AND e.kind='message_received'
           AND e.ts > coalesce((SELECT max(o.ts) FROM events o WHERE o.workspace_id=$WS AND o.lead_id=e.lead_id AND o.kind='message_sent'), 'epoch'::timestamptz) GROUP BY e.lead_id`, [leadIds])) unread.set(r.lead_id, Number(r.n));
    }
    return { handoffs, drafts, unread };
  }

  function previewOf(e: LeadEvent): string {
    const p = (e.payload ?? {}) as Record<string, any>;
    if (e.kind === 'message_sent') return `${p.by === 'human' ? 'You' : 'AI'}: ${one(p.body ?? p.subject, 140)}`;
    if (e.kind === 'message_received') return one(p.text, 140);
    if (e.kind === 'call_ended') return p.answered === true ? 'Call: spoke with them' : 'Call: not answered';
    return 'Calling them';
  }

  async function threadOut(db: ScopedDb, lead: any, last: LeadEvent | null, extra: { handoff?: string; drafts: number; unread: number }, messages: unknown[], channel?: WebChannel) {
    const a = (lead.attrs ?? {}) as Record<string, unknown>;
    const owner = extra.handoff !== undefined;
    return {
      id: lead.id as string, contactId: lead.id as string, contactName: clip(lead.name, 200), company: clip(lead.company, 200),
      channel: channel ?? toWeb(last?.channel) ?? 'email', lastMessageAt: last ? iso(last.ts) : iso(lead.created_at), preview: last ? previewOf(last) : 'No messages yet',
      handler: owner ? 'owner' : 'ai', needsOwner: (owner && extra.handoff!.toLowerCase() !== TOOK_OVER_REASON) || extra.drafts > 0, unread: extra.unread,
      ...(typeof a.agent_name === 'string' && a.agent_name ? { agentName: one(a.agent_name, 120) } : {}),
      messages,
    };
  }

  async function oneThread(req: DataRequest, db: ScopedDb, leadId: string, tz: string, fixedChannel?: WebChannel) {
    const rt = await d.runtime.get(req.wid);
    const lead = await rt.engine.getLead(leadId.slice(0, 120));
    if (!lead) return null;
    const row = { id: lead.id, name: lead.name, company: lead.company, attrs: lead.attrs, created_at: lead.createdAt };
    const evRows = await db.query(`SELECT * FROM (SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind IN ${MSG_KINDS} ORDER BY ts DESC, id DESC LIMIT 200) t ORDER BY ts ASC, id ASC`, [lead.id]);
    const events = evRows.map(rowToEvent);
    const meta = await threadRows(db, [lead.id]);
    const source = sourceOf(lead.attrs ?? {}, lead.consent);
    const messages = events.flatMap((e) => { const m = mapEvent(e, { name: lead.name, source }, tz).message; return m ? [m] : []; });
    const lastMsg = [...events].reverse().find((e) => e.kind !== 'call_placed') ?? events[events.length - 1] ?? null;
    return threadOut(db, row, lastMsg, { ...(meta.handoffs.has(lead.id) ? { handoff: meta.handoffs.get(lead.id)! } : {}), drafts: meta.drafts.get(lead.id) ?? 0, unread: meta.unread.get(lead.id) ?? 0 }, messages, fixedChannel);
  }

  async function threads(req: DataRequest, db: ScopedDb, tz: string): Promise<DataResult> {
    const [id, part] = req.rest;
    if (!id) {
      if (req.method !== 'GET') return fail(405, 'method_not_allowed');
      const ch = req.query.get('channel') || 'all';
      if (ch !== 'all' && !(WEB_CHANNELS as readonly string[]).includes(ch)) return fail(400, 'unknown_channel');
      const params: unknown[] = [];
      let chCond = '';
      if (ch !== 'all') { params.push(ch === 'call' ? 'voice' : ch); chCond = `AND EXISTS (SELECT 1 FROM events x WHERE x.workspace_id=$WS AND x.lead_id=e.lead_id AND x.channel=$${params.length} AND x.kind IN ${MSG_KINDS})`; }
      const limit = intParam(req.query.get('limit'), 50, 1, 100);
      const offset = intParam(req.query.get('offset'), 0, 0, 1_000_000);
      const base = `SELECT DISTINCT ON (e.lead_id) e.*, l.name AS lead_name, l.company AS lead_company, l.attrs AS lead_attrs, l.created_at AS lead_created
          FROM events e JOIN leads l ON l.workspace_id=e.workspace_id AND l.id=e.lead_id
          WHERE e.workspace_id=$WS AND e.kind IN ${MSG_KINDS} ${chCond} ORDER BY e.lead_id, (e.kind <> 'call_placed') DESC, e.ts DESC, e.id DESC`;
      const total = Number((await db.query(`SELECT count(*)::int AS n FROM (${base}) t`, params))[0].n);
      const rows = await db.query(`SELECT * FROM (${base}) t ORDER BY ts DESC, id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]);
      const meta = await threadRows(db, rows.map((r) => r.lead_id));
      const out = [];
      for (const r of rows) {
        const e = rowToEvent(r);
        const m = mapEvent(e, { name: r.lead_name, source: '' }, tz).message;
        out.push(await threadOut(db, { id: r.lead_id, name: r.lead_name, company: r.lead_company, attrs: r.lead_attrs, created_at: r.lead_created }, e,
          { ...(meta.handoffs.has(r.lead_id) ? { handoff: meta.handoffs.get(r.lead_id)! } : {}), drafts: meta.drafts.get(r.lead_id) ?? 0, unread: meta.unread.get(r.lead_id) ?? 0 }, m ? [m] : [], ch === 'all' ? undefined : (ch as WebChannel)));
      }
      return ok({ total, limit, offset, threads: out });
    }
    if (!part) {
      if (req.method !== 'GET') return fail(405, 'method_not_allowed');
      const t = await oneThread(req, db, id, tz);
      return t ? ok({ thread: t }) : fail(404, 'not_found');
    }
    if (req.method !== 'POST') return fail(405, 'method_not_allowed');
    const rt = await d.runtime.get(req.wid);
    const lead = await rt.engine.getLead(id.slice(0, 120));
    if (!lead) return fail(404, 'not_found');

    if (part === 'handler') {
      const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
      const handler = b.body.handler;
      if (handler !== 'ai' && handler !== 'owner') return fail(400, 'handler_must_be_ai_or_owner');
      const open = await rt.engine.getOpenHandoff(lead.id);
      if (handler === 'owner') {
        if (!open) {
          const r = await rt.engine.openHandoff(lead.id, TOOK_OVER_REASON, 'You are handling this conversation yourself. The AI will not send anything until you hand it back.');
          if (!r.opened) return fail(409, 'conversation_closed', { message: 'This conversation is already booked, closed or stopped, so there is nothing to take over.' });
        }
      } else if (open) {
        const r = await rt.engine.resolveHandoff(lead.id, 'resume');
        if (!r.ok) return fail(409, 'could_not_hand_back', { message: r.error });
      }
      await d.audit(req.wid, req.actor, 'thread.handler', { type: 'thread', id: lead.id }, { handler });
      return ok({ thread: await oneThread(req, db, lead.id, tz) });
    }

    if (part === 'messages') {
      const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
      const text = typeof b.body.text === 'string' ? b.body.text.trim() : typeof b.body.body === 'string' ? b.body.body.trim() : '';
      if (!text) return fail(400, 'empty_message');
      if (text.length > MAX_REPLY) return fail(400, 'message_too_long');
      if (await d.runtime.isPaused(req.wid)) return fail(409, 'paused', { message: 'Outreach is paused. Resume it before sending a reply.' });
      { const g = await ackGate(d.db, req.wid); if (g) return fail(409, g.error, g); }
      let channel: Channel | null = b.body.channel === 'email' || b.body.channel === 'whatsapp' || isSocial(b.body.channel) ? b.body.channel : null;
      if (!channel) {
        const last = (await db.query(`SELECT channel FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind IN ('message_sent','message_received') AND channel IN ('email','whatsapp','instagram','facebook') ORDER BY ts DESC, id DESC LIMIT 1`, [lead.id]))[0];
        channel = (last?.channel as Channel | undefined) ?? (lead.email ? 'email' : lead.phone ? 'whatsapp' : null);
      }
      if (!channel) return fail(409, 'no_channel', { message: 'There is no email address or phone number for this person.' });
      const r = await rt.engine.humanReply(lead.id, channel, { ...(typeof b.body.subject === 'string' ? { subject: b.body.subject } : {}), body: text });
      if (!r.ok) return fail(409, 'not_sent', { reason: r.error, ...(r.retryAt ? { retryAt: r.retryAt } : {}) });
      await d.audit(req.wid, req.actor, 'thread.reply', { type: 'thread', id: lead.id }, { channel, chars: text.length, recorded: r.dryRun });
      return ok({ thread: await oneThread(req, db, lead.id, tz), channel: toWeb(channel), recorded: r.dryRun });
    }
    return fail(404, 'not_found');
  }

  // ---------------------------------------------------------------- activity + feed
  const ACTIVITY_SQL = `SELECT e.*, l.name AS lead_name FROM events e JOIN leads l ON l.workspace_id=e.workspace_id AND l.id=e.lead_id
      WHERE e.workspace_id=$WS AND (e.kind IN ('message_sent','message_received','call_placed','call_ended','booked','dnc','policy_block','policy_warning','error','handoff')
        OR (e.kind='decision' AND (e.payload->>'rationale' IS NOT NULL OR e.payload->>'completed' IS NOT NULL)))`;

  async function activity(req: DataRequest, db: ScopedDb, tz: string): Promise<DataResult> {
    if (req.method !== 'GET') return fail(405, 'method_not_allowed');
    const limit = intParam(req.query.get('limit'), 50, 1, 200);
    const before = Number(req.query.get('before'));
    const params: unknown[] = [];
    let cur = '';
    if (Number.isFinite(before) && before > 0) { params.push(Math.trunc(before)); cur = ` AND e.id < $${params.length}`; }
    const rows = await db.query(`${ACTIVITY_SQL}${cur} ORDER BY e.ts DESC, e.id DESC LIMIT $${params.length + 1}`, [...params, limit]);
    const events = rows.map((r) => activityOut(rowToEvent(r), clip(r.lead_name, 200), tz));
    return ok({ events, next: rows.length === limit ? Number(rows[rows.length - 1]!.id) : null });
  }

  // ---------------------------------------------------------------- memory
  const memOut = (i: MemoryItem) => ({ id: i.id, kind: i.kind, group: MEMORY_GROUP[i.kind], text: i.text, source: i.source, origin: i.origin, createdAt: i.createdAt, updatedAt: i.updatedAt, ...(i.leadId ? { leadId: i.leadId, ...(i.leadName ? { leadName: i.leadName } : {}) } : {}) });
  const memFail = (e: unknown): DataResult => {
    if (!(e instanceof MemoryError)) throw e;
    if (e.code === 'full') return fail(409, 'memory_full');
    if (e.code === 'not_found') return fail(404, 'not_found');
    if (e.code === 'bad_lead') return fail(404, 'lead_not_found');
    if (e.code === 'invalid_kind') return fail(400, 'invalid_kind');
    return fail(400, e.code === 'empty' ? 'empty_text' : e.code === 'too_long' ? 'text_too_long' : 'invalid_text');
  };

  async function memory(req: DataRequest, db: ScopedDb): Promise<DataResult> {
    const [id] = req.rest;
    // preferences are per person: a session user sees shared items and their own; an API key sees shared items and its own
    const store = new MemoryStore(db, db.workspaceId, req.actor.id ? (req.actor.type === 'api_key' ? `key:${req.actor.id}` : req.actor.id) : null);
    if (!id) {
      if (req.method === 'GET') {
        const k = req.query.get('kind');
        if (k && !(MEMORY_KINDS as readonly string[]).includes(k)) return fail(400, 'invalid_kind');
        const qs = (req.query.get('q') ?? '').slice(0, 200);
        const items = qs.trim() ? await store.search(qs, { limit: 50, ...(k ? { kind: k as MemoryKind } : {}) }) : await store.list({ ...(k ? { kind: k as MemoryKind } : {}), limit: MAX_MEMORY_ITEMS });
        return ok({ memory: items.map(memOut) });
      }
      if (req.method === 'POST') {
        const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
        const kind = b.body.kind === undefined ? 'fact' : b.body.kind;
        if (typeof kind !== 'string' || !(MEMORY_KINDS as readonly string[]).includes(kind)) return fail(400, 'invalid_kind');
        const leadId = typeof b.body.leadId === 'string' && b.body.leadId ? b.body.leadId.slice(0, 80) : undefined;
        try {
          const r = await store.add({ kind: kind as MemoryKind, text: String(b.body.text ?? '').slice(0, 2000), source: 'You added this', origin: 'owner', ...(leadId ? { leadId } : {}) });
          if (!r.saved) return fail(409, 'duplicate');
          await d.audit(req.wid, req.actor, 'memory.add', { type: 'memory', id: r.item.id }, { kind });
          return ok({ item: memOut(r.item) }, 201);
        } catch (e) { return memFail(e); }
      }
      return fail(405, 'method_not_allowed');
    }
    if (req.rest.length > 1) return fail(405, 'method_not_allowed');
    if (req.method === 'PATCH') {
      const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
      try {
        const it = await store.edit(id.slice(0, 80), String(b.body.text ?? '').slice(0, 2000));
        if (!it) return fail(404, 'not_found');
        await d.audit(req.wid, req.actor, 'memory.edit', { type: 'memory', id: it.id }, { kind: it.kind });
        return ok({ item: memOut(it) });
      } catch (e) { return memFail(e); }
    }
    if (req.method !== 'DELETE') return fail(405, 'method_not_allowed');
    const gone = await store.forget(id.slice(0, 80));
    if (!gone) return fail(404, 'not_found');
    await d.audit(req.wid, req.actor, 'memory.forget', { type: 'memory', id: gone.id }, { kind: gone.kind });
    return ok({ ok: true });
  }

  // ---------------------------------------------------------------- home
  async function home(req: DataRequest, db: ScopedDb, tz: string, now: Date): Promise<DataResult> {
    if (req.method !== 'GET') return fail(405, 'method_not_allowed');
    const part = req.rest.join('/');
    const [y, m, dd] = localYmd(now, tz);
    const today = startOfLocalDay(y, m, dd, tz);
    const count = async (sql: string, p: unknown[]) => Number((await db.query(sql, p))[0].n);
    const distinctLeads = (cond: string) => `SELECT count(DISTINCT lead_id)::int AS n FROM events WHERE workspace_id=$WS AND ts >= $1::timestamptz AND ts < $2::timestamptz AND (${cond})`;
    const CONTACTED = `kind IN ('message_sent','call_placed')`;
    const REPLIED = `kind = 'message_received' OR (kind='call_ended' AND payload->>'answered'='true')`;

    if (part === 'stats') {
      const rt = await d.runtime.get(req.wid);
      const tomorrow = new Date(today.getTime() + 36 * 3600e3); // upper bound: any instant after "now" today
      const weekStart = new Date(today.getTime() - 6 * 86400e3);
      const report = await buildReport(db, rt.env as Env, { from: today });
      return ok({
        contactedToday: await count(distinctLeads(CONTACTED), [today.toISOString(), tomorrow.toISOString()]),
        repliesToday: await count(distinctLeads(REPLIED), [today.toISOString(), tomorrow.toISOString()]),
        meetingsThisWeek: await count(`SELECT count(*)::int AS n FROM bookings WHERE workspace_id=$WS AND created_at >= $1::timestamptz`, [weekStart.toISOString()]),
        spendTodayInr: Math.round((report.cost.total || 0) * 100) / 100,
        waitingOnYou: await needsYouCount(db),
      });
    }

    if (part === 'summary/yesterday') {
      const from = startOfLocalDay(...localYmd(new Date(today.getTime() - 12 * 3600e3), tz), tz);
      const args = [from.toISOString(), today.toISOString()];
      const contacted = await count(distinctLeads(CONTACTED), args);
      const replies = await count(distinctLeads(REPLIED), args);
      const calls = await count(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND ts >= $1::timestamptz AND ts < $2::timestamptz AND kind='call_ended' AND payload->>'answered'='true'`, args);
      const meetings = await count(`SELECT count(*)::int AS n FROM bookings WHERE workspace_id=$WS AND created_at >= $1::timestamptz AND created_at < $2::timestamptz`, args);
      const plural = (n: number, a: string, b: string) => `${n} ${n === 1 ? a : b}`;
      if (!contacted && !replies && !meetings && !calls) return ok({ label: 'Yesterday', headline: 'A quiet day', detail: 'Nothing went out and nobody wrote back.' });
      return ok({
        label: 'Yesterday', headline: `${plural(replies, 'reply', 'replies')}, ${plural(meetings, 'meeting', 'meetings')}`,
        detail: `${plural(contacted, 'person', 'people')} contacted, ${plural(calls, 'call', 'calls')} answered.`,
      });
    }

    if (part === 'feed') {
      const items: any[] = [];
      for (const h of await db.query(`SELECT h.id, h.reason, h.summary, h.created_at, l.name FROM handoffs h JOIN leads l ON l.workspace_id=h.workspace_id AND l.id=h.lead_id WHERE h.workspace_id=$WS AND h.status='open' ORDER BY h.created_at DESC, h.id DESC LIMIT 20`)) {
        if (String(h.reason ?? '').toLowerCase() === TOOK_OVER_REASON) continue; // the owner chose this; it is not waiting on them
        items.push({ id: `h${h.id}`, kind: 'needs_you', at: iso(h.created_at), text: `${clip(h.name, 200)} needs you`, detail: one(h.reason, 300), status: 'open' });
      }
      for (const a of await db.query(`SELECT a.id, a.draft, a.created_at, l.name FROM approvals a JOIN leads l ON l.workspace_id=a.workspace_id AND l.id=a.lead_id WHERE a.workspace_id=$WS AND a.status='pending' ORDER BY a.id DESC LIMIT 20`)) {
        items.push({ id: `a${a.id}`, kind: 'needs_you', at: iso(a.created_at), text: `A message to ${clip(a.name, 200)} is waiting for your OK`, detail: one((a.draft as any)?.body, 200), approvalId: String(a.id), status: 'open' });
      }
      const rows = await db.query(`${ACTIVITY_SQL} AND e.kind IN ('message_sent','message_received','call_ended','booked','dnc') ORDER BY e.ts DESC, e.id DESC LIMIT 30`);
      for (const r of rows) {
        const e = rowToEvent(r);
        const a = activityOut(e, clip(r.lead_name, 200), tz);
        items.push({
          id: a.id, kind: e.kind === 'booked' ? 'milestone' : 'activity', at: a.at, text: a.text, detail: a.why,
          stats: e.kind === 'message_received' ? { replies: 1 } : e.kind === 'booked' ? { meetings: 1 } : e.kind === 'call_ended' ? { calls: 1 } : undefined,
        });
      }
      items.sort((x, y) => (y.status === 'open' ? 1 : 0) - (x.status === 'open' ? 1 : 0) || y.at.localeCompare(x.at));
      return ok({ items: items.map((i) => (i.stats ? i : { ...i, stats: undefined })) });
    }
    return fail(404, 'not_found');
  }

  // ---------------------------------------------------------------- pause
  async function pause(req: DataRequest): Promise<DataResult> {
    if (req.method === 'GET') return ok({ paused: req.wid === 'default' && d.defaultPaused ? d.defaultPaused() : await d.runtime.isPaused(req.wid) });
    if (req.method !== 'POST') return fail(405, 'method_not_allowed');
    const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
    if (typeof b.body.paused !== 'boolean') return fail(400, 'paused_must_be_boolean');
    if (req.wid === 'default') return fail(409, 'default_workspace_uses_admin_pause');
    await d.runtime.setPaused(req.wid, b.body.paused);
    await d.runtime.get(req.wid); // apply to the running engine now (approval mode flips to "all" while paused)
    await d.audit(req.wid, req.actor, b.body.paused ? 'workspace.pause' : 'workspace.resume', { type: 'workspace', id: req.wid });
    return ok({ paused: b.body.paused });
  }

  // ---------------------------------------------------------------- sending safeguards (free vs guarded), acknowledgement, circuit-breaker resume
  async function sending(req: DataRequest, db: ScopedDb): Promise<DataResult> {
    const rt = await d.runtime.get(req.wid);
    const [part] = req.rest;
    const view = async () => {
      const st = await readSending(d.db, req.wid);
      const now = rt.engine.now();
      const cap = await safeCapacity(db, rt.policy, now, { mode: st.mode });
      return { ...st, canEdit: can(req.role, 'settings.write'), warnings: await recentWarnings(d.db, req.wid, now), capacity: cap };
    };
    if (!part) {
      if (req.method === 'GET') return ok(await view());
      if (req.method !== 'PUT') return fail(405, 'method_not_allowed');
      if (req.wid === 'default') return fail(409, 'default_workspace_uses_admin_settings');
      const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
      const { mode, paceBursts, honorOptOuts } = b.body;
      if (mode === undefined && paceBursts === undefined && honorOptOuts === undefined) return fail(400, 'nothing_to_change');
      if (mode !== undefined && mode !== 'free' && mode !== 'guarded') return fail(400, 'invalid_mode');
      if ((paceBursts !== undefined && typeof paceBursts !== 'boolean') || (honorOptOuts !== undefined && typeof honorOptOuts !== 'boolean')) return fail(400, 'must_be_boolean');
      if (mode !== undefined) { await setSendingMode(d.db, req.wid, mode); await d.audit(req.wid, req.actor, 'sending.mode', { type: 'workspace', id: req.wid }, { mode }); }
      if (paceBursts !== undefined) { await setPaceBursts(d.db, req.wid, paceBursts); await d.audit(req.wid, req.actor, 'sending.pace_bursts', { type: 'workspace', id: req.wid }, { on: paceBursts }); }
      if (honorOptOuts !== undefined) { await setHonorOptOuts(d.db, req.wid, honorOptOuts); await d.audit(req.wid, req.actor, 'sending.honor_opt_outs', { type: 'workspace', id: req.wid }, { on: honorOptOuts }); }
      rt.engine.invalidateSending(); // only the sending state: the channels and their connections are untouched
      return ok(await view());
    }
    if (part === 'acknowledge' && req.rest.length === 1) {
      if (req.method !== 'POST') return fail(405, 'method_not_allowed');
      // a human decision: only a signed-in person (never an API key) and never anything the assistant can do on its own
      if (req.actor.type !== 'user' || !req.actor.id) return fail(403, 'human_only', { message: 'Only a signed-in person can accept this.' });
      const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
      if (b.body.version !== ACK_VERSION) return fail(409, 'stale_version', { version: ACK_VERSION });
      const rec = await recordAck(d.db, req.wid, { userId: req.actor.id, role: req.role, at: rt.engine.now() });
      await d.audit(req.wid, req.actor, 'sending.acknowledge', { type: 'workspace', id: req.wid }, { version: rec.version });
      return ok(await view());
    }
    if (part === 'resume' && req.rest.length === 1) {
      if (req.method !== 'POST') return fail(405, 'method_not_allowed');
      await resumeWhatsapp(d.db, req.wid, rt.engine.now());
      await d.audit(req.wid, req.actor, 'sending.resume_whatsapp', { type: 'workspace', id: req.wid });
      return ok(await view());
    }
    return fail(404, 'not_found');
  }

  // ---------------------------------------------------------------- enrichment
  async function resolveBatchLeads(db: ScopedDb, body: Record<string, unknown>): Promise<{ ok: true; leads: Lead[] } | { ok: false; res: DataResult }> {
    if (body.leadIds !== undefined) {
      if (!Array.isArray(body.leadIds) || !body.leadIds.every((x) => typeof x === 'string')) {
        return { ok: false, res: fail(400, 'invalid_lead_ids') };
      }
      const ids = [...new Set(body.leadIds.map((x) => x.trim()).filter(Boolean))];
      if (ids.length > 50) return { ok: false, res: fail(400, 'too_many_leads', { max: 50 }) };
      if (!ids.length) return { ok: true, leads: [] };
      const rows = await db.query(`SELECT * FROM leads WHERE workspace_id=$WS AND id = ANY($1::text[])`, [ids]);
      const byId = new Map(rows.map((r: any) => [String(r.id), rowToLead(r)]));
      return { ok: true, leads: ids.map((lid) => byId.get(lid)).filter((l): l is Lead => !!l) };
    }
    if (body.agentId !== undefined) {
      if (typeof body.agentId !== 'string' || !body.agentId.trim()) return { ok: false, res: fail(400, 'invalid_agent_id') };
      const agentId = body.agentId.trim().slice(0, 80);
      const ag = await db.query(`SELECT 1 FROM agents WHERE workspace_id=$WS AND id=$1`, [agentId]);
      if (!ag.length) return { ok: false, res: fail(404, 'not_found') };
      const rows = await db.query(
        `SELECT l.* FROM leads l JOIN agent_enrollments e ON e.workspace_id=l.workspace_id AND e.lead_id=l.id
         WHERE l.workspace_id=$WS AND e.agent_id=$1 ORDER BY e.enrolled_at DESC, l.id LIMIT 50`,
        [agentId],
      );
      return { ok: true, leads: rows.map(rowToLead) };
    }
    const rows = await db.query(
      `SELECT * FROM leads WHERE workspace_id=$WS ORDER BY (attrs ? 'enrichment') ASC, created_at DESC, id LIMIT 50`,
    );
    return { ok: true, leads: rows.map(rowToLead) };
  }

  async function enrichment(req: DataRequest, db: ScopedDb, now: Date): Promise<DataResult> {
    const [part] = req.rest;
    const view = async () => {
      const settings = await readEnrichmentSettings(d.db, req.wid);
      const usage = await getUsageSummary(db, now, settings.timezone);
      const recentRuns = await listRuns(db, { limit: 20 });
      return { settings, usage, recentRuns, canEdit: can(req.role, 'settings.write') };
    };

    if (!part) {
      if (req.method === 'GET') return ok(await view());
      if (req.method !== 'PUT') return fail(405, 'method_not_allowed');
      const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
      const { enabled, confidenceThreshold, dailyCapRuns, dailyCapInr, monthlyCapRuns, monthlyCapInr, allowedSources } = b.body;
      const patch: Partial<EnrichmentSettings> = {};
      if (enabled !== undefined) {
        if (typeof enabled !== 'boolean') return fail(400, 'invalid_enrichment_settings', { field: 'enabled' });
        patch.enabled = enabled;
      }
      if (confidenceThreshold !== undefined) {
        if (typeof confidenceThreshold !== 'string' || !(CONFIDENCE_LEVELS as readonly string[]).includes(confidenceThreshold)) {
          return fail(400, 'invalid_enrichment_settings', { field: 'confidenceThreshold' });
        }
        patch.confidenceThreshold = confidenceThreshold as Confidence;
      }
      for (const [k, intOnly] of [
        ['dailyCapRuns', true],
        ['dailyCapInr', false],
        ['monthlyCapRuns', true],
        ['monthlyCapInr', false],
      ] as const) {
        const v = b.body[k];
        if (v === undefined) continue;
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || (intOnly && !Number.isInteger(v))) {
          return fail(400, 'invalid_enrichment_settings', { field: k });
        }
        patch[k] = v;
      }
      if (allowedSources !== undefined) {
        if (!Array.isArray(allowedSources) || !allowedSources.every((s) => typeof s === 'string' && (SOURCE_METHODS as readonly string[]).includes(s))) {
          return fail(400, 'invalid_enrichment_settings', { field: 'allowedSources' });
        }
        patch.allowedSources = [...new Set(allowedSources as SourceMethod[])];
      }
      if (Object.keys(patch).length === 0) return fail(400, 'nothing_to_change');
      await writeEnrichmentSettings(d.db, req.wid, patch);
      await d.audit(req.wid, req.actor, 'enrichment.settings', { type: 'workspace', id: req.wid }, patch as Record<string, unknown>);
      return ok(await view());
    }

    if (part === 'preview' && req.rest.length === 1) {
      if (req.method !== 'POST') return fail(405, 'method_not_allowed');
      const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
      const resolved = await resolveBatchLeads(db, b.body);
      if (!resolved.ok) return resolved.res;
      const providers = d.enrichmentProviders?.(req.wid) ?? [];
      return ok(await previewEnrichmentBatch(d.db, req.wid, resolved.leads, providers, { now }));
    }

    if (part === 'run' && req.rest.length === 1) {
      if (req.method !== 'POST') return fail(405, 'method_not_allowed');
      const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
      const resolved = await resolveBatchLeads(db, b.body);
      if (!resolved.ok) return resolved.res;
      const providers = d.enrichmentProviders?.(req.wid) ?? [];
      const results: { leadId: string; status: string; factsFound: number; costInr: number; reason?: string }[] = [];
      let completed = 0, skipped = 0, capped = 0, failed = 0, factsFound = 0, totalCostInr = 0;

      for (const lead of resolved.leads) {
        const res = await enrichLead(d.db, req.wid, lead, providers, { now });
        results.push({
          leadId: lead.id,
          status: res.status,
          factsFound: res.facts.length,
          costInr: res.run.costInr,
          ...(res.reason ? { reason: res.reason } : {}),
        });
        factsFound += res.facts.length;
        totalCostInr += res.run.costInr;
        if (res.status === 'completed') completed++;
        else if (res.status === 'skipped') skipped++;
        else if (res.status === 'failed') failed++;
        else if (res.status === 'capped') {
          capped++;
          break;
        }
      }
      totalCostInr = Math.round(totalCostInr * 10_000) / 10_000;
      const summary = { total: results.length, completed, skipped, capped, failed, factsFound, totalCostInr };
      await d.audit(req.wid, req.actor, 'enrichment.run', { type: 'workspace', id: req.wid }, summary);
      const settings = await readEnrichmentSettings(d.db, req.wid);
      const usage = await getUsageSummary(db, now, settings.timezone);
      return ok({ results, summary, usage });
    }

    return fail(404, 'not_found');
  }

  /** Role gate per route family: GET needs data.read; writes need data.write, except pause (admin). */
  function actionFor(req: DataRequest): Action {
    if (req.sub === 'pause' && req.method !== 'GET') return 'workspace.pause';
    if (req.sub === 'sending' && req.method === 'PUT') return 'settings.write'; // sending safeguards: owner or admin
    if (req.sub === 'enrichment' && req.rest.length === 0 && req.method === 'PUT') return 'settings.write';
    if (req.sub === 'agents' && req.method === 'DELETE' && req.rest.length === 1) return 'agents.delete';
    if (req.sub === 'credits') return 'credits.read';
    return req.method === 'GET' ? 'data.read' : 'data.write';
  }

  async function handle(req: DataRequest): Promise<DataResult> {
    if (!can(req.role, actionFor(req))) return fail(403, 'forbidden');
    const db = scoped(d.db, req.wid);
    const rt = await d.runtime.get(req.wid);
    const tz = (rt.env as Env).TZ || 'Asia/Kolkata';
    const now = rt.engine.now();
    switch (req.sub) {
      case 'people': return people(req, db, tz, now);
      case 'threads': return threads(req, db, tz);
      case 'activity': return activity(req, db, tz);
      case 'memory': return memory(req, db);
      case 'home': return home(req, db, tz, now);
      case 'pause': return pause(req);
      case 'sending': return sending(req, db);
      case 'enrichment': return enrichment(req, db, now);
      case 'missions': return missionRoutes(d, req, now);
      case 'credits': {
        if (req.rest.length) return fail(404, 'not_found');
        if (req.method !== 'GET') return fail(405, 'method_not_allowed');
        const days = Number(req.query.get('days') ?? 30);
        if (!Number.isInteger(days) || days < 1 || days > 366) return fail(400, 'invalid_days');
        return ok(await creditsView(d.db, req.wid, { days, now }));
      }
      case 'calls': {
        if (req.method !== 'GET') return fail(405, 'method_not_allowed');
        if (req.rest.length === 0) {
          const lim = Number(req.query.get('limit') ?? 30);
          return ok(await listCalls(d.db, req.wid, {
            agentId: req.query.get('agentId') ?? undefined,
            outcome: req.query.get('outcome') ?? undefined,
            from: req.query.get('from') ?? undefined,
            to: req.query.get('to') ?? undefined,
            q: req.query.get('q') ?? undefined,
            cursor: req.query.get('cursor') ?? undefined,
            limit: Number.isFinite(lim) && lim > 0 ? lim : 30,
          }));
        }
        if (req.rest.length === 1 && req.rest[0] === 'export.csv') {
          const csv = await exportCallsCsv(d.db, req.wid, {
            agentId: req.query.get('agentId') ?? undefined,
            outcome: req.query.get('outcome') ?? undefined,
            from: req.query.get('from') ?? undefined,
            to: req.query.get('to') ?? undefined,
            q: req.query.get('q') ?? undefined,
          });
          return { status: 200, body: csv };
        }
        if (req.rest.length === 1) {
          const detail = await getCallDetail(d.db, req.wid, req.rest[0]!);
          return detail ? ok({ call: detail }) : fail(404, 'not_found');
        }
        return fail(404, 'not_found');
      }
      case 'agents':
      case 'agent-templates': return d.agents ? d.agents.handle(req) : fail(404, 'not_found');
      default: return fail(404, 'not_found');
    }
  }

  return { handle };
}
export type WorkspaceData = ReturnType<typeof createWorkspaceData>;
