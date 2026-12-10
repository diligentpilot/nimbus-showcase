import type { Db } from '../db.js';
import { ws } from '../tenancy/scope.js';

type Env = Record<string, string | undefined>;
const CHANNELS = ['email', 'whatsapp', 'voice'] as const;

export interface Report {
  generatedAt: string;
  funnel: { leads: number; contacted: number; replied: number; interested: number; booked: number; dnc: number };
  channels: Record<string, {
    sends: number; callsPlaced: number; replies: number; callsEnded: number; answeredCalls: number; callMinutes: number;
  }>;
  steps: { channel: string; step: number; sent: number; replied: number; booked: number; replyRate: number }[];
  repliesByHour: { hour: number; replies: number }[];
  meetings: { total: number; bySource: Record<string, number> };
  dncRate: number; // DNC leads / contacted leads
  errors: number;
  policyBlocks: number;
  policyBlockReasons: { reason: string; count: number }[];
  pendingApprovals: number;
  openHandoffs: number; // leads waiting on a human ("Needs you")
  cost: {
    currency: string;
    email: number; whatsapp: number; voice: number; total: number;
    perMeeting: number | null;
  };
}

const REPLY_COND = `(kind = 'message_received' OR (kind = 'call_ended' AND payload->>'answered' = 'true'))`;

function num(env: Env, k: string): number {
  const v = Number(env[k]);
  return Number.isFinite(v) && env[k] !== undefined && env[k] !== '' ? v : 0;
}
const round = (n: number, p = 2) => Math.round(n * 10 ** p) / 10 ** p;

export interface ReportRange { from?: Date; to?: Date } // [from, to)

export async function buildReport(db: Db, env: Env = {}, range: ReportRange = {}): Promise<Report> {
  db = ws(db);
  const tz = env.TZ || 'Asia/Kolkata';
  const ranged = !!(range.from || range.to);
  // Timestamps come from Date.toISOString() (validated), so inlining them is injection-safe.
  const iso = (d: Date) => {
    if (isNaN(d.getTime())) throw new Error('invalid report range');
    return d.toISOString();
  };
  const tsConds = (col: string) => [
    ...(range.from ? [`${col} >= '${iso(range.from)}'::timestamptz`] : []),
    ...(range.to ? [`${col} < '${iso(range.to)}'::timestamptz`] : []),
  ];
  // Events table, restricted to the range when one is given.
  const EV = (alias = 'events') => `(SELECT * FROM events WHERE ${['workspace_id=$WS', ...tsConds('ts')].join(' AND ')}) ${alias}`;
  const where = (col: string) => (ranged && tsConds(col).length ? `WHERE ${tsConds(col).join(' AND ')}` : '');
  const wsWhere = (col: string) => `WHERE ${['workspace_id=$WS', ...tsConds(col)].join(' AND ')}`;

  const f = (await db.query(ranged ? `
    SELECT
      (SELECT count(*)::int FROM leads ${wsWhere('created_at')}) AS leads,
      (SELECT count(DISTINCT lead_id)::int FROM ${EV()} WHERE kind IN ('message_sent','call_placed')) AS contacted,
      (SELECT count(DISTINCT lead_id)::int FROM ${EV()} WHERE ${REPLY_COND}) AS replied,
      (SELECT count(DISTINCT lead_id)::int FROM ${EV()} WHERE kind = 'booked' OR (kind = 'wake' AND payload->>'trigger' = 'inbound interested') OR (kind IN ('message_received','call_ended') AND payload->>'intent' = 'interested')) AS interested,
      (SELECT count(DISTINCT lead_id)::int FROM ${EV()} WHERE kind = 'booked') AS booked,
      (SELECT count(DISTINCT lead_id)::int FROM ${EV()} WHERE kind = 'dnc') AS dnc` : `
    SELECT
      (SELECT count(*)::int FROM leads WHERE workspace_id=$WS) AS leads,
      (SELECT count(DISTINCT lead_id)::int FROM ${EV()} WHERE kind IN ('message_sent','call_placed')) AS contacted,
      (SELECT count(DISTINCT lead_id)::int FROM ${EV()} WHERE ${REPLY_COND}) AS replied,
      (SELECT count(*)::int FROM leads l WHERE l.workspace_id=$WS AND (l.status = 'BOOKED' OR EXISTS (
         SELECT 1 FROM events e WHERE e.workspace_id=$WS AND e.lead_id = l.id AND ((e.kind = 'wake' AND e.payload->>'trigger' = 'inbound interested') OR (e.kind IN ('message_received','call_ended') AND e.payload->>'intent' = 'interested'))))) AS interested,
      (SELECT count(*)::int FROM leads WHERE workspace_id=$WS AND status = 'BOOKED') AS booked,
      (SELECT count(*)::int FROM leads WHERE workspace_id=$WS AND status = 'DNC') AS dnc`))[0];

  const chRows = await db.query(`
    SELECT channel,
      count(*) FILTER (WHERE kind = 'message_sent')::int AS sends,
      count(*) FILTER (WHERE kind = 'call_placed')::int AS calls_placed,
      count(*) FILTER (WHERE kind = 'message_received')::int AS replies,
      count(*) FILTER (WHERE kind = 'call_ended')::int AS calls_ended,
      count(*) FILTER (WHERE kind = 'call_ended' AND payload->>'answered' = 'true')::int AS answered_calls,
      coalesce(sum((payload->>'durationSec')::numeric) FILTER (WHERE kind = 'call_ended'), 0)::float8 AS call_seconds
    FROM ${EV()} WHERE channel IS NOT NULL GROUP BY channel`);
  const channels: Report['channels'] = {};
  for (const c of CHANNELS) channels[c] = { sends: 0, callsPlaced: 0, replies: 0, callsEnded: 0, answeredCalls: 0, callMinutes: 0 };
  for (const r of chRows) {
    channels[r.channel] = {
      sends: r.sends, callsPlaced: r.calls_placed, replies: r.replies, callsEnded: r.calls_ended,
      answeredCalls: r.answered_calls, callMinutes: round(Number(r.call_seconds) / 60),
    };
  }

  // A touch "converts" if the lead replied (or answered) after it and before the lead's next touch.
  const stepRows = await db.query(`
    WITH touches AS (
      SELECT lead_id, ts, channel,
        row_number() OVER (PARTITION BY lead_id, channel ORDER BY ts, id) AS step,
        lead(ts) OVER (PARTITION BY lead_id ORDER BY ts, id) AS next_ts
      FROM events WHERE workspace_id=$WS AND kind IN ('message_sent','call_placed')
    )
    SELECT t.channel, t.step::int AS step, count(*)::int AS sent,
      count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM events r WHERE r.workspace_id=$WS AND r.lead_id = t.lead_id AND r.ts > t.ts AND (t.next_ts IS NULL OR r.ts <= t.next_ts)
          AND (r.kind = 'message_received' OR (r.kind = 'call_ended' AND r.payload->>'answered' = 'true'))))::int AS replied,
      count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM events b WHERE b.workspace_id=$WS AND b.lead_id = t.lead_id AND b.kind = 'booked' AND b.ts > t.ts AND (t.next_ts IS NULL OR b.ts <= t.next_ts)))::int AS booked
    FROM touches t ${where('t.ts')} GROUP BY t.channel, t.step ORDER BY t.channel, t.step`);
  const steps = stepRows.map((r) => ({
    channel: r.channel as string, step: r.step as number, sent: r.sent as number, replied: r.replied as number,
    booked: r.booked as number, replyRate: r.sent ? round(r.replied / r.sent, 3) : 0,
  }));

  const hourRows = await db.query(
    `SELECT extract(hour FROM (ts AT TIME ZONE $1))::int AS h, count(*)::int AS n FROM ${EV()} WHERE ${REPLY_COND} GROUP BY 1`,
    [tz],
  );
  const repliesByHour = Array.from({ length: 24 }, (_, hour) => ({
    hour, replies: hourRows.find((r) => r.h === hour)?.n ?? 0,
  }));

  const bk = await db.query(`SELECT coalesce(source,'unknown') AS source, count(*)::int AS n FROM bookings ${wsWhere('created_at')} GROUP BY 1`);
  const bySource: Record<string, number> = {};
  for (const r of bk) bySource[r.source] = r.n;
  const meetingsTotal = bk.reduce((a, r) => a + r.n, 0);

  const kinds = (await db.query(`SELECT
      count(*) FILTER (WHERE kind = 'error')::int AS errors,
      count(*) FILTER (WHERE kind = 'policy_block')::int AS blocks FROM ${EV()}`))[0];
  const reasons = await db.query(
    `SELECT payload->>'reason' AS reason, count(*)::int AS n FROM ${EV()} WHERE kind = 'policy_block' GROUP BY 1 ORDER BY n DESC LIMIT 8`,
  );
  const pending = (await db.query(`SELECT count(*)::int AS n FROM approvals WHERE workspace_id=$WS AND status = 'pending'`))[0].n as number;

  const openHandoffs = Number((await db.query(`SELECT count(*)::int AS n FROM handoffs WHERE workspace_id=$WS AND status = 'open'`))[0].n);

  const cEmail = round(channels.email!.sends * num(env, 'COST_EMAIL'));
  const cWa = round(channels.whatsapp!.sends * num(env, 'COST_WHATSAPP'));
  const cVoice = round(channels.voice!.callMinutes * num(env, 'COST_VOICE_PER_MIN'));
  const total = round(cEmail + cWa + cVoice);

  return {
    generatedAt: new Date().toISOString(),
    funnel: f,
    channels, steps, repliesByHour,
    meetings: { total: meetingsTotal, bySource },
    dncRate: f.contacted ? round(f.dnc / f.contacted, 4) : 0,
    errors: kinds.errors, policyBlocks: kinds.blocks,
    policyBlockReasons: reasons.map((r) => ({ reason: r.reason ?? '(none)', count: r.n })),
    pendingApprovals: pending,
    openHandoffs,
    cost: {
      currency: env.COST_CURRENCY || 'INR',
      email: cEmail, whatsapp: cWa, voice: cVoice, total,
      perMeeting: meetingsTotal ? round(total / meetingsTotal) : null,
    },
  };
}

const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(1)}%` : '-');

export function formatReport(r: Report): string {
  const L: string[] = [];
  const fn = r.funnel;
  L.push('=== FUNNEL ===');
  L.push(`Leads        ${fn.leads}`);
  L.push(`Contacted    ${fn.contacted}  (${pct(fn.contacted, fn.leads)} of leads)`);
  L.push(`Replied      ${fn.replied}  (${pct(fn.replied, fn.contacted)} of contacted; includes opt-outs)`);
  L.push(`Interested   ${fn.interested}  (${pct(fn.interested, fn.contacted)} of contacted)`);
  L.push(`Booked       ${fn.booked}  (${pct(fn.booked, fn.contacted)} of contacted)`);
  L.push(`DNC          ${fn.dnc}  (${pct(fn.dnc, fn.contacted)} of contacted)`);
  L.push('', '=== CHANNELS ===');
  for (const [c, v] of Object.entries(r.channels)) {
    if (c === 'voice') L.push(`voice     calls placed ${v.callsPlaced}, answered ${v.answeredCalls}/${v.callsEnded}, ${v.callMinutes} min`);
    else L.push(`${c.padEnd(9)} sent ${v.sends}, replies ${v.replies} (${pct(v.replies, v.sends)})`);
  }
  L.push('', '=== CADENCE STEPS (reply before next touch) ===');
  if (!r.steps.length) L.push('(no touches yet)');
  for (const s of r.steps) L.push(`${s.channel.padEnd(9)} #${s.step}  sent ${s.sent}  replied ${s.replied} (${pct(s.replied, s.sent)})  booked ${s.booked}`);
  L.push('', '=== REPLIES BY HOUR (local) ===');
  const active = r.repliesByHour.filter((h) => h.replies > 0);
  L.push(active.length ? active.map((h) => `${String(h.hour).padStart(2, '0')}:00 ${'#'.repeat(Math.min(h.replies, 40))} ${h.replies}`).join('\n') : '(no replies yet)');
  L.push('', '=== MEETINGS ===');
  L.push(`Booked: ${r.meetings.total} ${Object.keys(r.meetings.bySource).length ? JSON.stringify(r.meetings.bySource) : ''}`);
  L.push('', '=== HEALTH ===');
  L.push(`DNC rate: ${(r.dncRate * 100).toFixed(2)}%   errors: ${r.errors}   policy blocks: ${r.policyBlocks}   pending approvals: ${r.pendingApprovals}   waiting on you: ${r.openHandoffs}`);
  for (const p of r.policyBlockReasons) L.push(`  block: ${p.reason} x${p.count}`);
  L.push('', `=== ESTIMATED COST (${r.cost.currency}) ===`);
  L.push(`email ${r.cost.email}  whatsapp ${r.cost.whatsapp}  voice ${r.cost.voice}  total ${r.cost.total}`);
  L.push(`cost per meeting: ${r.cost.perMeeting ?? 'n/a (no meetings yet)'}`);
  return L.join('\n');
}

// ---------- Speed to lead (inbound leads only: attrs.inbound = true) ----------
export interface InboundSpeed {
  leads: number; // inbound leads in range whose SLA clock has started
  pending: number; // inbound leads in range still waiting for their window to open
  attempted: number; // of `leads`, how many have had a first outbound attempt (call or message)
  medianSec: number | null; // time from SLA start (arrival, or window start for after-hours leads) to first attempt
  p90Sec: number | null; // nearest-rank 90th percentile
  within1minPct: number | null; // % of `leads` attempted within 60 s (leads not yet attempted count as misses)
  within5minPct: number | null;
  callsPlaced: number;
  callsEnded: number;
  callsAnswered: number;
  answerRate: number | null; // answered / ended calls, percent
  connected: number; // leads with an answered call or a reply
  qualified: number; // leads with a stored qualification
  qualificationRate: number | null; // qualified / leads with an answered call, percent
  meetings: number; // inbound leads with a booked meeting
}

export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1]!;
}
export function median(sorted: number[]): number | null {
  if (!sorted.length) return null;
  const m = sorted.length >> 1;
  return sorted.length % 2 ? sorted[m]! : (sorted[m - 1]! + sorted[m]!) / 2;
}

/** Pure speed maths. `rows` = one per inbound lead: SLA start and first attempt as epoch ms (null if none yet). */
export function computeSpeed(rows: { slaStart: number; firstAttempt: number | null }[], nowMs: number) {
  const started = rows.filter((r) => r.slaStart <= nowMs);
  const secs = started.filter((r) => r.firstAttempt != null).map((r) => Math.max(0, (r.firstAttempt! - r.slaStart) / 1000)).sort((a, b) => a - b);
  const pc = (n: number) => (started.length ? round((n / started.length) * 100, 1) : null);
  return {
    leads: started.length, pending: rows.length - started.length, attempted: secs.length,
    medianSec: median(secs) == null ? null : round(median(secs)!, 1), p90Sec: percentile(secs, 90) == null ? null : round(percentile(secs, 90)!, 1),
    within1minPct: pc(secs.filter((x) => x <= 60).length), within5minPct: pc(secs.filter((x) => x <= 300).length),
  };
}

export async function buildInboundSpeed(db: Db, range: ReportRange = {}, now: Date = new Date()): Promise<InboundSpeed> {
  db = ws(db);
  const params: unknown[] = [];
  const conds = [`workspace_id=$WS`, `attrs->>'inbound' = 'true'`];
  if (range.from) { params.push(range.from.toISOString()); conds.push(`(attrs->>'received_at')::timestamptz >= $${params.length}::timestamptz`); }
  if (range.to) { params.push(range.to.toISOString()); conds.push(`(attrs->>'received_at')::timestamptz < $${params.length}::timestamptz`); }
  const leads = await db.query(
    `SELECT id, attrs->>'sla_start_at' AS sla, attrs->>'received_at' AS rec, attrs->>'first_touch_attempt_at' AS att, jsonb_exists(attrs, 'qualification') AS q
     FROM leads WHERE ${conds.join(' AND ')}`,
    params,
  );
  const ids = leads.map((l) => l.id as string);
  const speed = computeSpeed(
    leads.map((l) => ({ slaStart: Date.parse(l.sla ?? l.rec), firstAttempt: l.att ? Date.parse(l.att) : null })).filter((r) => !Number.isNaN(r.slaStart)),
    now.getTime(),
  );
  let callsPlaced = 0, callsEnded = 0, callsAnswered = 0, meetings = 0, connected = 0, answeredLeads = 0;
  if (ids.length) {
    const c = (await db.query(
      `SELECT count(*) FILTER (WHERE kind='call_placed')::int AS placed, count(*) FILTER (WHERE kind='call_ended')::int AS ended,
         count(*) FILTER (WHERE kind='call_ended' AND payload->>'answered'='true')::int AS answered,
         count(DISTINCT lead_id) FILTER (WHERE (kind='call_ended' AND payload->>'answered'='true') OR kind='message_received')::int AS connected,
         count(DISTINCT lead_id) FILTER (WHERE kind='call_ended' AND payload->>'answered'='true')::int AS answered_leads
       FROM events WHERE workspace_id=$WS AND lead_id = ANY($1::text[])`, [ids]))[0];
    callsPlaced = c.placed; callsEnded = c.ended; callsAnswered = c.answered; connected = c.connected; answeredLeads = c.answered_leads;
    meetings = Number((await db.query(`SELECT count(DISTINCT lead_id)::int AS n FROM bookings WHERE workspace_id=$WS AND lead_id = ANY($1::text[])`, [ids]))[0].n);
  }
  const qualified = leads.filter((l) => l.q).length;
  return {
    ...speed, callsPlaced, callsEnded, callsAnswered,
    answerRate: callsEnded ? round((callsAnswered / callsEnded) * 100, 1) : null,
    connected, qualified,
    qualificationRate: answeredLeads ? round((qualified / answeredLeads) * 100, 1) : null,
    meetings,
  };
}
