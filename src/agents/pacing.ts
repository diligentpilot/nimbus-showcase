import type { PlanPacing, PolicyConfig, SendingMode } from '../policy.js';
import { PLAN_REPLY_ALLOWANCE, waResumedAt, whatsappDailyCap } from '../policy.js';
import type { ScopedDb } from '../tenancy/scope.js';
import type { Channel } from '../types.js';
import { nextWindowOpen, windowOpen, type Schedule, type StepRow } from './model.js';

// Account-level pacing (owner direction 2026-11-26). The OWNER'S PLAN decides when one person is contacted; protection lives at the
// ACCOUNT, where the real ban and spam risk is. This module has the three account-level pieces:
//  1. `safeCapacity`: how many more sends today each channel can take (WhatsApp ramp by number age minus sends in the rolling 24 hours;
//     the email inbox cap minus sends), read by Integrations, the Agent page, Nimbus and the start card.
//  2. `SendPacer`: the send queue for one runner pass. When many people are due at once it releases sends at the channel's safe rate
//     with random jitter, and moves the excess beyond today's capacity to the next contact window, in order, never dropping anyone.
//  3. `planPacingOf` / `spreadNote`: the per-person plan cap and the "42 people: 5 today, the rest over the next days" launch sentence.
// The policy gate (checkAction) still enforces every account protection on each send; the pacer only schedules so that nothing bursts
// into a block and nothing is hidden: every deferral is logged with its specific reason and the real next time.

const DAY_MS = 86_400_000;
/** WhatsApp spacing between two released sends when the account's minimum gap is lower than this random range (seconds). */
export const WA_JITTER_RANGE_SECONDS: readonly [number, number] = [20, 60];
/** Free mode: the technical spacing between WhatsApp sends in a burst, so hundreds of messages are never fired in one second (the 'Pace bursts' setting). */
export const BURST_JITTER_SECONDS: readonly [number, number] = [4, 12];

export interface ChannelCapacity {
  /** Per-24h ceiling (WhatsApp: the ramp for the number's age; email: the inbox cap). null = no ceiling. */
  cap: number | null;
  /** Sends in the rolling 24 hours. */
  sent: number;
  /** How many more can go right now; null = no ceiling. */
  remaining: number | null;
  /** Set when the channel is paused for a safety reason (repeated errors, no replies): nothing is safe to send until a person looks. */
  pausedReason?: string;
  /** True when the pause is the error circuit breaker, which the owner can lift with Resume (free mode). */
  circuitOpen?: boolean;
  /** Free sending mode: the cap is only a typical safe level; nothing is held back, so no screen may word it as a limit. */
  informational?: true;
}
export interface SafeCapacity { whatsapp: ChannelCapacity; email: ChannelCapacity }

/** What each channel can still safely send today. Reads only; every number is for the whole workspace (the number and the inbox are shared by all agents). */
export async function safeCapacity(db: ScopedDb, cfg: PolicyConfig, now: Date, o: { mode?: SendingMode } = {}): Promise<SafeCapacity> {
  const free = o.mode === 'free'; // free mode: the number is information; only the error circuit breaker (until Resume) pauses WhatsApp
  const since = new Date(now.getTime() - DAY_MS).toISOString();
  const n = async (sql: string, p: unknown[]) => Number((await db.query(sql, p))[0].n);
  const sentOf = (ch: Channel) => n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_sent' AND channel=$2 AND ts >= $1::timestamptz`, [since, ch]);
  const waSent = await sentOf('whatsapp');
  const waCap = whatsappDailyCap(cfg, now);
  let paused: string | undefined;
  let circuit = false;
  const hourAgo = new Date(Math.max(now.getTime() - 3_600_000, free ? await waResumedAt(db) : 0)).toISOString();
  if (await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='error' AND channel='whatsapp' AND ts >= $1::timestamptz`, [hourAgo]) >= cfg.whatsappErrorPauseThreshold) {
    paused = 'WhatsApp is paused for a while after repeated send errors'; circuit = true;
  } else if (!free) {
    const g = cfg.whatsappNoReplyGuard;
    const gs = new Date(now.getTime() - g.days * DAY_MS).toISOString();
    const sent = await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_sent' AND channel='whatsapp' AND ts >= $1::timestamptz`, [gs]);
    const got = await n(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_received' AND channel='whatsapp' AND ts >= $1::timestamptz`, [gs]);
    if (sent >= g.minSent && got === 0) paused = 'WhatsApp is paused: many messages went out and nobody replied, so the list and wording need a look';
  }
  const emailSent = await sentOf('email');
  const emailCap = cfg.emailDailyCapPerInbox > 0 ? cfg.emailDailyCapPerInbox : null;
  const info = free ? { informational: true as const } : {};
  return {
    whatsapp: { ...info, cap: waCap, sent: waSent, remaining: paused ? 0 : Math.max(0, waCap - waSent), ...(paused ? { pausedReason: paused } : {}), ...(circuit ? { circuitOpen: true } : {}) },
    email: { ...info, cap: emailCap, sent: emailSent, remaining: emailCap === null ? null : Math.max(0, emailCap - emailSent) },
  };
}

/** "Your number can send up to 5 more today." */
export function capacityLine(c: ChannelCapacity, word = 'number'): string {
  if (c.pausedReason) return `${c.pausedReason[0]!.toUpperCase()}${c.pausedReason.slice(1)}.`;
  if (c.remaining === null) return `Your ${word} has no daily limit set.`;
  return c.remaining === 0 ? `Your ${word} has reached today's safe limit; the rest waits until it frees up.` : `Your ${word} can send up to ${c.remaining} more today.`;
}

/** The per-person cap derived from a plan (see PlanPacing). `maxPerPersonPerDay` is the agent's optional setting. */
export function planPacingOf(agent: { id: string; stopRules?: { pacing?: { maxPerPersonPerDay?: number } } }, steps: StepRow[]): PlanPacing {
  const outboundSteps = steps.filter((s) => s.kind === 'message' || s.kind === 'email' || s.kind === 'call').length;
  const perDay = agent.stopRules?.pacing?.maxPerPersonPerDay;
  return { agentId: agent.id, outboundSteps, replyAllowance: PLAN_REPLY_ALLOWANCE, ...(perDay && perDay > 0 ? { maxPerPersonPerDay: perDay } : {}) };
}

/**
 * Before launch: when the plan's first-day WhatsApp volume exceeds today's safe capacity, the sentence that says how it is spread.
 * `people` is how many are enrolled, `perPersonToday` the WhatsApp messages one person gets in their first 24 hours (steps whose delay
 * keeps them inside a day). Null when everything fits.
 */
export function spreadNote(people: number, perPersonToday: number, capacity: ChannelCapacity, word = 'number'): string | null {
  if (people <= 0 || perPersonToday <= 0) return null;
  if (capacity.pausedReason) return `${capacity.pausedReason[0]!.toUpperCase()}${capacity.pausedReason.slice(1)}, so nothing goes out until that is looked at.`;
  if (capacity.remaining === null) return null;
  if (people * perPersonToday <= capacity.remaining) return null;
  const today = Math.min(people, Math.floor(capacity.remaining / perPersonToday));
  const perDay = Math.max(1, Math.floor((capacity.cap ?? capacity.remaining) / perPersonToday)) || 1;
  const days = Math.max(1, Math.ceil((people - today) / perDay));
  return `${people} ${people === 1 ? 'person' : 'people'}: ${today} start today, the rest over the next ${days} ${days === 1 ? 'day' : 'days'}. Your ${word} can safely send about ${capacity.cap ?? capacity.remaining} a day and the allowance grows as the number gets older, so nobody is skipped: they go in order, inside the agent's sending hours.`;
}

// ---------------------------------------------------------------------------------------------------------------- the queue

export type Admit =
  | { go: true }
  | { go: false; at: Date; kind: 'spacing' | 'capacity'; reason: string };

interface Engineish { sdb: ScopedDb; policy: PolicyConfig; now(): Date }
interface State { remaining: number | null; cap: number | null; times: number[]; slot: number; spacing: () => number; deferred: number; lastDeferred: number; word: string; per: string }

/**
 * The send queue for ONE runner pass of one workspace. Call `admit(channel, schedule)` for each due send in a stable order (the runner
 * walks enrollments by next_run_at, then lead id): `go` sends now; otherwise `at` is when this send is released. Order is preserved
 * because release times only ever increase. Capacity comes from the live counts, so the policy gate agrees with every decision.
 */
export class SendPacer {
  private st = new Map<Channel, State | null>();
  private freeSlot: number | null = null;
  constructor(private e: Engineish, private rng: () => number = Math.random, private o: { mode?: SendingMode; paceBursts?: boolean } = {}) {}

  /** Free mode: no capacity ever defers anything. WhatsApp sends in a burst are only spread a few seconds apart, with jitter. */
  private async admitFree(channel: Channel, schedule: Schedule): Promise<Admit> {
    if (channel !== 'whatsapp' || this.o.paceBursts === false) return { go: true };
    const [lo, hi] = BURST_JITTER_SECONDS;
    const gap = () => (lo + this.rng() * (hi - lo)) * 1000;
    const now = this.e.now().getTime();
    if (this.freeSlot === null) {
      const last = (await this.e.sdb.query<{ ts: string }>(`SELECT ts FROM events WHERE workspace_id=$WS AND kind='message_sent' AND channel='whatsapp' ORDER BY ts DESC LIMIT 1`))[0];
      this.freeSlot = last ? Math.max(now, new Date(last.ts).getTime() + lo * 1000) : now;
    }
    if (this.freeSlot <= now) { this.freeSlot = now + gap(); return { go: true }; }
    let at = this.freeSlot;
    if (!windowOpen(schedule, new Date(at))) at = nextWindowOpen(schedule, new Date(at)).getTime();
    this.freeSlot = at + gap();
    return { go: false, kind: 'spacing', at: new Date(at), reason: 'pacing: WhatsApp messages in a burst go out a few seconds apart' };
  }

  private spacingFn(channel: Channel): () => number {
    if (channel !== 'whatsapp') return () => 0;
    const floor = this.e.policy.whatsappMinGapSeconds * 1000;
    const [lo, hi] = WA_JITTER_RANGE_SECONDS;
    // Never below the account's minimum gap. When that gap is longer than the usual 20 to 60 seconds, jitter is added on top of it.
    return () => { const base = (lo + this.rng() * (hi - lo)) * 1000; return base >= floor ? base : floor + this.rng() * 30_000; };
  }

  private async init(channel: Channel): Promise<State | null> {
    if (channel !== 'whatsapp' && channel !== 'email') return null; // calls are not queued here
    const now = this.e.now().getTime();
    const cap = await safeCapacity(this.e.sdb, this.e.policy, this.e.now());
    const c = channel === 'whatsapp' ? cap.whatsapp : cap.email;
    if (channel === 'email' && c.cap === null) return null; // no inbox cap configured: nothing to spread
    const rows = await this.e.sdb.query<{ ts: string }>(
      `SELECT ts FROM events WHERE workspace_id=$WS AND kind='message_sent' AND channel=$2 AND ts >= $1::timestamptz ORDER BY ts ASC`,
      [new Date(now - DAY_MS).toISOString(), channel]);
    const times = rows.map((r) => new Date(r.ts).getTime());
    const spacing = this.spacingFn(channel);
    const last = times[times.length - 1];
    return {
      remaining: c.remaining, cap: c.cap, times, spacing, deferred: 0, lastDeferred: 0,
      slot: channel === 'whatsapp' && last !== undefined ? Math.max(now, last + this.e.policy.whatsappMinGapSeconds * 1000) : now,
      word: channel === 'whatsapp' ? 'WhatsApp number' : 'email inbox', per: channel === 'whatsapp' ? 'WhatsApp message' : 'email',
    };
  }

  async admit(channel: Channel, schedule: Schedule): Promise<Admit> {
    if (this.o.mode === 'free') return this.admitFree(channel, schedule);
    if (!this.st.has(channel)) this.st.set(channel, await this.init(channel));
    const s = this.st.get(channel);
    if (!s) return { go: true };
    const now = this.e.now().getTime();
    if (s.remaining === null || s.remaining > 0) {
      if (s.slot <= now) {
        s.times.push(now); s.slot = now + s.spacing();
        if (s.remaining !== null) s.remaining--;
        return { go: true };
      }
      const t = s.slot;
      if (windowOpen(schedule, new Date(t))) { // a later slot today: reserve it so nobody else takes it, and show why it waits
        s.times.push(t); s.slot = t + s.spacing();
        if (s.remaining !== null) s.remaining--;
        const mins = Math.max(1, Math.round((t - now) / 60_000));
        return { go: false, kind: 'spacing', at: new Date(t), reason: `pacing: sends are spread out so the ${s.word} is not flooded (about ${mins} ${mins === 1 ? 'minute' : 'minutes'} between ${s.per}s)` };
      }
    }
    // Over today's safe capacity (or the slot falls outside the sending hours): the next contact window after capacity frees up, in order.
    const cap = s.cap ?? 0;
    const freeAt = cap > 0 && s.times.length >= cap ? s.times[s.times.length - cap]! + DAY_MS + 1000 : now;
    let at = nextWindowOpen(schedule, new Date(Math.max(freeAt, now + 60_000))).getTime();
    at = Math.max(at, s.lastDeferred + s.spacing());
    if (!windowOpen(schedule, new Date(at))) at = nextWindowOpen(schedule, new Date(at)).getTime();
    s.lastDeferred = at; s.deferred++; s.times.push(at); s.times.sort((a, b) => a - b);
    return {
      go: false, kind: 'capacity', at: new Date(at),
      reason: `pacing: your ${s.word} can safely send ${s.cap ?? 'a limited number of'} ${s.per}s a day right now, so the rest are spread over the next days, in order`,
    };
  }
}
