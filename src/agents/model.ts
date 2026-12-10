import { localYmd, startOfLocalDay } from '../ops/ui-api.js';
import type { Channel } from '../types.js';

// Agents as saved configuration (unit 3.2). Pure helpers shared by the store, the step runner and the routes: no I/O here.

export type WebChannel = 'whatsapp' | 'email' | 'call' | 'instagram' | 'facebook'; // instagram, facebook: answering only, never a step in a plan
export type AgentTemplateId = 'lead_outreach' | 'follow_up' | 'reminders' | 'custom' | 'responder';
export type AgentStatus = 'draft' | 'running' | 'paused';
export type Autonomy = 'asks_first' | 'acts_alone';
export type StepKindDb = 'message' | 'email' | 'call' | 'wait' | 'condition';
export type ScheduleDays = 'every_day' | 'weekdays' | 'mon_sat' | 'monday';
export interface ScheduleWindow { days: ScheduleDays; from: string; to: string }
export interface Schedule extends ScheduleWindow { tz: string }
export interface StopRules { booked: boolean; optedOut: boolean; replied: boolean; /** A targeted agent (made for named people) only works on these leads and does not take new ones. */ onlyLeads?: string[]; /** Does the work of this mission: it only ever works on the mission's people. */ mission?: string; /** Archived by the owner (merged or retired): paused and hidden from the lists, kept for history. */ archived?: boolean;
  /** Optional pacing setting: at most this many messages and calls to one person in 24 hours (unset = the plan alone decides). */ pacing?: { maxPerPersonPerDay?: number };
  /** Voice calls (unit 7.1): the profile this agent's call steps use (default: the workspace's default profile), how long to wait for a call outcome before moving on, and the dial pace. */
  voice?: { profile?: string; maxWaitHours?: number; callsPerMinute?: number } }

export const TEMPLATE_IDS: readonly AgentTemplateId[] = ['lead_outreach', 'follow_up', 'reminders', 'custom', 'responder'];
/** Templates that are plans of outbound steps (a responder has none: it answers). */
export const PLAN_TEMPLATE_IDS = ['lead_outreach', 'follow_up', 'reminders', 'custom'] as const;
export const WEB_CHANNELS: readonly WebChannel[] = ['whatsapp', 'email', 'call', 'instagram', 'facebook'];
/** The channels a plan's steps may use. */
export const PLAN_CHANNELS = ['whatsapp', 'email', 'call'] as const;
export const DAYS: readonly ScheduleDays[] = ['every_day', 'weekdays', 'mon_sat', 'monday'];
export const DEFAULT_TZ = 'Asia/Kolkata';
export const DEFAULT_SCHEDULE: Schedule = { days: 'every_day', from: '10:00', to: '18:00', tz: DEFAULT_TZ };
export const DEFAULT_STOP_RULES: StopRules = { booked: true, optedOut: true, replied: false };
export const DEFAULT_BUDGET_INR = 500;
/** Bump when a default of a plan changes (for example the autonomy default). A saved assistant draft from an older version expires: it must be proposed again with today's defaults. */
export const AGENT_DEFAULTS_VERSION = 2;
export const MAX_STEPS = 20;
export const MAX_STEP_TEXT = 600;
export const MAX_DELAY_MINUTES = 90 * 24 * 60;

/**
 * What one outbound touch costs, in rupees. A planning estimate for the daily budget gate (the real provider bill is not known at send
 * time): the runner counts each message or call it sent today against `budget_inr_per_day`.
 */
export const COST_INR: Record<Channel, number> = { whatsapp: 1, email: 0.2, voice: 8, instagram: 0, facebook: 0 };

export const CHANNEL_OF_WEB: Record<WebChannel, Channel> = { whatsapp: 'whatsapp', email: 'email', call: 'voice', instagram: 'instagram', facebook: 'facebook' };
export const WEB_OF_CHANNEL: Record<Channel, WebChannel> = { whatsapp: 'whatsapp', email: 'email', voice: 'call', instagram: 'instagram', facebook: 'facebook' };
export const TOOL_OF_WEB: Record<WebChannel, string> = { whatsapp: 'Send WhatsApp', email: 'Send email', call: 'Place voice call', instagram: 'Answer on Instagram', facebook: 'Answer on Facebook' };

export interface StepInput { id?: string; text: string; kind?: string; timing?: string; delayMinutes?: number; channel?: string; subject?: string; body?: string }
export interface StepRow { stepId: string; position: number; kind: StepKindDb; channel: Channel | null; body: string; subject: string | null; timing: string; delayMinutes: number }

export interface TemplateDef { id: AgentTemplateId; name: string; description: string; defaultSteps: string[]; flowLabels: { trigger: string; end: string }; channels: WebChannel[]; window?: ScheduleWindow; stopRules: StopRules; autoEnroll: boolean }

export const TEMPLATES: TemplateDef[] = [
  {
    id: 'lead_outreach', name: 'Lead Outreach', description: 'Contacts new leads by WhatsApp, voice call and email until they book a meeting or opt out.',
    defaultSteps: ['When a new lead arrives, send a WhatsApp intro', 'If no reply in 2 days, place a voice call', 'If still no reply in 2 days, send an email'],
    flowLabels: { trigger: 'New lead arrives', end: 'Done' }, channels: ['whatsapp', 'call', 'email'], stopRules: { booked: true, optedOut: true, replied: false }, autoEnroll: true,
  },
  {
    id: 'follow_up', name: 'Follow-up', description: 'Nudges people who asked for a quote or showed interest but went quiet.',
    defaultSteps: ['Wait 2 days after the quote', 'If no reply, send a WhatsApp reminder', 'If no reply in 3 more days, send an email'],
    flowLabels: { trigger: 'Quote sent', end: 'Won or closed' }, channels: ['whatsapp', 'email'], window: { days: 'every_day', from: '11:00', to: '17:00' }, stopRules: { booked: true, optedOut: true, replied: true }, autoEnroll: false,
  },
  {
    id: 'reminders', name: 'Reminders', description: 'Sends service and payment reminders to existing customers.',
    defaultSteps: ['Send a WhatsApp reminder that the service is due', 'If no reply in 3 days, send a polite reminder by email'],
    flowLabels: { trigger: 'Service due soon', end: 'Done' }, channels: ['whatsapp', 'email'], window: { days: 'every_day', from: '09:00', to: '12:00' }, stopRules: { booked: false, optedOut: true, replied: false }, autoEnroll: false,
  },
  {
    id: 'custom', name: 'Custom', description: 'Start from a blank plan and describe each step yourself.',
    defaultSteps: ['Send a WhatsApp intro'],
    flowLabels: { trigger: 'Start', end: 'Done' }, channels: ['whatsapp'], stopRules: { booked: true, optedOut: true, replied: false }, autoEnroll: true,
  },
  {
    id: 'responder', name: 'Responder', description: 'Answers people who write in, and asks you when it does not know.',
    defaultSteps: [], flowLabels: { trigger: 'Someone writes', end: 'Answered' }, channels: ['whatsapp', 'email'], stopRules: { booked: false, optedOut: true, replied: false }, autoEnroll: false,
  },
];
export const templateOf = (id: string): TemplateDef => TEMPLATES.find((t) => t.id === id) ?? TEMPLATES[3]!;
/** A responder answers whenever someone writes. */
export const ALL_DAY: Schedule = { days: 'every_day', from: '00:00', to: '23:59', tz: 'Asia/Kolkata' };
export const toolsForChannels = (channels: WebChannel[]): string[] => [...channels.map((c) => TOOL_OF_WEB[c]), 'Read contacts'];

// ---------------------------------------------------------------------------------------------------------------- schedule

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;
export const minutesOf = (hhmm: string): number => { const m = HHMM.exec(hhmm)!; return Number(m[1]) * 60 + Number(m[2]); };
export const validTz = (tz: unknown): tz is string => {
  if (typeof tz !== 'string' || !tz || tz.length > 60) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
};

export function normalizeSchedule(v: unknown, base: Schedule = DEFAULT_SCHEDULE): { ok: true; value: Schedule } | { ok: false; error: string } {
  if (v === undefined || v === null) return { ok: true, value: base };
  if (typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'invalid_window' };
  const o = v as Record<string, unknown>;
  const days = o.days === undefined ? base.days : o.days;
  const from = o.from === undefined ? base.from : o.from;
  const to = o.to === undefined ? base.to : o.to;
  const tz = o.tz === undefined ? base.tz : o.tz;
  if (typeof days !== 'string' || !(DAYS as readonly string[]).includes(days)) return { ok: false, error: 'invalid_window_days' };
  if (typeof from !== 'string' || !HHMM.test(from) || typeof to !== 'string' || !HHMM.test(to)) return { ok: false, error: 'invalid_window_time' };
  if (!validTz(tz)) return { ok: false, error: 'invalid_timezone' };
  const pad = (t: string) => t.padStart(5, '0');
  return { ok: true, value: { days: days as ScheduleDays, from: pad(from), to: pad(to), tz } };
}

/** The window as the runner uses it, in minutes since local midnight. A zero-length window (from == to) means a one-hour slot from `from`. */
function windowMinutes(w: Schedule): [number, number] {
  const a = minutesOf(w.from); const b = minutesOf(w.to);
  return [a, b > a ? b : a + 60];
}
const weekdayOf = (y: number, m: number, d: number) => (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7; // 0 = Monday
const dayAllowed = (days: ScheduleDays, wd: number) => days === 'every_day' || (days === 'weekdays' && wd <= 4) || (days === 'mon_sat' && wd <= 5) || (days === 'monday' && wd === 0);

export function localMinutes(d: Date, tz: string): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(d).map((x) => [x.type, x.value]));
  return Number(p.hour) * 60 + Number(p.minute);
}

export function windowOpen(w: Schedule, now: Date): boolean {
  const [y, m, d] = localYmd(now, w.tz);
  if (!dayAllowed(w.days, weekdayOf(y, m, d))) return false;
  const [from, to] = windowMinutes(w);
  const t = localMinutes(now, w.tz);
  return t >= from && t < to;
}

/** `now` when the window is open, otherwise the start of the next allowed slot (looks up to 8 days ahead). */
export function nextWindowOpen(w: Schedule, now: Date): Date {
  if (windowOpen(w, now)) return now;
  const [from] = windowMinutes(w);
  for (let k = 0; k <= 8; k++) {
    const [y, m, d] = localYmd(new Date(now.getTime() + k * 86_400_000), w.tz);
    if (!dayAllowed(w.days, weekdayOf(y, m, d))) continue;
    const at = new Date(startOfLocalDay(y, m, d, w.tz).getTime() + from * 60_000);
    if (at.getTime() > now.getTime()) return at;
  }
  return new Date(now.getTime() + 86_400_000);
}

export const startOfToday = (now: Date, tz: string): Date => startOfLocalDay(...localYmd(now, tz), tz);
/** Local midnight at the start of the next day. */
export function startOfTomorrow(now: Date, tz: string): Date {
  const [y, m, d] = localYmd(now, tz);
  return startOfLocalDay(y, m, d + 1, tz);
}

const DAY_LABEL: Record<ScheduleDays, string> = { every_day: 'Every day', weekdays: 'Weekdays', mon_sat: 'Monday to Saturday', monday: 'Every Monday' };
function clock(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  const hr = h % 12 === 0 ? 12 : h % 12;
  return `${hr}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'am' : 'pm'}`;
}
export function scheduleLabel(w: Schedule): string {
  const tz = w.tz === DEFAULT_TZ ? 'IST' : w.tz;
  return w.from === w.to ? `${DAY_LABEL[w.days]}, ${clock(w.from)} ${tz}` : `${DAY_LABEL[w.days]}, ${clock(w.from)} to ${clock(w.to)} ${tz}`;
}

// ---------------------------------------------------------------------------------------------------------------- steps

const UNIT_MIN: Record<string, number> = { min: 1, mins: 1, minute: 1, minutes: 1, hour: 60, hours: 60, hr: 60, hrs: 60, day: 1440, days: 1440, week: 10080, weeks: 10080 };
const NUM_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, ten: 10 };
const DUR_RE = /\b(\d{1,3}|one|two|three|four|five|six|seven|ten)\s*(?:more\s+)?(min(?:ute)?s?|hours?|hrs?|days?|weeks?)\b/i;

/** "2 days", "after 3 hours", "two days" inside free text. Null when no duration is stated. */
export function parseDuration(text: string): number | null {
  const m = DUR_RE.exec(text);
  if (!m) return null;
  const n = /^\d/.test(m[1]!) ? Number(m[1]) : NUM_WORDS[m[1]!.toLowerCase()]!;
  const unit = m[2]!.toLowerCase();
  return n * (UNIT_MIN[unit] ?? UNIT_MIN[unit.replace(/s$/, '')] ?? 0) || null;
}

/** The kind of an older, text-only step (no explicit kind): decided by plain keywords, never by a model. */
export function inferKind(text: string): 'whatsapp' | 'email' | 'voice' | 'wait' | 'condition' {
  const t = text.toLowerCase();
  if (/\b(ask me|ask the owner|ask the founder|tell me|notify me)\b/.test(t)) return 'condition';
  if (/\b(call|phone|voice)\b/.test(t)) return 'voice';
  if (/\bemail|e-mail|mail\b/.test(t)) return 'email';
  if (/\bwhats\s?app\b|\bmessage\b|\btext\b|\bsms\b/.test(t)) return 'whatsapp';
  if (/^\s*(wait|pause|then wait|after)\b/.test(t) || /\bwait\b/.test(t)) return 'wait';
  return 'whatsapp';
}

/**
 * Normalise a list of step inputs (the web `AgentStep`, a template string, or the richer form) into rows. Delays: an explicit
 * `delayMinutes` wins; otherwise a duration in the timing label or the step text ("in 2 days"); a "Day N" label is relative to the
 * previous "Day N" label. The first step defaults to no delay.
 */
export function normalizeSteps(inputs: StepInput[]): { ok: true; steps: StepRow[] } | { ok: false; error: string } {
  if (!Array.isArray(inputs) || inputs.length === 0) return { ok: false, error: 'steps_required' };
  if (inputs.length > MAX_STEPS) return { ok: false, error: 'too_many_steps' };
  const rows: StepRow[] = [];
  let prevDay = 1;
  for (let i = 0; i < inputs.length; i++) {
    const s = inputs[i]!;
    const text = typeof s?.text === 'string' ? s.text.replace(/\s+/g, ' ').trim() : '';
    if (!text) return { ok: false, error: 'step_text_required' };
    if (text.length > MAX_STEP_TEXT) return { ok: false, error: 'step_text_too_long' };
    const timing = typeof s.timing === 'string' ? s.timing.trim().slice(0, 60) : '';
    const rawKind = typeof s.kind === 'string' ? s.kind : undefined;
    if (rawKind !== undefined && !['whatsapp', 'email', 'voice', 'call', 'wait', 'condition', 'message'].includes(rawKind)) return { ok: false, error: 'invalid_step_kind' };
    let kind: StepKindDb; let channel: Channel | null = null;
    const k = rawKind === 'call' ? 'voice' : rawKind === 'message' ? ((s.channel === 'email' || s.channel === 'voice' ? s.channel : s.channel === 'call' ? 'voice' : 'whatsapp') as string) : rawKind ?? inferKind(text);
    if (k === 'whatsapp') { kind = 'message'; channel = 'whatsapp'; }
    else if (k === 'email') { kind = 'email'; channel = 'email'; }
    else if (k === 'voice') { kind = 'call'; channel = 'voice'; }
    else if (k === 'condition') kind = 'condition';
    else kind = 'wait';
    let delay: number | null = null;
    if (typeof s.delayMinutes === 'number' && Number.isFinite(s.delayMinutes)) delay = Math.max(0, Math.trunc(s.delayMinutes));
    else {
      const day = /^\s*day\s+(\d{1,3})\s*$/i.exec(timing);
      if (day) { const n = Number(day[1]); delay = Math.max(0, n - prevDay) * 1440; prevDay = Math.max(prevDay, n); }
      else delay = parseDuration(timing) ?? parseDuration(text);
    }
    if (i === 0 && kind !== 'wait') delay = delay ?? 0;
    if (delay !== null && delay > MAX_DELAY_MINUTES) return { ok: false, error: 'delay_too_long' };
    rows.push({
      stepId: typeof s.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(s.id) ? s.id : `s${i + 1}`,
      position: i, kind, channel, body: typeof s.body === 'string' && s.body.trim() ? s.body.trim().slice(0, 2000) : text, subject: typeof s.subject === 'string' && s.subject.trim() ? s.subject.trim().slice(0, 150) : null,
      timing, delayMinutes: delay ?? 0,
    });
  }
  const ids = new Set(rows.map((r) => r.stepId));
  if (ids.size !== rows.length) rows.forEach((r, i) => { r.stepId = `s${i + 1}`; });
  return { ok: true, steps: rows };
}

export const webKindOf = (s: Pick<StepRow, 'kind' | 'channel'>): 'voice' | 'whatsapp' | 'email' | 'wait' | undefined =>
  s.kind === 'call' ? 'voice' : s.kind === 'email' ? 'email' : s.kind === 'message' ? (s.channel === 'email' ? 'email' : 'whatsapp') : s.kind === 'wait' ? 'wait' : undefined;
export const nodeKindOf = (k: StepKindDb): 'message' | 'call' | 'wait' | 'condition' => (k === 'call' ? 'call' : k === 'wait' ? 'wait' : k === 'condition' ? 'condition' : 'message');

export const ENRICHMENT_TEMPLATE_TOKENS = ['business_summary', 'city', 'industry'] as const;
export type EnrichmentTemplateToken = (typeof ENRICHMENT_TEMPLATE_TOKENS)[number];

export interface TemplateEnrichment {
  business_summary?: string | null;
  city?: string | null;
  industry?: string | null;
}

export function enrichmentForTemplate(
  attrs?: Record<string, unknown> | null,
  resolved?: { field: string; primary: { value: unknown } }[],
): TemplateEnrichment {
  const pick = (field: EnrichmentTemplateToken): string | null => {
    const fromResolved = resolved?.find((r) => r.field === field)?.primary.value;
    if (typeof fromResolved === 'string' && fromResolved.trim()) return fromResolved.trim();
    if (field === 'city' && typeof attrs?.city === 'string' && attrs.city.trim()) return attrs.city.trim();
    return null;
  };
  return {
    business_summary: pick('business_summary'),
    city: pick('city'),
    industry: pick('industry'),
  };
}

export function missingEnrichmentPlaceholders(text: string, enrichment?: TemplateEnrichment): EnrichmentTemplateToken[] {
  const used = new Set<EnrichmentTemplateToken>();
  for (const m of text.matchAll(/\{\{\s*(business_summary|city|industry)\s*\}\}|\{\s*(business_summary|city|industry)\s*\}/gi)) {
    const k = (m[1] ?? m[2] ?? '').toLowerCase() as EnrichmentTemplateToken;
    if (k) used.add(k);
  }
  return [...used].filter((k) => {
    const v = enrichment?.[k];
    return typeof v !== 'string' || !v.trim();
  });
}

/** Tokens for a message template: {first_name}, {name}, {company}, {business_summary}, {city}, {industry} (also {{...}}). Unknown tokens are removed. */
export function renderTemplate(
  text: string,
  lead: { name: string; company?: string | null },
  enrichment?: TemplateEnrichment,
): string {
  const first = lead.name.trim().split(/\s+/)[0] || 'there';
  const vals: Record<string, string> = {
    first_name: first,
    name: lead.name.trim() || first,
    company: lead.company ?? '',
    business_summary: enrichment?.business_summary ?? '',
    city: enrichment?.city ?? '',
    industry: enrichment?.industry ?? '',
  };
  return text.replace(/\{\{\s*([a-z_]+)\s*\}\}|\{\s*([a-z_]+)\s*\}/gi, (_, a: string | undefined, b: string | undefined) => vals[(a ?? b ?? '').toLowerCase()] ?? '').replace(/[ \t]{2,}/g, ' ').trim();
}
