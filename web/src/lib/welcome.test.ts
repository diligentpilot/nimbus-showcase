import { describe, expect, it } from 'vitest';
import type { FeedItem } from '@/api/types';
import { AWAY_HOURS, buildBriefing, checkedAgo, greetingFor, openingMode, statusLine, workingLine } from './welcome';

const now = new Date('2026-11-26T10:00:00Z');
const ago = (h: number) => new Date(now.getTime() - h * 3_600_000);
const item = (id: string, hoursAgo: number, stats?: FeedItem['stats']): FeedItem => ({ id, kind: 'activity', at: ago(hoursAgo).toISOString(), text: 'x', stats });
const feed: FeedItem[] = [item('a', 2, { replies: 3 }), item('b', 3, { meetings: 1 }), item('c', 30, { replies: 9, meetings: 4 }), item('d', 1)];

describe('greetingFor', () => {
  it('uses the first name and the time of day, no exclamation marks', () => {
    expect(greetingFor('morning', 'Priya Sharma')).toBe('Good morning, Priya.');
    expect(greetingFor('day', 'Priya')).toBe('Good afternoon, Priya.');
    expect(greetingFor('evening', 'Priya')).toBe('Good evening, Priya.');
    expect(greetingFor('night', 'Priya')).toBe('Quiet night, Priya.');
    expect(greetingFor('day', '  ')).toBe('Good afternoon, there.');
  });
});

describe('buildBriefing', () => {
  it('counts only what happened since the last visit and names what needs the owner', () => {
    expect(buildBriefing({ feed, since: ago(6), needsYou: 1 })).toBe('Since you were last here, 3 people replied and 1 meeting got booked. One reply needs you.');
  });
  it('counts everything when there is no last visit, and uses words for the ask', () => {
    expect(buildBriefing({ feed, since: null, needsYou: 4 })).toBe('Since you were last here, 12 people replied and 5 meetings got booked. Four replies need you.');
  });
  it('handles singular, only meetings, and a quiet day', () => {
    expect(buildBriefing({ feed: [item('x', 1, { replies: 1 })], since: ago(2), needsYou: 0 })).toBe('Since you were last here, 1 person replied. Nothing needs you right now.');
    expect(buildBriefing({ feed: [item('x', 1, { meetings: 2 })], since: ago(2), needsYou: 2 })).toBe('Since you were last here, 2 meetings got booked. Two replies need you.');
    expect(buildBriefing({ feed, since: ago(0.5), needsYou: 0 })).toBe('Nothing new since you were last here. Nothing needs you right now.');
  });
  it('never uses an exclamation mark', () => {
    expect(buildBriefing({ feed, since: null, needsYou: 3 })).not.toContain('!');
  });
});

describe('openingMode (hybrid rule)', () => {
  const base = { now, needsYou: 0, hasThread: true };
  it('arrives when away longer than about 4 hours', () => {
    expect(openingMode({ ...base, lastVisit: ago(AWAY_HOURS + 0.1) })).toBe('arrive');
    expect(openingMode({ ...base, lastVisit: ago(30) })).toBe('arrive');
  });
  it('arrives on a first visit', () => {
    expect(openingMode({ ...base, lastVisit: null })).toBe('arrive');
  });
  it('arrives whenever something needs the owner, even if they were just here', () => {
    expect(openingMode({ ...base, lastVisit: ago(0.2), needsYou: 1 })).toBe('arrive');
  });
  it('resumes the thread when back within 4 hours with nothing new', () => {
    expect(openingMode({ ...base, lastVisit: ago(AWAY_HOURS) })).toBe('resume');
    expect(openingMode({ ...base, lastVisit: ago(0.5) })).toBe('resume');
  });
  it('arrives when there is no thread to resume', () => {
    expect(openingMode({ ...base, lastVisit: ago(1), hasThread: false })).toBe('arrive');
  });
});

describe('status lines', () => {
  it('reads like a person', () => {
    expect(workingLine(2)).toBe('Working on 2 things');
    expect(workingLine(1)).toBe('Working on 1 thing');
    expect(workingLine(0)).toBe('Nothing running right now');
    expect(checkedAgo(2)).toBe('checked 2 min ago');
    expect(checkedAgo(0)).toBe('checked 1 min ago');
    expect(checkedAgo(120)).toBe('checked 2 h ago');
  });
});

describe('statusLine (truthful status under Nimbus)', () => {
  it('counts agents running, replies waiting and channels that need attention', () => {
    expect(statusLine({ running: 2, replies: 3, notConnected: ['WhatsApp'] })).toBe('2 agents running · 3 replies waiting · WhatsApp not connected');
    expect(statusLine({ running: 1, replies: 1, notConnected: [] })).toBe('1 agent running · 1 reply waiting');
    expect(statusLine({ running: 0, replies: 0, notConnected: ['WhatsApp', 'Email'] })).toBe('No agents running · WhatsApp and Email not connected');
  });
});
