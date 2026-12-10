import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import type { Db } from '../db.js';
import { ws } from '../tenancy/scope.js';
import type { Engine } from '../engine.js';
import { rowToLead, rowToEvent } from '../engine.js';
import { isInboundSignal } from '../conversation.js';
import { usableChannels, type PolicyConfig } from '../policy.js';
import type { Channel, ChannelAdapter, Lead, LeadContext } from '../types.js';
import type { BaileysAdapter } from '../channels/baileys.js';
import { buildReport, buildInboundSpeed, type ReportRange } from './analytics.js';
import type { IngestResult, IntakeInput } from './leads-intake.js';
import { emailProviderFromEnv } from '../channels/emailingagents.js';
import { whatsappHealth } from './whatsapp-health.js';
import type { Analyst } from '../agents/analyst.js';
import { buildSetup, buildToday, fmtWhen, getConversation, latestMeeting, listConversations, needsYouCount, TOOK_OVER_REASON } from './conversations.js';

type Env = Record<string, string | undefined>;
export type ApiResult = { status: number; body: unknown };

export interface UiCtx {
  db: Db;
  engine: Engine;
  env: Env;
  policy: PolicyConfig;
  state: { paused: boolean };
  dryRun: Record<Channel, boolean>;
  approval: string;
  baileys: BaileysAdapter | null;
  analyst: Analyst;
  readBody(): Promise<string>;
  adapters?: Record<Channel, ChannelAdapter>; // for the Setup "send a test email" button only
  leadIntake?: (input: IntakeInput, o: { defaultSource: string; consent?: 'inbound' | 'existing_contact' }) => Promise<IngestResult>;
}

const testEmailTimes = new WeakMap<object, number[]>(); // per engine: sends in the last 10 minutes
const testCallTimes = new WeakMap<object, number[]>(); // per engine: test calls in the last 10 minutes
const ok = (body: unknown): ApiResult => ({ status: 200, body });
const err = (status: number, error: string): ApiResult => ({ status, body: { error } });

// ---- date helpers (ranges are whole local days in TZ) ----
function tzOffsetMs(utcMs: number, tz: string): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]),
  );
  return Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!) - utcMs;
}
/** Start (UTC instant) of the local calendar day `y-m-d` in tz. */
export function startOfLocalDay(y: number, m: number, d: number, tz: string): Date {
  const guess = Date.UTC(y, m - 1, d);
  let t = guess - tzOffsetMs(guess, tz);
  t = guess - tzOffsetMs(t, tz);
  return new Date(t);
}
export function localYmd(now: Date, tz: string): [number, number, number] {
  const s = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const [y, m, d] = s.split('-').map(Number);
  return [y!, m!, d!];
}

export function parseRange(q: URLSearchParams, now: Date, tz: string): { range: ReportRange; label: string } | { error: string } {
  const r = q.get('range') || 'all';
  const [y, m, d] = localYmd(now, tz);
  const today = startOfLocalDay(y, m, d, tz);
  const addDays = (dt: Date, n: number) => { const [yy, mm, dd] = localYmd(new Date(dt.getTime() + 12 * 3600e3), tz); return startOfLocalDay(yy, mm, dd + n, tz); };
  if (r === 'all') return { range: {}, label: 'All time' };
  if (r === 'today') return { range: { from: today }, label: 'Today' };
  if (r === '7d') return { range: { from: addDays(today, -6) }, label: 'Last 7 days' };
  if (r === '30d') return { range: { from: addDays(today, -29) }, label: 'Last 30 days' };
  if (r === 'custom') {
    const parse = (v: string | null) => {
      const mm = v && /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
      return mm ? startOfLocalDay(+mm[1]!, +mm[2]!, +mm[3]!, tz) : null;
    };
    const from = parse(q.get('from'));
    const toStart = parse(q.get('to'));
    if (!from || !toStart) return { error: 'Pick a start and an end date.' };
    const to = addDays(toStart, 1); // end date is inclusive
    if (to <= from) return { error: 'The end date must not be before the start date.' };
    return { range: { from, to }, label: `${q.get('from')} to ${q.get('to')}` };
  }
  return { error: 'unknown range' };
}

const likeEsc = (s: string) => s.replace(/[\\%_]/g, (c) => '\\' + c);
const LEAD_STATUSES = ['NEW', 'ACTIVE', 'BOOKED', 'DNC', 'COMPLETED'];

export function whatsappMode(env: Env, dryRun: Record<Channel, boolean>): 'cloud' | 'baileys' | 'dry-run' {
  if ((env.WHATSAPP_MODE || '').toLowerCase() === 'off') return 'dry-run';
  if ((env.WHATSAPP_MODE || 'cloud').toLowerCase() === 'baileys') return 'baileys';
  return dryRun.whatsapp ? 'dry-run' : 'cloud';
}

// Booleans and the configured cap only: never keys, ids or addresses.
export function emailStatus(env: Env, dryRun: Record<Channel, boolean>, policy: PolicyConfig) {
  const provider = emailProviderFromEnv(env);
  return {
    provider,
    live: !dryRun.email,
    inboundConfigured: provider === 'emailingagents' ? !!env.EA_WEBHOOK_SECRET : !!env.RESEND_WEBHOOK_SECRET,
    dailyCapPerInbox: policy.emailDailyCapPerInbox ?? 0,
  };
}

export async function openHandoffCount(db: Db): Promise<number> {
  return Number((await ws(db).query(`SELECT count(*)::int AS n FROM handoffs WHERE workspace_id=$WS AND status='open'`))[0].n);
}

const HANDOFF_RESOLUTIONS = ['resume', 'booked', 'closed', 'dnc'] as const;
const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');

// One "Needs you" card: lead, why, the lead's last reply (untrusted text), the conversation so far (compact) and the channels a human may reply on.
async function handoffCard(ctx: UiCtx, h: any) {
  const { engine, policy } = ctx;
  const db = ws(ctx.db);
  const lead = (await engine.getLead(h.lead_id))!;
  const evRows = await db.query(
    `SELECT * FROM (SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind IN ('message_sent','message_received','call_placed','call_ended','handoff','booked','dnc') ORDER BY ts DESC, id DESC LIMIT 14) t ORDER BY ts ASC, id ASC`,
    [h.lead_id],
  );
  const events = evRows.map(rowToEvent);
  const conversation = events.map((e) => {
    const p = e.payload as Record<string, any>;
    return {
      id: e.id, ts: e.ts, kind: e.kind, channel: e.channel, direction: e.direction,
      text: clip(p.body ?? p.text ?? p.transcript ?? p.objective ?? '', 700),
      ...(p.subject ? { subject: clip(p.subject, 200) } : {}),
      ...(p.by === 'human' ? { by: 'human' } : {}),
      ...(p.dryRun === true ? { dryRun: true } : {}),
      ...(e.kind === 'call_ended' ? { answered: p.answered === true } : {}),
      ...(e.kind === 'handoff' ? { action: p.action } : {}),
    };
  });
  const lastIn = [...events].reverse().find(isInboundSignal);
  const lp = (lastIn?.payload ?? {}) as Record<string, any>;
  const usable = (await usableChannels(db, lead, policy)).filter((c) => c === 'email' || c === 'whatsapp');
  return {
    id: Number(h.id), leadId: h.lead_id, status: h.status, resolution: h.resolution ?? null,
    reason: h.reason ?? '', summary: h.summary ?? '',
    createdAt: new Date(h.created_at).toISOString(), resolvedAt: h.resolved_at ? new Date(h.resolved_at).toISOString() : null,
    lead: { id: lead.id, name: lead.name, company: lead.company, phone: lead.phone, email: lead.email, status: lead.status },
    lastReply: lastIn ? { channel: lastIn.channel, ts: lastIn.ts, text: clip(lp.text ?? lp.transcript ?? '', 1500), intent: lp.intent ?? null } : null,
    conversation,
    channels: usable,
    deferredAck: h.status === 'open' ? await (async () => { const d = await engine.getDeferredAck(h.lead_id); return d ? { channel: d.channel, runAt: d.runAt } : null; })() : null,
  };
}

export async function pendingCount(db: Db): Promise<number> {
  return Number((await ws(db).query(`SELECT count(*)::int AS n FROM approvals WHERE workspace_id=$WS AND status='pending'`))[0].n);
}

// Returns null when the route is not a UI route (the server then falls through to the original admin routes).
export async function handleUiApi(ctx: UiCtx, method: string, seg: string[], q: URLSearchParams): Promise<ApiResult | null> {
  const { engine, env } = ctx;
  const db = ws(ctx.db);
  const tz = env.TZ || 'Asia/Kolkata';

  if (method === 'GET' && seg[0] === 'status' && seg.length === 1) {
    return ok({
      paused: ctx.state.paused,
      approvalMode: ctx.approval,
      dryRun: ctx.dryRun,
      whatsappMode: whatsappMode(env, ctx.dryRun),
      email: emailStatus(env, ctx.dryRun, ctx.policy),
      pendingApprovals: await pendingCount(db),
      openHandoffs: await openHandoffCount(db),
      needsYou: await needsYouCount(db), // open handoffs + people with drafts waiting: the nav badge on Today
      aiConfigured: ctx.analyst.configured,
      timezone: tz,
    });
  }


  // ----- redesigned screens: Today, Conversations, Setup (read models; see conversations.ts) -----
  if (method === 'GET' && seg[0] === 'today' && seg.length === 1) {
    const [y, m, d] = localYmd(engine.now(), tz);
    return ok(await buildToday(ctx, startOfLocalDay(y, m, d, tz)));
  }
  if (method === 'GET' && seg[0] === 'conversations' && seg.length === 1) {
    const r = await listConversations(ctx, q);
    return 'error' in r ? err(400, String(r.error)) : ok(r);
  }
  if (method === 'GET' && seg[0] === 'conversations' && seg.length === 2) {
    const r = await getConversation(ctx, seg[1]!);
    return r ? ok(r) : err(404, 'not found');
  }
  if (method === 'GET' && seg[0] === 'setup' && seg.length === 1) return ok(await buildSetup(ctx));

  // Change when the latest meeting is. Only the newest booking changes; the meeting itself is not created here (Mark meeting booked does that).
  // Not blocked while outreach is paused: like the other record-keeping writes, it sends nothing.
  if (method === 'POST' && seg[0] === 'leads' && seg.length === 3 && seg[2] === 'meeting') {
    let b: any;
    try { b = JSON.parse((await ctx.readBody()) || '{}'); } catch { return err(400, 'invalid json'); }
    if (typeof b?.startsAt !== 'string' || !b.startsAt.trim()) return err(400, 'startsAt is required');
    const when = new Date(b.startsAt);
    if (isNaN(when.getTime())) return err(400, 'startsAt is not a valid date');
    const lead = await engine.getLead(seg[1]!);
    if (!lead) return err(404, 'not found');
    const upd = await db.query(`UPDATE bookings SET starts_at=$2::timestamptz WHERE workspace_id=$WS AND id = (SELECT max(id) FROM bookings WHERE workspace_id=$WS AND lead_id=$1) RETURNING id`, [lead.id, when.toISOString()]);
    if (!upd.length) return err(409, 'no meeting to change for this person');
    await engine.log(lead.id, 'note', null, 'system', { text: `Meeting time set to ${fmtWhen(when, tz)}`, by: 'human' });
    return ok({ ok: true, meeting: await latestMeeting(db, lead.id, engine.now()) });
  }

  // "Take over": open a handoff from the UI so the AI stops for this person until it is handed back. Same row as an AI handoff.
  if (method === 'POST' && seg[0] === 'leads' && seg.length === 3 && seg[2] === 'handoff') {
    let b: any;
    try { b = JSON.parse((await ctx.readBody()) || '{}'); } catch { return err(400, 'invalid json'); }
    const lead = await engine.getLead(seg[1]!);
    if (!lead) return err(404, 'not found');
    const reason = clip(b?.reason, 200).trim() || TOOK_OVER_REASON;
    const existing = await engine.getOpenHandoff(lead.id);
    if (existing) return ok({ ok: true, already: true, openHandoffs: await openHandoffCount(db) });
    const r = await engine.openHandoff(lead.id, reason, 'You are handling this conversation yourself. The AI will not send anything until you hand it back.');
    if (!r.opened) return err(409, 'This conversation is already booked, closed or stopped, so there is nothing to take over.');
    return ok({ ok: true, already: false, openHandoffs: await openHandoffCount(db) });
  }

  // Setup: send ONE test email to an address the operator typed. Only on click, never in test mode, 3 per 10 minutes.
  if (method === 'POST' && seg[0] === 'setup' && seg.length === 2 && seg[1] === 'test-email') {
    let b: any;
    try { b = JSON.parse((await ctx.readBody()) || '{}'); } catch { return err(400, 'invalid json'); }
    const to = typeof b?.to === 'string' ? b.to.trim() : '';
    if (!/^[^\s@<>,;"]{1,64}@[^\s@<>,;"]{1,190}\.[^\s@<>,;"]{2,}$/.test(to) || to.length > 254) return err(400, 'Enter one email address, like you@example.com.');
    if (ctx.dryRun.email || !ctx.adapters?.email) return err(409, 'Email is in test mode, so a test email would only be recorded. Connect email first, then try again.');
    const now = Date.now();
    const times = (testEmailTimes.get(engine) ?? []).filter((t) => now - t < 10 * 60e3);
    if (times.length >= 3) return err(429, 'That is three test emails in ten minutes. Wait a little, then try again.');
    testEmailTimes.set(engine, [...times, now]);
    const probe = { id: 'setup-test', name: 'Setup test', email: to, phone: null, company: null, status: 'NEW', consent: 'inbound', attrs: {}, createdAt: new Date(now).toISOString() } as Lead;
    const r = await ctx.adapters.email.send(probe, { subject: 'Test email from your outreach setup', body: 'This is a test email to check that sending works. No reply is needed.' });
    if (!r.ok) return err(502, `The email provider said no: ${String(r.error ?? 'unknown error').slice(0, 200)}`);
    return ok({ ok: true, to });
  }

  // Setup: place ONE test call to a number the operator typed. Only on click, never in test mode, 3 per 10 minutes.
  // The lead is a synthetic in-memory object flagged attrs.setup_test and is NEVER written to the database: nothing can count it
  // (analytics, conversations, Today), schedule a wake-up or follow-up for it, and a late call-result webhook finds no lead and is ignored.
  if (method === 'POST' && seg[0] === 'setup' && seg.length === 2 && seg[1] === 'test-call') {
    let b: any;
    try { b = JSON.parse((await ctx.readBody()) || '{}'); } catch { return err(400, 'invalid json'); }
    const to = typeof b?.to === 'string' ? b.to.trim() : '';
    if (!/^\+[1-9]\d{6,14}$/.test(to)) return err(400, 'Enter one phone number with country code, like +919876543210.');
    const voice = ctx.adapters?.voice;
    if (ctx.dryRun.voice || !voice?.placeCall) return err(409, 'Calls are in test mode, so a test call would only be recorded. Connect calling first, then try again.');
    if (ctx.state.paused) return err(409, 'Outreach is paused. Resume it before placing a test call.');
    const now = Date.now();
    const times = (testCallTimes.get(engine) ?? []).filter((t) => now - t < 10 * 60e3);
    if (times.length >= 3) return err(429, 'That is three test calls in ten minutes. Wait a little, then try again.');
    testCallTimes.set(engine, [...times, now]);
    const iso = new Date(now).toISOString();
    const probe = { id: `setup-test-${randomUUID()}`, name: 'Setup test', email: null, phone: to, company: null, status: 'COMPLETED', consent: 'inbound', attrs: { setup_test: true }, createdAt: iso } as Lead;
    const lctx: LeadContext = { lead: probe, timeline: [], now: iso, stepsDone: { email: 0, whatsapp: 0, voice: 0 }, channelsAvailable: ['voice'], playbook: '' };
    const objective = 'This is a short test call placed from the setup screen to check that calling works. Say that this is only a test call, thank the person, and end the call politely. Do not sell anything, do not ask questions and do not book anything.';
    const r = await voice.placeCall(probe, objective, lctx);
    if (!r.ok) return err(502, `The calling provider said no: ${String(r.error ?? 'unknown error').slice(0, 200)}`);
    return ok({ ok: true, message: 'A test call is on its way. Your phone should ring in a few seconds. It is only a test and nothing is recorded as a lead.' });
  }

  // ----- leads: list/search with pagination -----
  if (method === 'GET' && seg[0] === 'leads' && seg.length === 1) {
    const limit = Math.min(Math.max(Number(q.get('limit')) || 100, 1), 500);
    const offset = Math.max(Number(q.get('offset')) || 0, 0);
    const status = q.get('status');
    const search = (q.get('q') || '').trim().slice(0, 100);
    const where: string[] = ['l.workspace_id=$WS'];
    const params: unknown[] = [];
    if (status) {
      if (!LEAD_STATUSES.includes(status)) return err(400, 'unknown status');
      params.push(status); where.push(`l.status = $${params.length}`);
    }
    if (search) {
      params.push(`%${likeEsc(search.toLowerCase())}%`);
      const i = params.length;
      const digits = search.replace(/\D/g, '');
      let cond = `lower(l.name) LIKE $${i} OR lower(coalesce(l.company,'')) LIKE $${i} OR lower(coalesce(l.email,'')) LIKE $${i}`;
      if (digits.length >= 3) { params.push(`%${digits}%`); cond += ` OR replace(coalesce(l.phone,''),'+','') LIKE $${params.length}`; }
      where.push(`(${cond})`);
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number((await db.query(`SELECT count(*)::int AS n FROM leads l ${w}`, params))[0].n);
    const rows = await db.query(
      `SELECT l.*, (SELECT max(ts) FROM events e WHERE e.workspace_id=$WS AND e.lead_id = l.id) AS last_event_at FROM leads l ${w}
       ORDER BY l.created_at DESC, l.id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    return ok({
      total, limit, offset,
      leads: rows.map((r) => ({ ...rowToLead(r), lastEventAt: r.last_event_at ? new Date(r.last_event_at).toISOString() : null })),
    });
  }

  if (method === 'POST' && seg[0] === 'leads' && seg.length === 3 && seg[2] === 'dnc') {
    const lead = await engine.getLead(seg[1]!);
    if (!lead) return err(404, 'not found');
    if (lead.status !== 'DNC') await engine.markDnc(lead.id, 'marked do-not-contact by operator (web UI)');
    return ok({ ok: true, status: 'DNC' });
  }

  // ----- operator test lead: same intake as the webhook. consent=inbound only if the operator ticked "asked to be contacted" -----
  if (method === 'POST' && seg[0] === 'leads' && seg.length === 2 && seg[1] === 'intake') {
    if (!ctx.leadIntake) return err(503, 'lead intake not available');
    let b: any;
    try { b = JSON.parse((await ctx.readBody()) || '{}'); } catch { return err(400, 'invalid json'); }
    const str = (v: unknown, n: number) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
    const input: IntakeInput = {
      name: str(b?.name, 200) || undefined, phone: str(b?.phone, 40) || undefined, email: str(b?.email, 200) || undefined,
      company: str(b?.company, 200) || undefined, extras: {},
      consentText: b?.asked_to_be_contacted === true ? 'Operator confirmed this person asked to be contacted (test lead from the web UI)' : undefined,
    };
    const r = await ctx.leadIntake(input, { defaultSource: 'admin_test', consent: b?.asked_to_be_contacted === true ? 'inbound' : 'existing_contact' });
    if (!r.ok) return err(r.status, r.error ?? 'could not add the lead');
    return ok({ lead_id: r.leadId, duplicate: r.duplicate, contactable: r.contactable !== false, consent: b?.asked_to_be_contacted === true ? 'inbound' : 'existing_contact' });
  }

  // ----- Needs you: human handoffs -----
  if (method === 'GET' && seg[0] === 'handoffs' && seg.length === 1) {
    const status = q.get('status') || 'open';
    if (status !== 'open' && status !== 'resolved') return err(400, 'unknown status');
    const rows = await db.query(
      `SELECT * FROM handoffs WHERE workspace_id=$WS AND status=$1 ORDER BY ${status === 'open' ? 'created_at, id' : 'resolved_at DESC, id DESC'} LIMIT ${status === 'open' ? 200 : 50}`, [status]);
    const handoffs = [];
    for (const r of rows) handoffs.push(await handoffCard(ctx, r));
    return ok({ open: await openHandoffCount(db), paused: ctx.state.paused, dryRun: ctx.dryRun, handoffs });
  }

  if (method === 'POST' && seg[0] === 'handoffs' && seg.length === 3 && seg[2] === 'resolve') {
    let b: any;
    try { b = JSON.parse((await ctx.readBody()) || '{}'); } catch { return err(400, 'invalid json'); }
    const resolution = b?.resolution;
    if (!(HANDOFF_RESOLUTIONS as readonly string[]).includes(resolution)) return err(400, 'resolution must be resume, booked, closed or dnc');
    let startsAt: string | null = null;
    if (b?.startsAt != null && b.startsAt !== '') {
      const d = new Date(String(b.startsAt));
      if (isNaN(d.getTime())) return err(400, 'startsAt is not a valid date');
      startsAt = d.toISOString();
    }
    const leadId = seg[1]!;
    if (!(await engine.getOpenHandoff(leadId))) return err(404, 'no open handoff for this lead');
    const r = await engine.resolveHandoff(leadId, resolution, clip(b?.note, 1000) || undefined, { startsAt });
    if (!r.ok) return err(409, r.error ?? 'could not resolve');
    return ok({ ok: true, status: (await engine.getLead(leadId))?.status ?? null, openHandoffs: await openHandoffCount(db) });
  }

  // A person writes the reply. Sends right away (no approval queue) but still passes the safety rules; refused while paused.
  if (method === 'POST' && seg[0] === 'leads' && seg.length === 3 && seg[2] === 'reply') {
    let b: any;
    try { b = JSON.parse((await ctx.readBody()) || '{}'); } catch { return err(400, 'invalid json'); }
    const channel = b?.channel;
    if (channel !== 'email' && channel !== 'whatsapp') return err(400, 'channel must be email or whatsapp');
    const body = typeof b?.body === 'string' ? b.body.trim() : '';
    if (!body) return err(400, 'Write a message first.');
    if (body.length > 5000) return err(400, 'That message is too long (limit 5000 characters).');
    if (!(await engine.getLead(seg[1]!))) return err(404, 'not found');
    if (ctx.state.paused) return { status: 409, body: { ok: false, error: 'Outreach is paused. Resume it before sending a reply.' } };
    const r = await engine.humanReply(seg[1]!, channel, { subject: typeof b?.subject === 'string' ? b.subject : undefined, body });
    if (!r.ok) return { status: 409, body: { ok: false, error: `Not sent: ${r.error}`, reason: r.error, ...(r.retryAt ? { retryAt: r.retryAt } : {}) } };
    return ok({ ok: true, channel, recorded: r.dryRun, conversational: r.conversational });
  }

  // ----- approvals: same rows as before plus channel/objective and the lead's research brief (if any) -----
  if (method === 'GET' && seg[0] === 'approvals' && seg.length === 1) {
    const status = q.get('status') || 'pending';
    const rows = await db.query(
      `SELECT a.*, l.name AS lead_name, l.company AS lead_company, l.status AS lead_status,
         (SELECT e.payload FROM events e WHERE e.workspace_id=$WS AND e.lead_id = a.lead_id AND e.kind = 'research' ORDER BY e.ts DESC, e.id DESC LIMIT 1) AS research
       FROM approvals a JOIN leads l ON l.workspace_id = a.workspace_id AND l.id = a.lead_id WHERE a.workspace_id=$WS AND a.status = $1 ORDER BY a.id LIMIT 200`,
      [status],
    );
    return ok({ approvals: rows });
  }

  // ----- WhatsApp -----
  if (method === 'GET' && seg[0] === 'whatsapp' && seg.length === 2 && seg[1] === 'status') {
    const mode = whatsappMode(env, ctx.dryRun);
    const state = mode === 'baileys' ? (ctx.baileys?.status() ?? 'closed') : mode === 'cloud' ? 'cloud' : 'dry-run';
    return ok({
      mode, state,
      needsPairing: mode === 'baileys' && state !== 'open' && !!ctx.baileys?.qr(),
      outreachPaused: ctx.state.paused,
      health: await whatsappHealth(db, ctx.policy, engine.now()),
    });
  }
  if (method === 'GET' && seg[0] === 'whatsapp' && seg.length === 2 && seg[1] === 'qr') {
    if (!ctx.baileys) return ok({ state: whatsappMode(env, ctx.dryRun), qr: false, svg: null });
    const raw = ctx.baileys.qr();
    if (!raw) return ok({ state: ctx.baileys.status(), qr: false, svg: null });
    const svg = await QRCode.toString(raw, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' });
    return ok({ state: ctx.baileys.status(), qr: true, svg });
  }

  // ----- dashboard -----
  if (method === 'GET' && seg[0] === 'dashboard' && seg.length === 1) {
    const pr = parseRange(q, engine.now(), tz);
    if ('error' in pr) return err(400, pr.error);
    const { range } = pr;
    const report = await buildReport(db, env, range);
    const evCond: string[] = [];
    const bkCond: string[] = [];
    const ep: unknown[] = [];
    const bp: unknown[] = [];
    if (range.from) { ep.push(range.from.toISOString()); evCond.push(`e.ts >= $${ep.length}::timestamptz`); bp.push(range.from.toISOString()); bkCond.push(`b.created_at >= $${bp.length}::timestamptz`); }
    if (range.to) { ep.push(range.to.toISOString()); evCond.push(`e.ts < $${ep.length}::timestamptz`); bp.push(range.to.toISOString()); bkCond.push(`b.created_at < $${bp.length}::timestamptz`); }
    const errs = await db.query(
      `SELECT e.id, e.ts, e.lead_id, l.name AS lead_name, e.channel, e.payload FROM events e JOIN leads l ON l.workspace_id = e.workspace_id AND l.id = e.lead_id
       WHERE e.workspace_id=$WS AND e.kind = 'error' ${evCond.length ? 'AND ' + evCond.join(' AND ') : ''} ORDER BY e.ts DESC, e.id DESC LIMIT 10`, ep);
    const meetings = await db.query(
      `SELECT b.id, b.starts_at, b.source, b.created_at, b.lead_id, l.name AS lead_name, l.company AS lead_company
       FROM bookings b JOIN leads l ON l.workspace_id = b.workspace_id AND l.id = b.lead_id WHERE b.workspace_id=$WS ${bkCond.length ? 'AND ' + bkCond.join(' AND ') : ''} ORDER BY b.created_at DESC LIMIT 50`, bp);
    const inbound = await buildInboundSpeed(db, range, engine.now());
    return ok({
      label: pr.label, report, inbound, paused: ctx.state.paused, timezone: tz, openHandoffs: report.openHandoffs,
      recentErrors: errs.map((r) => ({
        id: r.id, ts: new Date(r.ts).toISOString(), leadId: r.lead_id, leadName: r.lead_name, channel: r.channel,
        message: String(r.payload?.error ?? r.payload?.where ?? 'unknown error').slice(0, 300),
      })),
      meetings: meetings.map((r) => ({
        id: r.id, leadId: r.lead_id, leadName: r.lead_name, company: r.lead_company, source: r.source,
        startsAt: r.starts_at ? new Date(r.starts_at).toISOString() : null, bookedAt: new Date(r.created_at).toISOString(),
      })),
    });
  }

  // ----- analyst -----
  if (method === 'POST' && seg[0] === 'analyst' && seg.length === 1) {
    let b: any;
    try { b = JSON.parse((await ctx.readBody()) || '{}'); } catch { return err(400, 'invalid json'); }
    const question = typeof b?.question === 'string' ? b.question.trim().slice(0, 1000) : '';
    if (!question) return err(400, 'Type a question first.');
    const history = Array.isArray(b?.history)
      ? b.history.slice(-10).filter((m: any) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
          .map((m: any) => ({ role: m.role as 'user' | 'assistant', content: String(m.content).slice(0, 2000) }))
      : [];
    const task = b?.task === 'playbook_advice' ? 'playbook_advice' : undefined;
    const r = await ctx.analyst.ask(question, history, { task });
    return { status: r.rateLimited ? 429 : 200, body: r };
  }

  return null;
}
