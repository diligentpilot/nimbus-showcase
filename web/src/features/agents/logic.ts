import type { Agent, AgentStep, ChannelKind, ScheduleDays, ScheduleWindow, StepKind, StopRules } from '@/api/types';
import { formatInr, formatPercent } from '@/lib/format';

/** Pure helpers for the Agents pages (state, filters, KPIs, schedule, steps, chart). No React here so they are easy to test. */

export type AgentState = 'working' | 'finished' | 'paused' | 'attention' | 'draft';
export const STATE_LABEL: Record<AgentState, string> = { working: 'Working', finished: 'Finished', paused: 'Paused', attention: 'Needs attention', draft: 'Draft' };
export type StateFilter = 'all' | 'working' | 'finished' | 'paused' | 'attention';

/** Health under this score means something is broken (for example a channel keeps failing). */
export const HEALTH_LIMIT = 60;

export function agentState(a: Pick<Agent, 'status' | 'health'> & { people?: Agent['people'] }): AgentState {
  if (a.status === 'draft') return 'draft';
  if (a.status === 'paused') return 'paused';
  if (a.health.score < HEALTH_LIMIT) return 'attention';
  // everyone who was ever in it has finished (or stopped): it is not "working" any more. Nobody ever in it is a different story ("Nobody is in it").
  if (a.people && a.people.ever > 0 && a.people.inFlow === 0) return 'finished';
  return 'working';
}

export function filterAgents(list: Agent[], filter: StateFilter, query: string): Agent[] {
  const q = query.trim().toLowerCase();
  return list.filter((a) => (filter === 'all' || agentState(a) === filter) && (!q || a.name.toLowerCase().includes(q) || a.goal.toLowerCase().includes(q)));
}

const TEMPLATE_LABEL: Record<Agent['template'], string> = { lead_outreach: 'Outreach template', follow_up: 'Follow-ups template', reminders: 'Reminders template', custom: 'Custom agent', responder: 'Responder' };
export const templateLabel = (t: Agent['template']) => TEMPLATE_LABEL[t];

export const CHANNEL_LABEL: Record<ChannelKind, string> = { call: 'Voice', whatsapp: 'WhatsApp', email: 'Email', instagram: 'Instagram', facebook: 'Facebook' };
export const CHANNEL_LETTER: Record<ChannelKind, string> = { call: 'V', whatsapp: 'W', email: 'E', instagram: 'I', facebook: 'F' };
export const ALL_CHANNELS: ChannelKind[] = ['call', 'whatsapp', 'email'];

export interface Kpi { label: string; value: string; hint: string }
const sum = (xs: number[]) => xs.reduce((n, x) => n + x, 0);

/** "up 12 percent on yesterday" style hint, or a plain statement when there is no base. */
export function deltaHint(series: number[]): string {
  const today = series[series.length - 1] ?? 0, before = series[series.length - 2] ?? 0;
  if (!before) return today ? 'Nothing the day before' : 'No activity yet';
  const pct = Math.round(((today - before) / before) * 100);
  if (pct === 0) return 'Same as yesterday';
  return `${pct > 0 ? 'Up' : 'Down'} ${Math.abs(pct)}% on yesterday`;
}

export const AUDIENCE_LABEL: Record<import('@/api/types').ReplyAudience, string> = { everyone: 'Anyone who writes', contacts: 'My contacts', campaigns: 'People I have messaged' };
export const isResponder = (a: Pick<Agent, 'template'>) => a.template === 'responder';

export function agentKpis(a: Agent): Kpi[] {
  const { contacted, replied, meetings } = a.today;
  if (isResponder(a)) {
    const waiting = a.next?.waitingForYou ?? 0;
    return [
      { label: 'People answered today', value: String(contacted), hint: deltaHint(a.daily.contacted) },
      { label: 'Messages received', value: String(replied), hint: deltaHint(a.daily.replied) },
      { label: 'Waiting for you', value: String(waiting), hint: waiting ? 'Open the inbox to answer' : 'Nothing needs you' },
      { label: 'Meetings', value: String(meetings), hint: `${a.meetingsThisWeek} this week` },
      { label: 'Health', value: String(a.health.score), hint: a.health.note },
    ];
  }
  const rate = contacted ? formatPercent((replied / contacted) * 100) : '0%';
  const perMeeting = a.meetingsThisWeek ? `${formatInr(a.spend7dInr / a.meetingsThisWeek)} per meeting` : 'No meetings yet';
  return [
    { label: 'Contacted today', value: String(contacted), hint: deltaHint(a.daily.contacted) },
    { label: 'Replies', value: String(replied), hint: `Reply rate ${rate}` },
    { label: 'Meetings', value: String(meetings), hint: `${a.meetingsThisWeek} this week` },
    { label: 'Spend (7 days)', value: formatInr(a.spend7dInr), hint: perMeeting },
    { label: 'Health', value: String(a.health.score), hint: a.health.note },
  ];
}

export const weekTotals = (a: Agent) => ({ contacted: sum(a.daily.contacted), replied: sum(a.daily.replied) });

/* Schedule */
export const DAYS_LABEL: Record<ScheduleDays, string> = { every_day: 'Every day', weekdays: 'Monday to Friday', mon_sat: 'Monday to Saturday', monday: 'Every Monday' };
export const DAYS_OPTIONS = Object.keys(DAYS_LABEL) as ScheduleDays[];

/** "10:00" -> "10 am", "18:30" -> "6:30 pm". */
export function formatClock(hhmm: string): string {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'am' : 'pm'}`;
}
/** "Every day, 10 am to 6 pm IST"; one time only when from and to are the same. */
export function formatSchedule(w: ScheduleWindow): string {
  const times = w.from === w.to ? formatClock(w.from) : `${formatClock(w.from)} to ${formatClock(w.to)}`;
  return `${DAYS_LABEL[w.days]}, ${times} IST`;
}
/** Valid when both are clock times and the window does not run backwards. */
export function scheduleError(w: ScheduleWindow): string | null {
  const ok = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!ok.test(w.from) || !ok.test(w.to)) return 'Pick a start and an end time';
  if (w.to < w.from) return 'The end time must be after the start time';
  return null;
}

const IST_MS = 5.5 * 3600_000;
function istParts(now: number) { const d = new Date(now + IST_MS); return { day: d.getUTCDay(), hhmm: `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}` }; }
const runsOn = (days: ScheduleDays, day: number) => days === 'every_day' || (days === 'weekdays' && day >= 1 && day <= 5) || (days === 'mon_sat' && day >= 1 && day <= 6) || (days === 'monday' && day === 1);

/** Where the agent is in its day: running now, later today, or the next day it works. */
export function nextRunLabel(a: Pick<Agent, 'status' | 'window'> & Partial<Pick<Agent, 'next'>>, now: number): string {
  if (a.status === 'paused') return 'Paused';
  if (a.status === 'draft') return 'Starts when you start it';
  // the server knows the real next send and any hold (a sending rule delaying a message): say that, not a guess from the working hours
  if (a.next?.text) return a.next.text;
  const w = a.window, { day, hhmm } = istParts(now);
  const instant = w.from === w.to;
  if (runsOn(w.days, day) && (instant ? hhmm <= w.from : hhmm < w.to)) return hhmm >= w.from && !instant ? 'Working now' : `Today, ${formatClock(w.from)}`;
  for (let i = 1; i <= 7; i++) {
    if (runsOn(w.days, (day + i) % 7)) return `${i === 1 ? 'Tomorrow' : ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][(day + i) % 7]}, ${formatClock(w.from)}`;
  }
  return 'Not scheduled';
}

export function describeStopRules(r: StopRules): string {
  const parts = [r.booked && 'a meeting is booked', r.optedOut && 'they opt out', r.replied && 'they reply'].filter(Boolean) as string[];
  if (!parts.length) return 'Never stops on its own';
  const text = parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(', ')} or ${parts[parts.length - 1]}`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/* Steps */
export const STEP_KINDS: { kind: StepKind; label: string }[] = [{ kind: 'voice', label: 'Voice call' }, { kind: 'whatsapp', label: 'WhatsApp' }, { kind: 'email', label: 'Email' }, { kind: 'wait', label: 'Wait' }];
/** Older steps only have text; guess the type from the words. */
export function stepKind(s: AgentStep): StepKind {
  if (s.kind) return s.kind;
  const t = s.text.toLowerCase();
  if (/\b(call|voice)\b/.test(t)) return 'voice';
  if (/whatsapp/.test(t)) return 'whatsapp';
  if (/email/.test(t)) return 'email';
  return 'wait';
}
let counter = 0;
const freshId = (steps: AgentStep[]) => { let id: string; do { id = `s${Date.now().toString(36)}${(counter++).toString(36)}`; } while (steps.some((s) => s.id === id)); return id; };
export const addStep = (steps: AgentStep[], kind: StepKind = 'whatsapp'): AgentStep[] => [...steps, { id: freshId(steps), text: '', kind, timing: '' }];
export const removeStep = (steps: AgentStep[], id: string): AgentStep[] => steps.filter((s) => s.id !== id);
export const editStep = (steps: AgentStep[], id: string, patch: Partial<Omit<AgentStep, 'id'>>): AgentStep[] => steps.map((s) => (s.id === id ? { ...s, ...patch } : s));
/** Move one place up (-1) or down (1); stays put at either end. */
export function moveStep(steps: AgentStep[], id: string, dir: -1 | 1): AgentStep[] {
  const i = steps.findIndex((s) => s.id === id), j = i + dir;
  if (i < 0 || j < 0 || j >= steps.length) return steps;
  const next = steps.slice();
  [next[i], next[j]] = [next[j]!, next[i]!];
  return next;
}
export const stepsChanged = (a: AgentStep[], b: AgentStep[]) => JSON.stringify(a) !== JSON.stringify(b);
export const blankSteps = (steps: AgentStep[]) => steps.filter((s) => !s.text.trim()).length;

/* Activity */
export type Tone = 'ok' | 'warn' | 'bad' | 'info' | '';
export function resultTone(result: string | undefined): Tone {
  const r = (result ?? '').toLowerCase();
  if (/booked/.test(r)) return 'ok';
  if (/opted|bounce|not interested|failed/.test(r)) return 'bad';
  if (/repl|waiting/.test(r)) return 'warn';
  if (/deliver|read|opened/.test(r)) return 'info';
  return '';
}
/** Clock time for today, "Yesterday", then "3 days ago". IST. */
export function whenLabel(iso: string, now: number): string {
  const day = (t: number) => Math.floor((t + IST_MS) / 86_400_000);
  const t = new Date(iso).getTime(), diff = day(now) - day(t);
  if (diff <= 0) return new Date(t).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }).replace(/\s?([ap])m/i, (_m, x: string) => ` ${x.toLowerCase()}m`);
  return diff === 1 ? 'Yesterday' : `${diff} days ago`;
}

/* Chart */
/** A "nice" upper bound for the y axis so gridlines land on whole numbers. */
export function niceMax(values: number[], steps = 4): number {
  const max = Math.max(1, ...values);
  const raw = max / steps, mag = Math.max(1, 10 ** Math.floor(Math.log10(raw)));
  const unit = [1, 2, 5, 10].map((m) => m * mag).find((u) => u >= raw) ?? 10 * mag;
  return unit * steps;
}
/** SVG path in a 0..100 box (x across, y up), for preserveAspectRatio="none". */
export function linePath(values: number[], max: number): string {
  if (values.length < 2) return '';
  return values.map((v, i) => `${i ? 'L' : 'M'}${((i / (values.length - 1)) * 100).toFixed(2)} ${(100 - (v / max) * 100).toFixed(2)}`).join(' ');
}

/** One line on the Agent pages: how people are paced, and how many more WhatsApp messages the number can safely send today (when the server said). */
export function pacingSummary(channels: import('@/api/types').ChannelsState | undefined): string {
  const base = 'Each person gets messages exactly as your plan says.';
  const s = channels?.whatsapp.status === 'connected' ? channels.whatsapp.safeToday : undefined;
  if (!s || s.remaining === null) return base;
  if (s.pausedReason) return `${base} ${s.pausedReason}.`;
  if (s.informational) return `${base} WhatsApp sent today: ${s.sent}; a typical safe level is about ${s.cap}. Nothing is held back.`;
  return `${base} Your WhatsApp number can send ${s.remaining} more today.`;
}
