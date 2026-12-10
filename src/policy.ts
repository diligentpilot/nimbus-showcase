import type { Db } from './db.js';
import { ws } from './tenancy/scope.js';
import type { Action, Channel, Lead } from './types.js';
import { isSocial, SOCIAL_CHANNELS, SOCIAL_NAME, type SocialChannel } from './types.js';

export interface PolicyConfig {
  tz: string;
  windowStartHour: number; // inclusive, local
  windowEndHour: number; // exclusive, local
  maxTouchesPerDay: number;
  maxTotalTouches: number;
  minHoursBetweenSameChannel: number;
  allowColdWhatsapp: boolean; // false: only inbound / existing contacts get WhatsApp
  allowColdCalls: boolean;
  // Inbound speed-to-lead leads (consent 'inbound' AND attrs.inbound === true) asked to be contacted, so the follow-up
  // cadence needs more than the cold-outreach defaults. These apply ONLY to such leads; everything else is unchanged.
  inboundMaxTouchesPerDay: number; // rolling 24h cap for inbound leads (never lower than maxTouchesPerDay)
  inboundMinMinutesBetweenSameChannel: number; // spacing on one channel for inbound leads (never higher than the standard spacing)
  // Inbound enquirers on the DND registry may be called only when this is true. Default false. Confirm with your lawyer or
  // telecom advisor before enabling; this system does not give legal advice. WhatsApp stays blocked for DND numbers.
  allowInboundDndCalls: boolean;
  // Email provider inbox cap: max email sends per rolling 24h across ALL leads (one sending inbox). 0 = off.
  emailDailyCapPerInbox: number;
  // Conversational fast-lane: a reply to a message the lead just sent (see conversationalLane) is exempt from the same-channel
  // spacing and the daily touch cap, but at most this many such replies per lead per rolling 24h (stops two bots looping).
  maxConversationalRepliesPer24h: number;
  // WhatsApp account-health limits (apply to every WhatsApp send from this number)
  whatsappWarmupStart?: string; // ISO date the number started being used; unset = brand new
  whatsappRamp: { fromDay: number; cap: number }[]; // max WhatsApp messages per rolling 24h by account age
  whatsappMinGapSeconds: number; // minimum spacing between any two WhatsApp sends
  whatsappMaxPerLead: number; // lifetime WhatsApp sends per lead
  whatsappErrorPauseThreshold: number; // this many send errors in an hour pauses WhatsApp
  whatsappNoReplyGuard: { minSent: number; days: number }; // many sends and zero replies = pause for a human
}

export const defaultPolicy: PolicyConfig = {
  tz: 'Asia/Kolkata',
  windowStartHour: 9,
  windowEndHour: 21,
  maxTouchesPerDay: 2,
  maxTotalTouches: 12,
  minHoursBetweenSameChannel: 20,
  allowColdWhatsapp: false,
  allowColdCalls: true,
  inboundMaxTouchesPerDay: 6,
  inboundMinMinutesBetweenSameChannel: 20,
  allowInboundDndCalls: false,
  emailDailyCapPerInbox: 0,
  maxConversationalRepliesPer24h: 6,
  whatsappRamp: [
    { fromDay: 0, cap: 5 },
    { fromDay: 3, cap: 10 },
    { fromDay: 7, cap: 20 },
    { fromDay: 14, cap: 30 },
    { fromDay: 21, cap: 40 },
  ],
  whatsappMinGapSeconds: 120,
  whatsappMaxPerLead: 3,
  whatsappErrorPauseThreshold: 3,
  whatsappNoReplyGuard: { minSent: 15, days: 7 },
};

/**
 * A test contact is the owner's own number or a test number (leads.attrs.test_contact === true, strictly the boolean true, set only by a
 * human decision: see src/ops/test-contact.ts). For such a contact ONLY, the policy gate skips the same-channel spacing, the daily touch
 * cap, the total-touch cap, the lifetime WhatsApp-per-lead cap and the WhatsApp spacing gap. Everything else still applies: opt-out and
 * suppression, DND, consent, the contact window, WhatsApp account health (errors, no-reply guard, account daily ramp) and the agent's own
 * daily budget and schedule (enforced by the step runner).
 */
/**
 * Plan-driven pacing (owner direction 2026-11-26). For sends made by a saved agent's step runner in a NON-default workspace the
 * owner's plan decides how often one person is contacted (the runner already waits each step's delay), so the global per-person
 * rules (spacing between messages on a channel, touches per day, total touches, lifetime WhatsApp per person) do not apply. What
 * replaces them: a short same-person floor (a sanity check), a per-person cap derived from the plan (messages per cycle = the plan's
 * outbound steps, plus an allowance for replies) and an optional per-agent `pacing.maxPerPersonPerDay`. Everything that protects the
 * number or honours a person's choice (opt-out, suppression, DND, consent, contact window, email inbox cap, WhatsApp ramp, gap
 * between any two sends, error pause, no-reply guard) is unchanged.
 */
export interface PlanPacing {
  agentId: string;
  /** Outbound steps (messages and calls) in the plan: the most one person should ever get from this agent in one pass through it. */
  outboundSteps: number;
  /** Extra messages allowed on top of the plan (replies, a retried step). Default PLAN_REPLY_ALLOWANCE. */
  replyAllowance?: number;
  /** Optional owner setting: at most this many messages and calls to one person in a rolling 24 hours. */
  maxPerPersonPerDay?: number;
}
export const PLAN_SAME_PERSON_FLOOR_SECONDS = 30;
export const PLAN_REPLY_ALLOWANCE = 2;

export const isTestContact = (lead: Pick<Lead, 'attrs'> | null | undefined): boolean => lead?.attrs?.test_contact === true;

export function whatsappDailyCap(cfg: PolicyConfig, now: Date): number {
  const ramp = [...cfg.whatsappRamp].sort((a, b) => a.fromDay - b.fromDay);
  const age = cfg.whatsappWarmupStart
    ? Math.max(0, Math.floor((now.getTime() - new Date(cfg.whatsappWarmupStart).getTime()) / 86400000))
    : 0;
  let cap = ramp[0]?.cap ?? 0;
  for (const r of ramp) if (age >= r.fromDay) cap = r.cap;
  return cap;
}

export async function checkWhatsappHealth(db: Db, lead: Lead, now: Date, cfg: PolicyConfig, o: { skipPerLead?: boolean } = {}): Promise<PolicyResult> {
  db = ws(db); // a plain Db means the 'default' workspace
  const iso = (ms: number) => new Date(now.getTime() - ms).toISOString();
  const n = async (sql: string, p: unknown[]) => Number((await db.query(sql, p))[0].n);

  const errors = await n(
    `SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='error' AND channel='whatsapp' AND ts >= $1::timestamptz`,
    [iso(3600 * 1000)],
  );
  if (errors >= cfg.whatsappErrorPauseThreshold) {
    return { ok: false, reason: 'whatsapp paused: repeated send errors (possible restriction)', retryAt: new Date(now.getTime() + 3 * 3600 * 1000).toISOString() };
  }

  const guard = cfg.whatsappNoReplyGuard;
  const since = iso(guard.days * 86400000);
  const sentRecent = await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_sent' AND channel='whatsapp' AND ts >= $1::timestamptz`, [since]);
  const repliesRecent = await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_received' AND channel='whatsapp' AND ts >= $1::timestamptz`, [since]);
  if (sentRecent >= guard.minSent && repliesRecent === 0) {
    return { ok: false, reason: 'whatsapp paused: many sends and no replies, needs a human to review the list and copy' };
  }

  const test = isTestContact(lead);
  const perLead = await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_sent' AND channel='whatsapp'`, [lead.id]);
  if (!test && !o.skipPerLead && perLead >= cfg.whatsappMaxPerLead) return { ok: false, reason: 'max whatsapp messages for this lead reached' };

  const last24 = await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_sent' AND channel='whatsapp' AND ts >= $1::timestamptz`, [iso(86400000)]);
  if (last24 >= whatsappDailyCap(cfg, now)) {
    return { ok: false, reason: 'whatsapp daily cap for account age', retryAt: new Date(now.getTime() + 2 * 3600 * 1000).toISOString() };
  }

  const lastSend = await db.query<{ ts: string }>(`SELECT ts FROM events WHERE workspace_id=$WS AND kind='message_sent' AND channel='whatsapp' ORDER BY ts DESC LIMIT 1`);
  if (lastSend[0] && !test) {
    const next = new Date(lastSend[0].ts).getTime() + cfg.whatsappMinGapSeconds * 1000;
    if (next > now.getTime()) return { ok: false, reason: 'whatsapp spacing between sends', retryAt: new Date(next + 1000).toISOString() };
  }
  return { ok: true };
}

/**
 * Sending mode (owner principle 2026-11-26: inform, never obstruct). `free` (the default for every workspace except the legacy `default`
 * one) turns the soft rules into warnings: the send goes ahead and the owner is told. `guarded` is the earlier behaviour, rule for rule.
 * What never changes in either mode: a person's own opt-out, technical impossibility (no channel, no phone or email on record, provider
 * refusals, the error-pause circuit breaker) and the limits the owner set themselves (agent budget, window, schedule).
 */
export type SendingMode = 'free' | 'guarded';
export type WarningCode =
  | 'dnd_registry' | 'cold_whatsapp' | 'cold_call' | 'outside_hours' | 'daily_touch' | 'total_touch' | 'spacing'
  | 'email_inbox_cap' | 'wa_ramp' | 'wa_no_reply' | 'wa_per_lead' | 'opted_out';
export interface PolicyWarning { code: WarningCode; message: string; advice: string }
export const WARNING_CODES: readonly WarningCode[] = ['dnd_registry', 'cold_whatsapp', 'cold_call', 'outside_hours', 'daily_touch', 'total_touch', 'spacing', 'email_inbox_cap', 'wa_ramp', 'wa_no_reply', 'wa_per_lead', 'opted_out'];

export type PolicyResult = { ok: true; conversational?: boolean; warnings?: PolicyWarning[] } | { ok: false; reason: string; retryAt?: string };

/** The settings row that records when the owner pressed Resume after the WhatsApp error pause (free mode). */
export const WA_RESUME_KEY = 'SENDING_WA_RESUME';
export async function waResumedAt(db: Db): Promise<number> {
  const r = await ws(db).query<{ value: string }>(`SELECT value FROM settings WHERE workspace_id=$WS AND key=$1`, [WA_RESUME_KEY]);
  const t = r[0] ? Date.parse(r[0].value) : NaN;
  return Number.isFinite(t) ? t : 0;
}

const hourWord = (h: number) => { const x = h % 24; return `${x % 12 === 0 ? 12 : x % 12}${x < 12 ? 'am' : 'pm'}`; };

export function localHour(d: Date, tz: string): number {
  const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hour12: false }).format(d));
  return h % 24;
}

export function inWindow(d: Date, cfg: PolicyConfig): boolean {
  const h = localHour(d, cfg.tz);
  return h >= cfg.windowStartHour && h < cfg.windowEndHour;
}

export function nextWindowStart(from: Date, cfg: PolicyConfig): Date {
  let t = new Date(from.getTime());
  for (let i = 0; i < 96; i++) {
    if (inWindow(t, cfg)) return t;
    t = new Date(t.getTime() + 15 * 60 * 1000);
  }
  return t;
}

export function isInboundSpeedLead(lead: Pick<Lead, 'consent' | 'attrs'>): boolean {
  return lead.consent === 'inbound' && lead.attrs?.inbound === true;
}

function identifiers(lead: Lead): string[] {
  const ids: string[] = [];
  if (lead.email) ids.push(lead.email.toLowerCase());
  if (lead.phone) ids.push(lead.phone);
  return ids;
}

export async function isSuppressed(db: Db, lead: Pick<Lead, 'email' | 'phone'>): Promise<boolean> {
  const ids = identifiers(lead as Lead);
  if (!ids.length) return false;
  const rows = await ws(db).query('SELECT 1 FROM suppression WHERE workspace_id=$WS AND identifier = ANY($1::text[]) LIMIT 1', [ids]);
  return rows.length > 0;
}

// Channels that are structurally usable for this lead (ignores timing).
const hasSocialIdentity = (lead: Pick<Lead, 'attrs'>, channel: SocialChannel): boolean => Array.isArray(lead.attrs?.socialIds) && lead.attrs.socialIds.some((x: unknown) => String(x).startsWith(`${channel}:`));
/** Instagram and Facebook only let a business answer: this person must have written or commented there first. */
async function socialRefusal(db: ReturnType<typeof ws>, lead: Lead, channel: SocialChannel): Promise<PolicyResult | null> {
  const wrote = hasSocialIdentity(lead, channel) && (await db.query(`SELECT 1 FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received' AND channel=$2 LIMIT 1`, [lead.id, channel])).length > 0;
  return wrote ? null : { ok: false, reason: `channel ${channel} not usable for this lead (they have not written or commented)` };
}

export async function usableChannels(db: Db, lead: Lead, cfg: PolicyConfig, mode: SendingMode = 'guarded'): Promise<Channel[]> {
  db = ws(db);
  if (lead.status === 'DNC' || lead.status === 'BOOKED' || lead.status === 'COMPLETED') return [];
  if (await isSuppressed(db, lead)) return [];
  const out: Channel[] = [];
  if (lead.email) out.push('email');
  for (const c of SOCIAL_CHANNELS) if (hasSocialIdentity(lead, c)) out.push(c);
  if (mode === 'free') { if (lead.phone) out.push('whatsapp', 'voice'); return out; } // only technical impossibility and opt-outs remove a channel
  let onDnd = false;
  if (lead.phone) {
    onDnd = (await db.query('SELECT 1 FROM dnd_numbers WHERE workspace_id=$WS AND phone = $1', [lead.phone])).length > 0;
  }
  if (lead.phone && !onDnd) {
    const cold = lead.consent === 'cold' || lead.consent === 'owner_provided'; // owner_provided (recorded in free mode) counts as cold if the owner later switches the safeguards on
    if (cfg.allowColdWhatsapp || !cold) out.push('whatsapp');
    if (cfg.allowColdCalls || !cold) out.push('voice');
  } else if (lead.phone && onDnd && cfg.allowInboundDndCalls && isInboundSpeedLead(lead)) {
    out.push('voice'); // explicit opt-in config only; see PolicyConfig.allowInboundDndCalls
  }
  return out;
}

const tsMs = (v: unknown) => new Date(v as any).getTime();

/**
 * Conversational fast-lane. A message send is "conversational" when, within the last 24 hours, the lead sent us a message on the
 * SAME channel (or answered a call, for a follow-up message) and our last outbound message on that channel is OLDER than that
 * inbound, i.e. we have not answered it yet. Calls are never conversational. `capped` is true when the per-lead reply cap for
 * the rolling 24h is used up: the lane is then closed and normal rules apply.
 */
export async function conversationalLane(
  db: Db, lead: Pick<Lead, 'id'>, channel: Channel, now: Date, cfg: PolicyConfig,
): Promise<{ eligible: boolean; capped: boolean }> {
  if (channel === 'voice') return { eligible: false, capped: false };
  db = ws(db);
  const dayAgo = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
  const inb = await db.query<{ ts: string; id: string }>(
    `SELECT ts, id FROM events WHERE workspace_id=$WS AND lead_id=$1 AND ts >= $2::timestamptz AND
       ((kind='message_received' AND channel=$3) OR (kind='call_ended' AND payload->>'answered'='true'))
     ORDER BY ts DESC, id DESC LIMIT 1`,
    [lead.id, dayAgo, channel],
  );
  if (!inb[0]) return { eligible: false, capped: false };
  const out = await db.query<{ ts: string; id: string }>(
    `SELECT ts, id FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_sent' AND channel=$2 ORDER BY ts DESC, id DESC LIMIT 1`,
    [lead.id, channel],
  );
  const unanswered = !out[0] || tsMs(out[0].ts) < tsMs(inb[0].ts) || (tsMs(out[0].ts) === tsMs(inb[0].ts) && Number(out[0].id) < Number(inb[0].id));
  if (!unanswered) return { eligible: false, capped: false };
  const used = Number((await db.query(
    `SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_sent' AND ts >= $2::timestamptz AND payload->>'conversational'='true'`,
    [lead.id, dayAgo],
  ))[0].n);
  return { eligible: true, capped: used >= cfg.maxConversationalRepliesPer24h };
}

// The one gate every outbound action passes through. Agents cannot bypass it.
export async function checkAction(
  db: Db,
  lead: Lead,
  action: Action,
  now: Date,
  cfg: PolicyConfig,
  opts: { plan?: PlanPacing; mode?: SendingMode; honorOptOuts?: boolean } = {},
): Promise<PolicyResult> {
  if (action.type !== 'send_message' && action.type !== 'place_call') return { ok: true };
  db = ws(db);
  if (opts.mode === 'free') return checkActionFree(db, lead, action, now, cfg, opts.plan, opts.honorOptOuts !== false);
  const channel: Channel = action.type === 'place_call' ? 'voice' : action.channel;

  if (lead.status === 'DNC') return { ok: false, reason: 'lead is DNC' };
  if (lead.status === 'BOOKED' || lead.status === 'COMPLETED') return { ok: false, reason: `lead is ${lead.status}` };
  if (await isSuppressed(db, lead)) return { ok: false, reason: 'identifier on suppression list' };

  if (isSocial(channel)) { const no = await socialRefusal(ws(db), lead, channel); if (no) return no; }
  const usable = await usableChannels(db, lead, cfg);
  if (!usable.includes(channel)) {
    return { ok: false, reason: `channel ${channel} not usable for this lead (missing contact, DND, or no consent for cold ${channel})` };
  }

  if (!inWindow(now, cfg)) {
    return { ok: false, reason: 'outside contact window', retryAt: nextWindowStart(now, cfg).toISOString() };
  }

  const dayAgo = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
  const touches = await db.query<{ ts: string; channel: string }>(
    `SELECT ts, channel FROM events WHERE workspace_id=$WS AND lead_id = $1 AND kind IN ('message_sent','call_placed') ORDER BY ts DESC`,
    [lead.id],
  );
  const inb = isInboundSpeedLead(lead);
  const test = isTestContact(lead); // the owner's own or a test number: no spacing and no caps (see isTestContact)
  const plan = opts.plan; // set only for an agent's own step in a non-default workspace: the plan paces the person (see PlanPacing)
  const lane = !plan && action.type === 'send_message' ? await conversationalLane(db, lead, channel, now, cfg) : { eligible: false, capped: false };
  const useLane = lane.eligible && !lane.capped;
  const capNote = lane.eligible && lane.capped ? `conversation reply cap reached (${cfg.maxConversationalRepliesPer24h} per 24h); ` : '';
  const dayCap = inb ? Math.max(cfg.maxTouchesPerDay, cfg.inboundMaxTouchesPerDay) : cfg.maxTouchesPerDay;
  if (!plan && !test && touches.length >= cfg.maxTotalTouches) return { ok: false, reason: 'max total touches reached' };
  const last24 = touches.filter((t) => new Date(t.ts).toISOString() >= dayAgo);
  if (!plan && !test && !useLane && last24.length >= dayCap) {
    const oldest = new Date(last24[last24.length - 1]!.ts).getTime();
    return { ok: false, reason: `${capNote}daily touch cap`, retryAt: new Date(oldest + 24 * 3600 * 1000).toISOString() };
  }
  if (plan) {
    const lastTouch = touches[0] ? new Date(touches[0].ts).getTime() : 0;
    if (lastTouch && lastTouch + PLAN_SAME_PERSON_FLOOR_SECONDS * 1000 > now.getTime()) {
      return { ok: false, reason: 'plan pacing: this person was contacted a moment ago', retryAt: new Date(lastTouch + PLAN_SAME_PERSON_FLOOR_SECONDS * 1000 + 1000).toISOString() };
    }
    if (!test) {
      const mine = Number((await db.query(
        `SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind IN ('message_sent','call_placed') AND payload->>'tag'=$2`,
        [lead.id, `agent:${plan.agentId}`]))[0].n);
      const allowed = Math.max(1, plan.outboundSteps) + (plan.replyAllowance ?? PLAN_REPLY_ALLOWANCE);
      if (mine >= allowed) return { ok: false, reason: `plan pacing: the plan's limit for one person was reached (${allowed})` };
      const perDay = plan.maxPerPersonPerDay;
      if (perDay && perDay > 0 && last24.length >= perDay) {
        const oldest = new Date(last24[perDay - 1]!.ts).getTime();
        return { ok: false, reason: `plan pacing: this agent's limit of ${perDay} a day to one person`, retryAt: new Date(oldest + 24 * 3600 * 1000 + 1000).toISOString() };
      }
    }
  }
  if (channel === 'email' && cfg.emailDailyCapPerInbox > 0) {
    const sent = await db.query<{ ts: string }>(
      `SELECT ts FROM events WHERE workspace_id=$WS AND kind='message_sent' AND channel='email' AND ts >= $1::timestamptz ORDER BY ts ASC`,
      [dayAgo],
    );
    if (sent.length >= cfg.emailDailyCapPerInbox) {
      // The slot frees up when enough of the oldest sends have aged out of the rolling 24h window.
      const idx = sent.length - cfg.emailDailyCapPerInbox;
      return { ok: false, reason: 'email inbox daily cap', retryAt: new Date(new Date(sent[idx]!.ts).getTime() + 24 * 3600 * 1000 + 1000).toISOString() };
    }
  }
  if (channel === 'whatsapp') {
    const h = await checkWhatsappHealth(db, lead, now, cfg, { skipPerLead: !!plan });
    if (!h.ok) return h;
  }
  const sameCh = touches.find((t) => t.channel === channel);
  if (sameCh && !plan && !useLane && !test) {
    const gapMs = inb
      ? Math.min(cfg.minHoursBetweenSameChannel * 3600 * 1000, cfg.inboundMinMinutesBetweenSameChannel * 60 * 1000)
      : cfg.minHoursBetweenSameChannel * 3600 * 1000;
    const nextOk = new Date(sameCh.ts).getTime() + gapMs;
    if (nextOk > now.getTime()) {
      return { ok: false, reason: `${capNote}too soon after last touch on this channel`, retryAt: new Date(nextOk).toISOString() };
    }
  }
  return useLane ? { ok: true, conversational: true } : { ok: true };
}

/**
 * Free mode (owner principle: inform, never obstruct). The same questions as `checkAction`, but a soft rule only produces a warning with
 * the real numbers and the send goes ahead. Still a block: the person's own opt-out (DNC, suppression), a person already booked or closed out,
 * technical impossibility (no phone or email on record, the WhatsApp error-pause circuit breaker until the owner presses Resume), and the
 * limits the owner set themselves for a plan (the plan's own per-person limit and `maxPerPersonPerDay`, the same-person floor).
 */
async function checkActionFree(db: Db, lead: Lead, action: Action & { type: 'send_message' | 'place_call' }, now: Date, cfg: PolicyConfig, plan?: PlanPacing, honorOptOuts = true): Promise<PolicyResult> {
  const channel: Channel = action.type === 'place_call' ? 'voice' : action.channel;
  const warnings: PolicyWarning[] = [];
  const warn = (code: WarningCode, message: string, advice: string) => { warnings.push({ code, message, advice }); };
  const n = async (sql: string, p: unknown[]) => Number((await db.query(sql, p))[0].n);

  // A person's own opt-out is honoured by default (the workspace setting `honorOptOuts`). When the owner has turned that off it is still
  // recorded and shown as a warning with a count, but it does not block.
  const optedOut = lead.status === 'DNC' || (await isSuppressed(db, lead));
  if (optedOut && honorOptOuts) return { ok: false, reason: lead.status === 'DNC' ? 'lead is DNC' : 'identifier on suppression list' };
  if (optedOut) {
    const asked = Number((await db.query(`SELECT count(*)::int AS n FROM leads WHERE workspace_id=$WS AND status='DNC'`))[0].n);
    warn('opted_out', `This person asked to stop (${Math.max(1, asked)} ${asked === 1 ? 'person has' : 'people have'} asked to stop in this business).`, 'You turned off honouring opt-outs. Messaging people who asked to stop can get your number or domain restricted by WhatsApp and email providers, and you are responsible for it.');
  }
  if (lead.status === 'BOOKED' || lead.status === 'COMPLETED') return { ok: false, reason: `lead is ${lead.status}` };
  // hard line: technical impossibility: technical impossibility
  if (isSocial(channel)) {
    const no = await socialRefusal(ws(db), lead, channel);
    if (no) return no;
  } else if (channel === 'email' ? !lead.email : !lead.phone) {
    return { ok: false, reason: `channel ${channel} not usable for this lead (no ${channel === 'email' ? 'email address' : 'phone number'} on record)` };
  }

  if (channel !== 'email' && !isSocial(channel) && lead.phone && (await db.query('SELECT 1 FROM dnd_numbers WHERE workspace_id=$WS AND phone = $1', [lead.phone])).length) {
    warn('dnd_registry', 'This number is on the do-not-disturb registry.', 'Contacting registered numbers can break the telecom rules that apply to you. It is your decision.');
  }
  if (lead.consent === 'cold') {
    if (channel === 'whatsapp' && !cfg.allowColdWhatsapp) warn('cold_whatsapp', 'This person has not been in touch with you before and this is WhatsApp.', 'Cold WhatsApp messages are often reported as spam, and that is how numbers get restricted. Keep the first message short and easy to opt out of.');
    if (channel === 'voice' && !cfg.allowColdCalls) warn('cold_call', 'This is a call to someone who has not been in touch with you before.', 'Cold calls can break the rules that apply to you. It is your decision.');
  }
  if (!inWindow(now, cfg)) warn('outside_hours', `This is outside ${hourWord(cfg.windowStartHour)}-${hourWord(cfg.windowEndHour)}.`, 'People are less likely to welcome a message at this hour, and some rules limit calls and messages to day time.');

  const dayAgo = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
  const touches = await db.query<{ ts: string; channel: string }>(
    `SELECT ts, channel FROM events WHERE workspace_id=$WS AND lead_id = $1 AND kind IN ('message_sent','call_placed') ORDER BY ts DESC`, [lead.id]);
  const inb = isInboundSpeedLead(lead);
  const test = isTestContact(lead);
  const lane = !plan && action.type === 'send_message' ? await conversationalLane(db, lead, channel, now, cfg) : { eligible: false, capped: false };
  const useLane = lane.eligible && !lane.capped;
  const dayCap = inb ? Math.max(cfg.maxTouchesPerDay, cfg.inboundMaxTouchesPerDay) : cfg.maxTouchesPerDay;
  const last24 = touches.filter((t) => new Date(t.ts).toISOString() >= dayAgo);
  const word = channel === 'voice' ? 'calls' : channel === 'whatsapp' ? 'WhatsApp messages' : isSocial(channel) ? `${SOCIAL_NAME[channel]} messages` : 'emails';
  if (plan) {
    // limits the owner set themselves through the plan: kept
    const lastTouch = touches[0] ? new Date(touches[0].ts).getTime() : 0;
    if (lastTouch && lastTouch + PLAN_SAME_PERSON_FLOOR_SECONDS * 1000 > now.getTime()) {
      return { ok: false, reason: 'plan pacing: this person was contacted a moment ago', retryAt: new Date(lastTouch + PLAN_SAME_PERSON_FLOOR_SECONDS * 1000 + 1000).toISOString() };
    }
    if (!test) {
      const mine = await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind IN ('message_sent','call_placed') AND payload->>'tag'=$2`, [lead.id, `agent:${plan.agentId}`]);
      const allowed = Math.max(1, plan.outboundSteps) + (plan.replyAllowance ?? PLAN_REPLY_ALLOWANCE);
      if (mine >= allowed) return { ok: false, reason: `plan pacing: the plan's limit for one person was reached (${allowed})` };
      const perDay = plan.maxPerPersonPerDay;
      if (perDay && perDay > 0 && last24.length >= perDay) {
        const oldest = new Date(last24[perDay - 1]!.ts).getTime();
        return { ok: false, reason: `plan pacing: this agent's limit of ${perDay} a day to one person`, retryAt: new Date(oldest + 24 * 3600 * 1000 + 1000).toISOString() };
      }
    }
  } else if (!test && !useLane) {
    if (touches.length >= cfg.maxTotalTouches) warn('total_touch', `This person has already had ${touches.length} contacts from you (the usual limit is ${cfg.maxTotalTouches}).`, 'Past that point most people stop answering and some start reporting.');
    if (last24.length >= dayCap) warn('daily_touch', `This person already got ${last24.length} ${last24.length === 1 ? 'message or call' : 'messages or calls'} in the last day (the usual limit is ${dayCap}).`, 'Several messages in one day often feel like pressure.');
    const sameCh = touches.find((t) => t.channel === channel);
    if (sameCh) {
      const gapMs = inb ? Math.min(cfg.minHoursBetweenSameChannel * 3600 * 1000, cfg.inboundMinMinutesBetweenSameChannel * 60 * 1000) : cfg.minHoursBetweenSameChannel * 3600 * 1000;
      const ago = now.getTime() - new Date(sameCh.ts).getTime();
      if (ago < gapMs) warn('spacing', `Your last ${word.replace(/s$/, '')} to this person was ${ago < 3600_000 ? `${Math.max(1, Math.round(ago / 60_000))} minutes` : `${Math.round(ago / 3600_000)} hours`} ago (the usual gap is ${gapMs >= 3600_000 ? `${Math.round(gapMs / 3600_000)} hours` : `${Math.round(gapMs / 60_000)} minutes`}).`, 'Spacing messages out is kinder to the person and to your sender reputation.');
    }
  }
  if (channel === 'email' && cfg.emailDailyCapPerInbox > 0) {
    const sent = await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_sent' AND channel='email' AND ts >= $1::timestamptz`, [dayAgo]);
    if (sent >= cfg.emailDailyCapPerInbox) warn('email_inbox_cap', `Your email inbox has sent ${sent} emails in the last day (the provider's limit is ${cfg.emailDailyCapPerInbox}).`, 'The provider may start refusing or delaying emails past its limit.');
  }
  if (channel === 'whatsapp') {
    const iso = (ms: number) => new Date(now.getTime() - ms).toISOString();
    // hard line 2: the error-pause circuit breaker, until the owner presses Resume
    const since = new Date(Math.max(now.getTime() - 3600 * 1000, await waResumedAt(db))).toISOString();
    const errors = await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='error' AND channel='whatsapp' AND ts >= $1::timestamptz`, [since]);
    if (errors >= cfg.whatsappErrorPauseThreshold) {
      return { ok: false, reason: 'whatsapp paused: repeated send errors (possible restriction)', retryAt: new Date(now.getTime() + 3 * 3600 * 1000).toISOString() };
    }
    const g = cfg.whatsappNoReplyGuard;
    const sentRecent = await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_sent' AND channel='whatsapp' AND ts >= $1::timestamptz`, [iso(g.days * 86400000)]);
    const repliesRecent = await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_received' AND channel='whatsapp' AND ts >= $1::timestamptz`, [iso(g.days * 86400000)]);
    if (sentRecent >= g.minSent && repliesRecent === 0) warn('wa_no_reply', `${sentRecent} WhatsApp messages went out in the last ${g.days} days and nobody replied.`, 'That pattern makes WhatsApp suspect spam. Check the list and the wording.');
    if (!plan && !test) {
      const perLead = await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_sent' AND channel='whatsapp'`, [lead.id]);
      if (perLead >= cfg.whatsappMaxPerLead) warn('wa_per_lead', `This person has already had ${perLead} WhatsApp messages from you (the usual limit is ${cfg.whatsappMaxPerLead}).`, 'Repeated WhatsApp messages to one person without an answer get reported.');
    }
    const cap = whatsappDailyCap(cfg, now);
    const last24wa = await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_sent' AND channel='whatsapp' AND ts >= $1::timestamptz`, [iso(86400000)]);
    if (last24wa >= cap) warn('wa_ramp', `A number this new is likely to be restricted by WhatsApp when it sends this many messages in a day; it has sent ${last24wa} so far and a safe level is about ${cap}.`, 'The safe level grows as the number gets older. You can keep going; a restriction can stop the number for days.');
  }
  return { ok: true, ...(!plan && action.type === 'send_message' && useLane ? { conversational: true } : {}), ...(warnings.length ? { warnings } : {}) };
}
