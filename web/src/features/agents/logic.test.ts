import { describe, expect, it } from 'vitest';
import type { Agent, AgentStep } from '@/api/types';
import { agentKpis, agentState, addStep, deltaHint, describeStopRules, editStep, filterAgents, formatClock, formatSchedule, linePath, moveStep, nextRunLabel, pacingSummary, niceMax, removeStep, resultTone, scheduleError, stepKind, whenLabel } from './logic';

const base = { status: 'running', health: { score: 90, note: 'All channels fine' }, goal: 'Book visits', name: 'Lead Outreach', window: { days: 'every_day', from: '10:00', to: '18:00' }, today: { contacted: 20, replied: 5, meetings: 1 }, daily: { contacted: [10, 20], replied: [1, 5] }, meetingsThisWeek: 4, spend7dInr: 2000 } as unknown as Agent;
const st = (id: string, text = id): AgentStep => ({ id, text });

describe('agent state and filters', () => {
  it('derives state from status and health', () => {
    expect(agentState(base)).toBe('working');
    expect(agentState({ ...base, health: { score: 42, note: '' } })).toBe('attention');
    expect(agentState({ ...base, people: { inFlow: 0, ever: 3 } })).toBe('finished'); // everyone who was in it has finished
    expect(agentState({ ...base, people: { inFlow: 1, ever: 3 } })).toBe('working');
    expect(agentState({ ...base, people: { inFlow: 0, ever: 0 } })).toBe('working'); // nobody ever in it is a different message
    expect(agentState({ ...base, status: 'paused', people: { inFlow: 0, ever: 3 } })).toBe('paused');
    expect(agentState({ ...base, status: 'paused' })).toBe('paused');
    expect(agentState({ ...base, status: 'draft' })).toBe('draft');
  });
  it('filters by state and by name or goal', () => {
    const list = [base, { ...base, name: 'Reminders', goal: 'Remind', status: 'paused' } as Agent];
    expect(filterAgents(list, 'all', '')).toHaveLength(2);
    expect(filterAgents(list, 'paused', '').map((a) => a.name)).toEqual(['Reminders']);
    expect(filterAgents(list, 'all', ' lead ').map((a) => a.name)).toEqual(['Lead Outreach']);
    expect(filterAgents(list, 'attention', '')).toEqual([]);
  });
});

describe('kpis', () => {
  it('computes rate, cost per meeting and day-on-day change', () => {
    const k = agentKpis(base);
    expect(k.map((x) => x.label)).toEqual(['Contacted today', 'Replies', 'Meetings', 'Spend (7 days)', 'Health']);
    expect(k[0]!.hint).toBe('Up 100% on yesterday');
    expect(k[1]!.hint).toBe('Reply rate 25%');
    expect(k[3]!.hint).toBe('Rs 500 per meeting');
  });
  it('is honest with no data', () => {
    expect(deltaHint([0, 0])).toBe('No activity yet');
    expect(deltaHint([5, 5])).toBe('Same as yesterday');
    expect(deltaHint([4, 2])).toBe('Down 50% on yesterday');
    expect(agentKpis({ ...base, today: { contacted: 0, replied: 0, meetings: 0 }, meetingsThisWeek: 0 })[3]!.hint).toBe('No meetings yet');
  });
});

describe('schedule', () => {
  it('formats clocks and windows', () => {
    expect(formatClock('00:00')).toBe('12 am');
    expect(formatClock('18:30')).toBe('6:30 pm');
    expect(formatSchedule({ days: 'every_day', from: '10:00', to: '18:00' })).toBe('Every day, 10 am to 6 pm IST');
    expect(formatSchedule({ days: 'monday', from: '09:00', to: '09:00' })).toBe('Every Monday, 9 am IST');
  });
  it('validates the window', () => {
    expect(scheduleError({ days: 'every_day', from: '10:00', to: '18:00' })).toBeNull();
    expect(scheduleError({ days: 'every_day', from: '18:00', to: '10:00' })).toMatch(/after the start/);
    expect(scheduleError({ days: 'every_day', from: '', to: '10:00' })).toMatch(/Pick/);
  });
  it('says when the agent works next (IST)', () => {
    const at = (h: number, m = 0, d = 25) => Date.UTC(2026, 10, d, h, m) - 5.5 * 3600_000; // Wed 25 Nov 2026 h:m IST
    expect(nextRunLabel(base, at(12))).toBe('Working now');
    expect(nextRunLabel(base, at(7))).toBe('Today, 10 am');
    expect(nextRunLabel(base, at(20))).toBe('Tomorrow, 10 am');
    expect(nextRunLabel({ ...base, window: { days: 'monday', from: '09:00', to: '09:00' } }, at(12))).toBe('Monday, 9 am');
    expect(nextRunLabel({ ...base, status: 'paused' }, at(12))).toBe('Paused');
  });
  it('describes stop rules', () => {
    expect(describeStopRules({ booked: true, optedOut: true, replied: false })).toBe('A meeting is booked or they opt out');
    expect(describeStopRules({ booked: true, optedOut: true, replied: true })).toBe('A meeting is booked, they opt out or they reply');
    expect(describeStopRules({ booked: false, optedOut: false, replied: false })).toBe('Never stops on its own');
  });
});

describe('step editing', () => {
  const steps = [st('a'), st('b'), st('c')];
  it('adds, edits, removes without mutating', () => {
    const added = addStep(steps, 'email');
    expect(added).toHaveLength(4);
    expect(added[3]).toMatchObject({ text: '', kind: 'email' });
    expect(new Set(added.map((s) => s.id)).size).toBe(4);
    expect(steps).toHaveLength(3);
    expect(editStep(steps, 'b', { text: 'New' })[1]!.text).toBe('New');
    expect(removeStep(steps, 'a').map((s) => s.id)).toEqual(['b', 'c']);
  });
  it('reorders and stops at the ends', () => {
    expect(moveStep(steps, 'b', -1).map((s) => s.id)).toEqual(['b', 'a', 'c']);
    expect(moveStep(steps, 'b', 1).map((s) => s.id)).toEqual(['a', 'c', 'b']);
    expect(moveStep(steps, 'a', -1)).toBe(steps);
    expect(moveStep(steps, 'c', 1)).toBe(steps);
  });
  it('infers the type of older steps', () => {
    expect(stepKind(st('x', 'If no reply in 2 days, place a voice call'))).toBe('voice');
    expect(stepKind(st('x', 'Send a WhatsApp intro'))).toBe('whatsapp');
    expect(stepKind(st('x', 'Send an email'))).toBe('email');
    expect(stepKind(st('x', 'Wait 2 days'))).toBe('wait');
    expect(stepKind({ id: 'x', text: 'Send an email', kind: 'wait' })).toBe('wait');
  });
});

describe('activity and chart helpers', () => {
  it('colours results', () => {
    expect(resultTone('Meeting booked')).toBe('ok');
    expect(resultTone('Opted out')).toBe('bad');
    expect(resultTone('Replied')).toBe('warn');
    expect(resultTone('Delivered')).toBe('info');
    expect(resultTone('Voicemail')).toBe('');
  });
  it('labels time as clock, yesterday, days', () => {
    const now = Date.UTC(2026, 10, 25, 9, 0);
    expect(whenLabel(new Date(now - 20 * 60_000).toISOString(), now)).toBe('2:10 pm');
    expect(whenLabel(new Date(now - 24 * 3600_000).toISOString(), now)).toBe('Yesterday');
    expect(whenLabel(new Date(now - 72 * 3600_000).toISOString(), now)).toBe('3 days ago');
  });
  it('builds axis bounds and paths', () => {
    expect(niceMax([18, 33])).toBe(40);
    expect(niceMax([0])).toBe(4);
    expect(linePath([0, 10], 10)).toBe('M0.00 100.00 L100.00 0.00');
    expect(linePath([1], 10)).toBe('');
  });
});

describe('pacing summary line', () => {
  const ch = (safeToday?: { cap: number; sent: number; remaining: number; pausedReason?: string }, status: 'connected' | 'not_connected' = 'connected') =>
    ({ whatsapp: { status, mode: 'qr', webhookUrl: '', ...(safeToday ? { safeToday } : {}) } }) as never;
  it('says the plan decides each person, plus how many more the WhatsApp number can send today', () => {
    expect(pacingSummary(ch({ cap: 20, sent: 6, remaining: 14 }))).toBe('Each person gets messages exactly as your plan says. Your WhatsApp number can send 14 more today.');
  });
  it('with safeguards off, never says how many more can be sent', () => {
    const line = pacingSummary(ch({ cap: 20, sent: 26, remaining: 0, informational: true } as never));
    expect(line).toBe('Each person gets messages exactly as your plan says. WhatsApp sent today: 26; a typical safe level is about 20. Nothing is held back.');
  });
  it('drops the capacity sentence when unknown or not connected, and never mentions the old daily rule', () => {
    expect(pacingSummary(undefined)).toBe('Each person gets messages exactly as your plan says.');
    expect(pacingSummary(ch({ cap: 5, sent: 0, remaining: 5 }, 'not_connected'))).toBe('Each person gets messages exactly as your plan says.');
    expect(pacingSummary(ch({ cap: 5, sent: 5, remaining: 0, pausedReason: 'WhatsApp is paused for a while after repeated send errors' }))).toMatch(/paused/);
    expect(pacingSummary(ch({ cap: 5, sent: 0, remaining: 5 }))).not.toMatch(/20 hours|once a day/);
  });
});
