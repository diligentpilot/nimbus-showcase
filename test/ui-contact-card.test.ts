import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { buildApp, type App } from '../src/server.js';

const ENV = { DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm-token', APPROVAL_MODE: 'all', TZ: 'Asia/Kolkata', CONTACT_WINDOW_START: '0', CONTACT_WINDOW_END: '24', COMPANY_NAME: 'Acme' };
const ROOT = join(import.meta.dirname, '..');
const lib: any = await import(pathToFileURL(join(ROOT, 'ui/lib.js')).href);
const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>';
const SUMMARY = 'City/territory: Indore, MP; works with: 2 PCD companies (gynae, ortho); drug licence: yes; GST: yes; experience: 6 years; network: 3 MRs, about 120 retailers; best time to call: evenings; language: Hindi';

let app: App;
let base: string;
beforeEach(async () => { app = await buildApp(ENV); base = `http://127.0.0.1:${await app.listen(0)}`; });
afterEach(async () => { await app.close(); });
const admin = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { authorization: 'Bearer adm-token', ...(init.headers as any) } });
const post = (path: string, body?: unknown) => admin(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const get = async (path: string) => (await (await admin(path)).json()) as any;
const mk = (name: string, extra: any = {}) => app.engine.createLead({ name, company: 'Co ' + name, email: `${name.toLowerCase()}@x.in`, consent: 'inbound', wakeAt: null, ...extra });
const day = (n: number) => new Date(Date.now() + n * 86400e3).toISOString();

describe('API: meeting and learned on the conversation', () => {
  it('no meeting and nothing learned gives nulls', async () => {
    const l = await mk('Plain');
    const d = await get(`/admin/conversations/${l.id}`);
    expect(d.meeting).toBeNull();
    expect(d.learned).toBeNull();
    expect(d.bookings).toEqual([]); // existing field unchanged
  });
  it('upcoming and past meetings, latest booking wins', async () => {
    const a = await mk('Soon');
    await app.engine.markBooked(a.id, day(2), 'voice');
    const d = await get(`/admin/conversations/${a.id}`);
    expect(d.meeting).toMatchObject({ startsAt: expect.any(String), source: 'voice', bookedAt: expect.any(String), inPast: false });
    expect(d.bookings).toHaveLength(1);
    const b = await mk('Earlier');
    await app.engine.markBooked(b.id, day(-3), 'calcom');
    expect((await get(`/admin/conversations/${b.id}`)).meeting).toMatchObject({ source: 'calcom', inPast: true });
    await app.engine.markBooked(b.id, day(5), 'human');
    expect((await get(`/admin/conversations/${b.id}`)).meeting).toMatchObject({ source: 'human', inPast: false });
    const c = await mk('NoTime');
    await app.engine.markBooked(c.id, null, 'whatsapp');
    expect((await get(`/admin/conversations/${c.id}`)).meeting).toMatchObject({ startsAt: null, inPast: false, source: 'whatsapp' });
  });
  it('learned comes from the latest qualified call, capped and without secrets', async () => {
    const l = await mk('Learner');
    await app.engine.log(l.id, 'call_ended', 'voice', 'in', { answered: true, transcript: 'x', qualification: { summary: 'old', interestLevel: 'low' } });
    await app.engine.handleCallEnded({ leadId: l.id, transcript: 'agent: hi\nuser: ok', answered: true, qualification: { summary: SUMMARY, interestLevel: 'high', budget: '50k', timeline: 'this month', notes: 'Wants samples' } });
    const d = await get(`/admin/conversations/${l.id}`);
    expect(d.learned).toMatchObject({ interestLevel: 'high', summary: SUMMARY, notes: 'Wants samples', budget: '50k', timeline: 'this month', updatedAt: expect.any(String) });
    expect(JSON.stringify(d)).not.toContain('adm-token');
    const big = await mk('Big');
    await app.engine.log(big.id, 'call_ended', 'voice', 'in', { answered: true, qualification: { summary: 'x'.repeat(5000), notes: 'n'.repeat(5000) } });
    const bl = (await get(`/admin/conversations/${big.id}`)).learned;
    expect(bl.summary.length).toBeLessThanOrEqual(1200);
    expect(bl.notes.length).toBeLessThanOrEqual(500);
  });
  it('falls back to the qualification kept on the lead', async () => {
    const l = await mk('Attr', { attrs: { qualification: { summary: 'Interested', interestLevel: 'medium', capturedAt: '2026-01-01T10:00:00Z' } } });
    expect((await get(`/admin/conversations/${l.id}`)).learned).toMatchObject({ interestLevel: 'medium', summary: 'Interested', updatedAt: '2026-01-01T10:00:00.000Z' });
  });
});

describe('API: list rows and Today', () => {
  it('list rows carry meetingAt (null without a meeting)', async () => {
    const a = await mk('Has');
    const t = day(3);
    await app.engine.markBooked(a.id, t, 'voice');
    await mk('Hasnt');
    const by = Object.fromEntries((await get('/admin/conversations')).conversations.map((x: any) => [x.name, x.meetingAt]));
    expect(by.Has).toBe(new Date(t).toISOString());
    expect(by.Hasnt).toBeNull();
  });
  it('Today lists the next 5 upcoming meetings in time order, one per person', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) { const l = await mk('M' + i); ids.push(l.id); await app.engine.markBooked(l.id, day(7 - i), 'calcom'); }
    const past = await mk('Past'); await app.engine.markBooked(past.id, day(-1), 'voice');
    const moved = await mk('Moved'); await app.engine.markBooked(moved.id, day(30), 'voice'); await app.engine.markBooked(moved.id, day(-2), 'human'); // latest is in the past
    const d = await get('/admin/today');
    expect(d.meetings).toHaveLength(5);
    expect(d.meetings.map((m: any) => m.name)).toEqual(['M6', 'M5', 'M4', 'M3', 'M2']);
    expect(d.meetings[0]).toMatchObject({ leadId: ids[6], company: 'Co M6', source: 'calcom', startsAt: expect.any(String) });
    expect(d.counts.meetingsUpcoming).toBe(7);
    expect((await get('/admin/today')).meetings.map((m: any) => m.name)).not.toContain('Past');
    expect(d.meetings.map((m: any) => m.name)).not.toContain('Moved');
  });
  it('Today has an empty list with no meetings', async () => { expect((await get('/admin/today')).meetings).toEqual([]); });
});

describe('POST /admin/leads/:id/meeting', () => {
  it('needs the token', async () => {
    expect((await fetch(`${base}/admin/leads/x/meeting`, { method: 'POST' })).status).toBe(401);
    expect((await fetch(`${base}/admin/leads/x/meeting`, { method: 'POST', headers: { authorization: 'Bearer nope' } })).status).toBe(401);
  });
  it('validates, 404s and 409s', async () => {
    const l = await mk('V');
    expect((await post(`/admin/leads/${l.id}/meeting`, {})).status).toBe(400);
    expect((await post(`/admin/leads/${l.id}/meeting`, { startsAt: 'banana' })).status).toBe(400);
    expect((await post(`/admin/leads/${l.id}/meeting`, { startsAt: 12345 })).status).toBe(400);
    expect((await post('/admin/leads/nope/meeting', { startsAt: day(1) })).status).toBe(404);
    expect((await post(`/admin/leads/${l.id}/meeting`, { startsAt: day(1) })).status).toBe(409); // no meeting yet: not created here
    expect((await get(`/admin/conversations/${l.id}`)).meeting).toBeNull();
  });
  it('changes only the latest booking, notes it in the thread, and works while paused', async () => {
    const l = await mk('Edit');
    await app.engine.markBooked(l.id, day(2), 'voice');
    await app.engine.markBooked(l.id, day(3), 'human');
    const before = (await app.db.query(`SELECT id, starts_at FROM bookings WHERE lead_id=$1 ORDER BY id`, [l.id])) as any[];
    const target = new Date(Date.now() + 9 * 86400e3).toISOString();
    const r: any = await (await post(`/admin/leads/${l.id}/meeting`, { startsAt: target })).json();
    expect(r).toMatchObject({ ok: true, meeting: { startsAt: target, source: 'human', inPast: false } });
    const after = (await app.db.query(`SELECT id, starts_at FROM bookings WHERE lead_id=$1 ORDER BY id`, [l.id])) as any[];
    expect(new Date(after[0].starts_at).getTime()).toBe(new Date(before[0].starts_at).getTime());
    expect(new Date(after[1].starts_at).toISOString()).toBe(target);
    expect((await get(`/admin/conversations/${l.id}`)).timeline.map((x: any) => x.text).some((t: string) => /^Meeting time set to /.test(t))).toBe(true);
    await post('/admin/pause');
    expect((await post(`/admin/leads/${l.id}/meeting`, { startsAt: day(1) })).status).toBe(200); // a record edit sends nothing, like marking booked
    const past = await (await post(`/admin/leads/${l.id}/meeting`, { startsAt: day(-1) })).json() as any;
    expect(past.meeting.inPast).toBe(true);
  });
});

describe('parseLearnedSummary', () => {
  it('parses the voice agent example into labelled rows', () => {
    const r = lib.parseLearnedSummary(SUMMARY);
    expect(r.plain).toBe('');
    expect(r.rows.map((x: any) => x.label)).toEqual(['Territory', 'Works with', 'Drug licence', 'GST', 'Experience', 'Network', 'Best time to call', 'Language']);
    expect(r.rows[0]).toEqual({ label: 'Territory', value: 'Indore, MP' });
    expect(r.rows[1].value).toBe('2 PCD companies (gynae, ortho)');
    expect(r.rows[2].value).toBe('Yes');
    expect(r.rows[7]).toEqual({ label: 'Language', value: 'Hindi' });
  });
  it('handles messy input: stray pieces, empty values, odd keys, newlines', () => {
    const r = lib.parseLearnedSummary('Opening line; area: Indore; MP;;  GST:  ; SOME other key : maybe\nnotes to self: call at 4:30; ');
    expect(r.plain).toBe('Opening line');
    expect(r.rows).toEqual([
      { label: 'Territory', value: 'Indore; MP' },
      { label: 'Some Other Key', value: 'Maybe' },
      { label: 'Notes To Self', value: 'Call at 4:30' },
    ]);
  });
  it('shows plain text when nothing parses; empty and non-strings are harmless', () => {
    expect(lib.parseLearnedSummary('Interested, wants a call back')).toEqual({ rows: [], plain: 'Interested, wants a call back' });
    expect(lib.parseLearnedSummary('')).toEqual({ rows: [], plain: '' });
    expect(lib.parseLearnedSummary(null)).toEqual({ rows: [], plain: '' });
    expect(lib.parseLearnedSummary({ a: 1 }).rows).toEqual([]);
    expect(lib.parseLearnedSummary('12:30 pm tomorrow').rows).toEqual([]);
  });
  it('keeps hostile text as inert strings', () => {
    const r = lib.parseLearnedSummary(`${evil}: ${evil}; note: ${evil}`);
    expect(r.rows.map((x: any) => x.value).join(' ')).toContain('<script>alert(2)</script>');
    const r2 = lib.parseLearnedSummary(`territory: ${evil}`);
    expect(r2.rows[0].value).toBe(evil.charAt(0).toUpperCase() + evil.slice(1));
    expect(lib.learnedView({ summary: evil, notes: evil, interestLevel: evil }, 'Asia/Kolkata')).toMatchObject({ interest: null, plain: evil, notes: evil });
  });
  it('caps rows and lengths for very long input', () => {
    const many = Array.from({ length: 200 }, (_, i) => `key${String.fromCharCode(97 + (i % 26))}: v${i}`).join('; ');
    const r = lib.parseLearnedSummary(many);
    expect(r.rows.length).toBeLessThanOrEqual(14);
    const long = lib.parseLearnedSummary('territory: ' + 'x'.repeat(100000));
    expect(long.rows[0].value.length).toBeLessThanOrEqual(300);
    expect(lib.parseLearnedSummary('y'.repeat(100000)).plain.length).toBeLessThanOrEqual(600);
  });
});

describe('contact card view helpers', () => {
  it('formats the meeting in the configured timezone, with source and past status', () => {
    const iso = '2026-11-20T10:30:00Z';
    expect(lib.meetingLabel(iso, 'Asia/Kolkata')).toBe('Fri 20 Nov, 4:00 pm IST');
    expect(lib.meetingDay(iso, 'Asia/Kolkata')).toBe('20 Nov');
    expect(lib.meetingView({ startsAt: iso, source: 'voice', inPast: false }, 'Asia/Kolkata')).toMatchObject({ text: 'Meeting: Fri 20 Nov, 4:00 pm IST', source: 'agreed on the call', status: '', editLabel: 'Edit' });
    expect(lib.meetingView({ startsAt: iso, source: 'human', inPast: true }, 'Asia/Kolkata')).toMatchObject({ status: 'was scheduled', source: 'marked by you' });
    expect(lib.meetingView({ startsAt: iso, source: 'calcom', inPast: false }, 'UTC').source).toBe('booked via Cal.com');
    expect(lib.meetingView({ startsAt: null, source: 'voice' }, 'Asia/Kolkata')).toMatchObject({ hasTime: false, editLabel: 'Set time', text: 'Meeting booked, time not set' });
    expect(lib.meetingView(null, 'Asia/Kolkata')).toBeNull();
    expect(lib.meetingSource(evil)).toBe('');
    expect(lib.meetingLabel('garbage', 'Asia/Kolkata')).toBe('');
  });
  it('learnedView: interest chip, extra rows, nothing when empty', () => {
    const v = lib.learnedView({ summary: SUMMARY, interestLevel: 'high', budget: '50k', timeline: 'this month', notes: 'Wants samples', updatedAt: '2026-11-12T10:00:00Z' }, 'Asia/Kolkata');
    expect(v.interest).toEqual({ label: 'High', tone: 'good' });
    expect(v.rows.map((r: any) => r.label).slice(-2)).toEqual(['Budget', 'Timeline']);
    expect(v.notes).toBe('Wants samples');
    for (const [k, label] of [['medium', 'Medium'], ['low', 'Low'], ['none', 'None']]) expect(lib.learnedView({ interestLevel: k }, 'UTC').interest.label).toBe(label);
    expect(lib.learnedView({ interestLevel: 'unknown' }, 'UTC')).toBeNull();
    expect(lib.learnedView(null, 'UTC')).toBeNull();
    expect(lib.learnedView({}, 'UTC')).toBeNull();
  });
  it('Today meeting rows pass hostile text through as plain strings', () => {
    const r = lib.meetingRow({ leadId: 'a b', name: evil, company: evil, startsAt: '2026-11-20T10:30:00Z', source: 'voice' }, 'Asia/Kolkata');
    expect(r).toEqual({ id: 'a b', name: evil, company: evil, when: 'Fri 20 Nov, 4:00 pm IST', source: 'agreed on the call' });
  });
  it('date and time inputs round trip in the configured timezone, not the browser one', () => {
    expect(lib.fromLocalInput('2026-11-20T16:00', 'Asia/Kolkata')).toBe('2026-11-20T10:30:00.000Z');
    expect(lib.toLocalInput('2026-11-20T10:30:00Z', 'Asia/Kolkata')).toBe('2026-11-20T16:00');
    expect(lib.fromLocalInput('2026-07-01T09:00', 'America/New_York')).toBe('2026-07-01T13:00:00.000Z');
    expect(lib.fromLocalInput('', 'Asia/Kolkata')).toBe('');
    expect(lib.fromLocalInput('nonsense', 'Asia/Kolkata')).toBe('');
  });
});

describe('source rules still hold for the contact card', () => {
  it('no ui script uses HTML-string APIs or inline styles; new code only uses textContent paths', () => {
    for (const f of readdirSync(join(ROOT, 'ui')).filter((x) => x.endsWith('.js'))) {
      const src = readFileSync(join(ROOT, 'ui', f), 'utf8');
      expect(src, f).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|createContextualFragment|DOMParser/);
      expect(src, f).not.toMatch(/setAttribute\('style'|\.style\.cssText|style:\s*['"{]/);
    }
    const conv = readFileSync(join(ROOT, 'ui/conversations.js'), 'utf8');
    expect(conv).toContain('drawContact');
    expect(readFileSync(join(ROOT, 'ui/today.js'), 'utf8')).toContain('Meetings coming up');
  });
});
