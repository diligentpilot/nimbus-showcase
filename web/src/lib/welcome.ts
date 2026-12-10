import type { FeedItem } from '@/api/types';
import { readString, writeString } from './storage';
import { type Period } from './sky';

/** Pure helpers for the Nimbus Home arrival. No I/O and no clock reads (callers pass `now`), so they are unit-tested directly. */

/** Away longer than this (or something needs the owner) means the arrival state; otherwise the thread resumes. */
export const AWAY_HOURS = 4;
const HOUR = 3_600_000;

const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
const cap = (n: number) => (n < WORDS.length ? WORDS[n]! : String(n));

/** "Good morning, Priya." The mood changes with the time of day, never the facts. */
export function greetingFor(period: Period, name: string): string {
  const first = name.trim().split(/\s+/)[0] || 'there';
  return { morning: `Good morning, ${first}.`, day: `Good afternoon, ${first}.`, evening: `Good evening, ${first}.`, night: `Quiet night, ${first}.` }[period];
}

export interface BriefingInput {
  feed: FeedItem[];
  /** When the owner was last here; null = never (counts everything in the feed). */
  since: Date | null;
  /** Items waiting for the owner (pending approvals). */
  needsYou: number;
}

/**
 * One continuity sentence (two at most): "Since you were last here, 3 people replied and 1 meeting got booked. One reply needs you."
 * Counts come from the feed items' `stats` newer than `since`; the ask comes from `needsYou`.
 */
export function buildBriefing({ feed, since, needsYou }: BriefingInput): string {
  const items = since ? feed.filter((f) => Date.parse(f.at) > since.getTime()) : feed;
  const replies = items.reduce((n, f) => n + (f.stats?.replies ?? 0), 0);
  const meetings = items.reduce((n, f) => n + (f.stats?.meetings ?? 0), 0);
  const news: string[] = [];
  if (replies > 0) news.push(`${replies} ${replies === 1 ? 'person' : 'people'} replied`);
  if (meetings > 0) news.push(`${meetings} ${meetings === 1 ? 'meeting' : 'meetings'} got booked`);
  const first = news.length ? `Since you were last here, ${news.join(' and ')}.` : 'Nothing new since you were last here.';
  const ask = needsYou > 0 ? (needsYou === 1 ? 'One reply needs you.' : `${cap(needsYou)} replies need you.`) : 'Nothing needs you right now.';
  return `${first} ${ask}`;
}

export type OpeningMode = 'arrive' | 'resume';

/**
 * Hybrid opening rule. Arrival (greeting, briefing, input) when the owner was away more than about 4 hours, never visited,
 * or something needs them; otherwise resume the thread at the bottom (only if there is a thread to resume).
 */
export function openingMode({ now, lastVisit, needsYou, hasThread }: { now: Date; lastVisit: Date | null; needsYou: number; hasThread: boolean }): OpeningMode {
  if (needsYou > 0) return 'arrive';
  if (!lastVisit) return 'arrive';
  if (now.getTime() - lastVisit.getTime() > AWAY_HOURS * HOUR) return 'arrive';
  return hasThread ? 'resume' : 'arrive';
}

const VISIT_KEY = 'gtm.lastVisit.v1';
/** Last-visit timestamp (localStorage, safe when storage is blocked). */
export function readLastVisit(): Date | null {
  const raw = readString(VISIT_KEY, '');
  const t = raw ? Date.parse(raw) : NaN;
  return Number.isNaN(t) ? null : new Date(t);
}
export function writeLastVisit(now: Date = new Date()): void { writeString(VISIT_KEY, now.toISOString()); }

/** "checked 2 min ago": minutes since the last check, never below 1. */
export function checkedAgo(minutes: number): string {
  const m = Math.max(1, Math.round(minutes));
  return m === 1 ? 'checked 1 min ago' : m < 60 ? `checked ${m} min ago` : `checked ${Math.round(m / 60)} h ago`;
}
/**
 * The one-line truthful status under Nimbus's name: agents running, replies waiting, channels that need attention.
 * "2 agents running · 3 replies waiting · WhatsApp not connected"
 */
export function statusLine({ running, replies, notConnected }: { running: number; replies: number; notConnected: string[] }): string {
  const parts = [running > 0 ? `${running} ${running === 1 ? 'agent' : 'agents'} running` : 'No agents running'];
  if (replies > 0) parts.push(`${replies} ${replies === 1 ? 'reply' : 'replies'} waiting`);
  if (notConnected.length) parts.push(`${notConnected.join(' and ')} not connected`);
  return parts.join(' · ');
}
/** "Working on 2 things" (count of running agents plus things waiting for the owner). */
export function workingLine(working: number): string {
  return working > 0 ? `Working on ${working} ${working === 1 ? 'thing' : 'things'}` : 'Nothing running right now';
}
