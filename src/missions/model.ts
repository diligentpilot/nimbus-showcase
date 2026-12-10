// Missions (unit 14): the shapes and the plain words. No database here.

export type OutcomeKind = 'bookings' | 'replies' | 'marked';
export type MissionStatus = 'draft' | 'running' | 'paused' | 'ended';
export type EndedReason = 'target_reached' | 'deadline_passed' | 'stopped_by_owner';

export interface Estimate {
  /** 'none': the business has too little history to estimate from. */
  basis: 'history' | 'none';
  contacted: number;
  achieved: number;
  expected: number | null;
  peopleNeeded: number | null;
  lines: string[];
}
export interface Progress { people: number; contacted: number; replied: number; booked: number; stopped: number; /** People who could not be reached: bounced email, a refused message, a number that would not connect. */ undelivered: number; achieved: number; target: number | null; daysLeft: number | null }
export interface PlanDoc { goal: string; steps: { text: string; channel: string | null; after: string }[]; assumptions: string[]; changeIf: string[] }

export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** "2026-11-04" as "4 November 2026". */
export const dateWords = (d: string) => { const [y, m, day] = d.split('-').map(Number); return `${day} ${MONTHS[m! - 1]} ${y}`; };
export const localDay = (at: Date, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

export const goalLine = (m: { target: number | null; outcomeLabel: string; deadline: string | null }) =>
  `${m.target ? `${m.target} ${m.outcomeLabel}` : m.outcomeLabel.charAt(0).toUpperCase() + m.outcomeLabel.slice(1)}${m.deadline ? ` by ${dateWords(m.deadline)}` : ''}`;
