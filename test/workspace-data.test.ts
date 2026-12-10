/** Unit 3.1: workspace-scoped data endpoints (people, threads, channels, activity, memory, home, pause). Real app, PGlite, fake adapters, no network. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { buildWorld, type Tenant, type World } from './helpers-isolation.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let w: World; let A: Tenant;
const WS = (p = '') => `/api/v1/workspaces/${A.wsId}${p}`;
const get = async (p: string, who: any = A.users.viewer) => { const r = await w.call('GET', WS(p), who); return { status: r.status, body: (await r.json()) as any }; };
const send = async (m: string, p: string, who: any, body?: unknown) => { const r = await w.call(m, WS(p), who, body); return { status: r.status, body: (await r.json()) as any }; };
const eng = async () => (await w.app.runtime.get(A.wsId)).engine;

beforeAll(async () => {
  w = await buildWorld(); A = w.A;
  const e = await eng();
  // lead[0]: WhatsApp conversation (they wrote, we answered, they wrote again) + an answered call with a transcript
  const l0 = A.leads[0]!.id;
  await e.log(l0, 'message_sent', 'whatsapp', 'out', { body: 'Hi from the agent', intent: 'intro', dryRun: true });
  await e.log(l0, 'message_received', 'whatsapp', 'in', { text: 'Sounds good, tell me more', intent: 'interested' });
  await e.log(l0, 'call_ended', 'voice', 'in', { answered: true, durationSec: 130, transcript: 'agent: Hello\nuser: Hi there', qualification: { summary: 'Wants a demo' } });
  // lead[1] has an open handoff from the fixture; give it an email thread
  await e.log(A.leads[1]!.id, 'message_sent', 'email', 'out', { subject: 'Hello', body: 'Email body', intent: 'intro', dryRun: true });
  await e.log(A.leads[1]!.id, 'policy_block', 'email', 'system', { reason: 'outside contact window' });
  await w.app.settled();
});
afterAll(async () => { await w?.close(); });

describe('people', () => {
  it('lists contacts in the web Contact shape with filters and pagination', async () => {
    const r = await get('/people');
    expect(r.status).toBe(200);
    expect(r.body.total).toBeGreaterThanOrEqual(3);
    const c = r.body.contacts.find((x: any) => x.id === A.leads[0]!.id);
    expect(c).toMatchObject({ id: A.leads[0]!.id, email: A.leads[0]!.email, phone: A.leads[0]!.phone, status: 'replied', note: A.marker });
    expect(Object.keys(c)).toEqual(expect.arrayContaining(['name', 'company', 'city', 'source', 'addedAt', 'lastTouchAt']));
    expect(r.body.contacts.find((x: any) => x.id === A.leads[1]!.id).status).toBe('contacted');
    expect(r.body.contacts.find((x: any) => x.id === A.leads[2]!.id).status).toBe('meeting_booked');
    expect((await get('/people?status=meeting_booked')).body.contacts.map((x: any) => x.id)).toEqual([A.leads[2]!.id]);
    expect((await get('/people?status=nope')).status).toBe(400);
    expect((await get(`/people?search=${A.leads[0]!.email}`)).body.contacts.map((x: any) => x.id)).toEqual([A.leads[0]!.id]);
    expect((await get('/people?search=zzzznomatch')).body.total).toBe(0);
    const page = await get('/people?limit=2&offset=0');
    expect(page.body.contacts).toHaveLength(2);
    expect((await get('/people?limit=2&offset=2')).body.contacts.map((x: any) => x.id)).not.toContain(page.body.contacts[0].id);
    expect((await get('/people?agentId=agent_x')).body.total).toBe(0);
  });

  it('returns one contact, its timeline (newest first) and its transcript (oldest first)', async () => {
    const id = A.leads[0]!.id;
    expect((await get(`/people/${id}`)).body.contact.id).toBe(id);
    expect((await get('/people/does-not-exist')).status).toBe(404);
    const t = (await get(`/people/${id}/timeline`)).body.events;
    expect(t.map((e: any) => e.kind)).toEqual(expect.arrayContaining(['added', 'message', 'call']));
    expect(t[0].kind).toBe('call');
    expect(t[t.length - 1].kind).toBe('added');
    const tr = (await get(`/people/${id}/transcript`)).body.messages;
    expect(tr.map((m: any) => [m.direction, m.by, m.channel])).toEqual([['out', 'agent', 'whatsapp'], ['in', 'contact', 'whatsapp'], ['out', 'agent', 'call']]);
    expect(tr[2].call).toMatchObject({ durationSec: 130, outcome: 'Wants a demo', lines: [{ who: 'agent', text: 'Hello' }, { who: 'contact', text: 'Hi there' }] });
  });
});

describe('threads (inbox)', () => {
  it('lists one thread per person, filters by channel and returns full messages on get', async () => {
    const all = await get('/threads');
    expect(all.body.threads.map((t: any) => t.id).sort()).toEqual([A.leads[0]!.id, A.leads[1]!.id].sort());
    const t0 = all.body.threads.find((t: any) => t.id === A.leads[0]!.id);
    expect(t0).toMatchObject({ contactId: A.leads[0]!.id, handler: 'ai', channel: 'call' }); // newest message was the call
    expect(Object.keys(t0)).toEqual(expect.arrayContaining(['contactName', 'company', 'lastMessageAt', 'preview', 'needsOwner', 'unread', 'messages']));
    expect((await get('/threads?channel=email')).body.threads.map((t: any) => t.id)).toEqual([A.leads[1]!.id]);
    expect((await get('/threads?channel=call')).body.threads.map((t: any) => t.id)).toEqual([A.leads[0]!.id]);
    expect((await get('/threads?channel=fax')).status).toBe(400);
    const d = await get(`/threads/${A.leads[0]!.id}`);
    expect(d.body.thread.messages).toHaveLength(3);
    expect((await get('/threads/nope')).status).toBe(404);
    // the fixture's open handoff on lead 1 shows as owner-handled and needing the owner
    expect(all.body.threads.find((t: any) => t.id === A.leads[1]!.id)).toMatchObject({ handler: 'owner', needsOwner: true });
  });

  it('take over and hand back change what the engine does', async () => {
    const e = await eng(); const id = A.leads[0]!.id;
    expect(await e.hasOpenHandoff(id)).toBe(false);
    const owner = await send('POST', `/threads/${id}/handler`, A.users.member, { handler: 'owner' });
    expect(owner.status).toBe(200);
    expect(owner.body.thread.handler).toBe('owner');
    expect(await e.hasOpenHandoff(id)).toBe(true);
    expect((await send('POST', `/threads/${id}/handler`, A.users.member, { handler: 'owner' })).status).toBe(200); // idempotent
    const back = await send('POST', `/threads/${id}/handler`, A.users.member, { handler: 'ai' });
    expect(back.body.thread.handler).toBe('ai');
    expect(await e.hasOpenHandoff(id)).toBe(false);
    expect((await send('POST', `/threads/${id}/handler`, A.users.member, { handler: 'robot' })).status).toBe(400);
    expect((await send('POST', `/threads/${id}/handler`, A.users.viewer, { handler: 'owner' })).status).toBe(403);
    const audit = JSON.stringify((await get('/audit-log', A.users.owner)).body);
    expect(audit).toContain('thread.handler');
  });

  it('an owner reply goes through the policy gate and adapter in dry-run (recorded, not sent)', async () => {
    const id = A.leads[0]!.id;
    expect((await send('POST', `/threads/${id}/messages`, A.users.viewer, { text: 'hi' })).status).toBe(403);
    expect((await send('POST', `/threads/${id}/messages`, A.users.member, { text: '   ' })).status).toBe(400);
    expect((await send('POST', `/threads/${id}/messages`, A.users.member, { text: 'x'.repeat(5001) })).status).toBe(400);
    // the default channel is the one they last wrote on (WhatsApp); our own message just went out there, so the spacing rule holds this one back
    const spaced = await send('POST', `/threads/${id}/messages`, A.users.member, { text: 'Too soon' });
    expect(spaced).toMatchObject({ status: 409, body: { error: 'not_sent', reason: 'whatsapp spacing between sends' } });
    const r = await send('POST', `/threads/${id}/messages`, A.users.member, { text: 'Happy to help, shall we talk tomorrow?', channel: 'email' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ recorded: true, channel: 'email' });
    const last = r.body.thread.messages.at(-1);
    expect(last).toMatchObject({ direction: 'out', by: 'owner', channel: 'email', text: 'Happy to help, shall we talk tomorrow?' });
    const ev = await w.app.db.query<any>(`SELECT payload FROM events WHERE workspace_id=$1 AND lead_id=$2 AND kind='message_sent' AND payload->>'by'='human'`, [A.wsId, id]);
    expect(ev[0].payload.dryRun).toBe(true);
    expect(JSON.stringify((await get('/audit-log', A.users.owner)).body)).not.toContain('Happy to help'); // audit stores lengths, never text
  });

  it('a held-back reply (policy gate) is reported, not sent', async () => {
    const dnc = A.leads[2]!.id;
    await (await eng()).markDnc(dnc, 'test');
    const r = await send('POST', `/threads/${dnc}/messages`, A.users.member, { text: 'hello', channel: 'email' });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('not_sent');
  });
});

describe('channels', () => {
  it('shows masked state and derived test-mode flags, never secrets', async () => {
    const r = await get('/channels');
    expect(r.status).toBe(200);
    expect(r.body.testMode).toBe(true);
    expect(r.body.channels.whatsapp).toMatchObject({ testMode: true, tokenSaved: true, status: 'not_connected' });
    expect(r.body.channels.voice).toMatchObject({ managed: true, testMode: true });
    expect(r.body.channels.email.testMode).toBe(true);
    expect(JSON.stringify(r.body)).not.toContain(A.settingSecret);
    expect((await send('POST', '/channels', A.users.owner, {})).status).toBe(405);
  });
});

describe('activity and home', () => {
  it('activity carries human "why" strings and pages by cursor', async () => {
    const r = await get('/activity');
    expect(r.status).toBe(200);
    const sent = r.body.events.find((e: any) => e.text.includes('Could not send a WhatsApp message'));
    expect(sent).toMatchObject({ why: 'Reason: intro.', result: "Not sent: WhatsApp isn't connected", channel: 'whatsapp' });
    const held = r.body.events.find((e: any) => e.result === 'Held back' && e.why.includes('calling hours'));
    expect(held.why).toBe('Not sent because outside calling hours.');
    const page = await get('/activity?limit=1');
    expect(page.body.events).toHaveLength(1);
    expect(page.body.next).toBeGreaterThan(0);
    expect((await get(`/activity?limit=1&before=${page.body.next}`)).body.events[0].id).not.toBe(page.body.events[0].id);
  });

  it('home stats, feed and yesterday summary have the web shapes', async () => {
    const s = (await get('/home/stats')).body;
    expect(s).toMatchObject({ contactedToday: expect.any(Number), repliesToday: expect.any(Number), meetingsThisWeek: expect.any(Number), spendTodayInr: expect.any(Number), waitingOnYou: expect.any(Number) });
    expect(s.contactedToday).toBeGreaterThanOrEqual(2);
    expect(s.repliesToday).toBeGreaterThanOrEqual(1);
    expect(s.meetingsThisWeek).toBeGreaterThanOrEqual(1);
    expect(s.waitingOnYou).toBeGreaterThanOrEqual(2); // open handoff + pending draft
    const f = (await get('/home/feed')).body.items;
    expect(f[0]).toMatchObject({ kind: 'needs_you', status: 'open' });
    expect(f.some((i: any) => i.approvalId === String(A.approvalId))).toBe(true);
    expect(f.some((i: any) => i.kind === 'activity')).toBe(true);
    expect((await get('/home/summary/yesterday')).body).toMatchObject({ label: 'Yesterday', headline: expect.any(String), detail: expect.any(String) });
    expect((await get('/home/nope')).status).toBe(404);
  });
});

describe('memory', () => {
  it('adds, lists and forgets; forgotten items are never returned', async () => {
    expect((await send('POST', '/memory', A.users.viewer, { text: 'nope' })).status).toBe(403);
    expect((await send('POST', '/memory', A.users.member, { text: '' })).status).toBe(400);
    expect((await send('POST', '/memory', A.users.member, { text: 'x', kind: 'secret' })).status).toBe(400);
    const add = await send('POST', '/memory', A.users.member, { text: 'We never call on Sundays', kind: 'preference' });
    expect(add.status).toBe(201);
    expect(add.body.item).toMatchObject({ kind: 'preference', group: 'preferences', text: 'We never call on Sundays', source: 'You added this' });
    // preferences are per person (migration 010): the member who added it sees it, a viewer does not; shared facts are visible to both
    expect((await get('/memory')).body.memory.map((m: any) => m.id)).not.toContain(add.body.item.id);
    const list = (await get('/memory', A.users.member)).body.memory;
    expect(list.map((m: any) => m.id)).toContain(add.body.item.id);
    expect(list.find((m: any) => m.id === A.memoryId).group).toBe('business');
    expect((await send('DELETE', `/memory/${add.body.item.id}`, A.users.viewer)).status).toBe(403);
    expect((await send('DELETE', `/memory/${add.body.item.id}`, A.users.member)).status).toBe(200);
    expect((await get('/memory', A.users.member)).body.memory.map((m: any) => m.id)).not.toContain(add.body.item.id);
    expect((await send('DELETE', `/memory/${add.body.item.id}`, A.users.member)).status).toBe(404); // already forgotten
    expect((await w.app.db.query<any>(`SELECT forgotten_at FROM memory_items WHERE workspace_id=$1 AND id=$2`, [A.wsId, add.body.item.id]))[0].forgotten_at).not.toBeNull();
  });
});

describe('pause', () => {
  it('admins pause and resume; members cannot; replies are refused while paused', async () => {
    expect((await get('/pause')).body).toEqual({ paused: false });
    expect((await send('POST', '/pause', A.users.member, { paused: true })).status).toBe(403);
    expect((await send('POST', '/pause', A.users.admin, { paused: 'yes' })).status).toBe(400);
    expect((await send('POST', '/pause', A.users.admin, { paused: true })).body).toEqual({ paused: true });
    expect((await get('/pause')).body.paused).toBe(true);
    expect((await w.app.db.query<any>(`SELECT paused FROM workspaces WHERE id=$1`, [A.wsId]))[0].paused).toBe(true);
    const blocked = await send('POST', `/threads/${A.leads[0]!.id}/messages`, A.users.member, { text: 'hello' });
    expect(blocked).toMatchObject({ status: 409, body: { error: 'paused' } });
    expect((await send('POST', '/pause', { bearer: A.keys.admin }, { paused: false })).body).toEqual({ paused: false });
    expect((await get('/pause')).body.paused).toBe(false);
  });
});

describe('auth edges', () => {
  it('requires a session or key, a CSRF token for cookie writes, and JSON bodies', async () => {
    expect((await w.call('GET', WS('/people'), null)).status).toBe(401);
    const noCsrf = await w.call('POST', WS('/memory'), { h: { cookie: A.users.member.h.cookie! } }, { text: 'x' });
    expect(noCsrf.status).toBe(403);
    const badType = await fetch(w.base + WS('/memory'), { method: 'POST', headers: { ...A.users.member.h, 'content-type': 'text/plain' }, body: 'text=x' });
    expect(badType.status).toBe(415);
    expect((await w.call('GET', WS('/people'), { bearer: A.keys.viewer })).status).toBe(200);
  });
});
