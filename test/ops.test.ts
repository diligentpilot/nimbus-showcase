import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { buildApp, type App } from '../src/server.js';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { buildReport } from '../src/ops/analytics.js';
import { handleTelegramUpdate } from '../src/ops/telegram.js';
import { FakeAdapter } from '../src/channels/fake.js';

const ENV = {
  DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', APPROVAL_MODE: 'off',
  WHATSAPP_APP_SECRET: 'wa-secret', WHATSAPP_VERIFY_TOKEN: 'vt',
  CALCOM_WEBHOOK_SECRET: 'cal-secret', UNSUBSCRIBE_SECRET: 'unsub', BOLNA_WEBHOOK_SECRET: 'bol',
  ALLOW_COLD_WHATSAPP: 'true',
};

let app: App;
let base: string;
const sign = (body: string, secret: string, prefix = '') => prefix + createHmac('sha256', secret).update(body).digest('hex');
const waBody = (from: string, text: string) =>
  JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from, type: 'text', text: { body: text } }] } }] }] });

beforeEach(async () => {
  app = await buildApp(ENV);
  base = `http://127.0.0.1:${await app.listen(0)}`;
});
afterEach(async () => { await app.close(); });

const admin = (path: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { authorization: 'Bearer adm', ...(init.headers as any) } });

describe('webhooks', () => {
  it('whatsapp challenge works and bad token is rejected', async () => {
    const ok = await fetch(`${base}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=123`);
    expect(await ok.text()).toBe('123');
    const bad = await fetch(`${base}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=no&hub.challenge=123`);
    expect(bad.status).toBe(403);
  });

  it('WhatsApp STOP -> DNC, wakeups cancelled, nothing further is sent', async () => {
    const lead = await app.engine.createLead({ name: 'Asha', phone: '+919876543210', email: 'a@x.in', consent: 'inbound' });
    const body = waBody('919876543210', 'STOP');
    const res = await fetch(`${base}/webhooks/whatsapp`, { method: 'POST', body, headers: { 'x-hub-signature-256': sign(body, 'wa-secret', 'sha256=') } });
    expect(res.status).toBe(200);
    await app.settled();
    expect((await app.engine.getLead(lead.id))!.status).toBe('DNC');
    expect(await app.engine.runDueWakeups()).toBe(0);
    const sentBefore = Object.values(app.adapters).map((a) => (a as FakeAdapter).sent.length);
    await app.engine.processLead(lead.id, 'forced');
    expect(Object.values(app.adapters).map((a) => (a as FakeAdapter).sent.length)).toEqual(sentBefore);
    expect((await app.db.query(`SELECT 1 FROM suppression WHERE identifier='+919876543210'`)).length).toBe(1);
  });

  it('whatsapp with a bad signature does nothing but still returns 200', async () => {
    const lead = await app.engine.createLead({ name: 'B', phone: '+919876543211', consent: 'inbound' });
    const body = waBody('919876543211', 'STOP');
    const res = await fetch(`${base}/webhooks/whatsapp`, { method: 'POST', body, headers: { 'x-hub-signature-256': 'sha256=deadbeef' } });
    expect(res.status).toBe(200);
    await app.settled();
    expect((await app.engine.getLead(lead.id))!.status).not.toBe('DNC');
  });

  it('Cal.com booking marks BOOKED; bad signature is rejected; ping ignored', async () => {
    const lead = await app.engine.createLead({ name: 'Cal', email: 'cal@x.in', consent: 'inbound' });
    const body = JSON.stringify({ triggerEvent: 'BOOKING_CREATED', payload: { startTime: '2026-11-05T10:00:00Z', uid: 'u1', attendees: [{ email: 'Cal@x.in', name: 'Cal' }] } });
    const bad = await fetch(`${base}/webhooks/calcom`, { method: 'POST', body, headers: { 'x-cal-signature-256': 'nope' } });
    expect(bad.status).toBe(401);
    const ok = await fetch(`${base}/webhooks/calcom`, { method: 'POST', body, headers: { 'x-cal-signature-256': sign(body, 'cal-secret') } });
    expect(await ok.json()).toMatchObject({ matched: true, leadId: lead.id });
    expect((await app.engine.getLead(lead.id))!.status).toBe('BOOKED');
    expect((await app.db.query('SELECT * FROM bookings WHERE lead_id=$1', [lead.id])).length).toBe(1);
    const ping = JSON.stringify({ triggerEvent: 'PING', payload: {} });
    const p = await fetch(`${base}/webhooks/calcom`, { method: 'POST', body: ping, headers: { 'x-cal-signature-256': sign(ping, 'cal-secret') } });
    expect(p.status).toBe(200);
  });

  it('signed unsubscribe link suppresses and marks DNC (GET and POST)', async () => {
    const lead = await app.engine.createLead({ name: 'U', email: 'u@x.in', consent: 'inbound' });
    const s = createHmac('sha256', 'unsub').update('u@x.in').digest('base64url');
    const bad = await fetch(`${base}/unsubscribe?e=u@x.in&s=wrong`);
    expect(bad.status).toBe(400);
    const r = await fetch(`${base}/unsubscribe?e=u@x.in&s=${s}`, { method: 'POST', body: 'List-Unsubscribe=One-Click' });
    expect(r.status).toBe(200);
    expect((await app.engine.getLead(lead.id))!.status).toBe('DNC');
    expect((await app.db.query(`SELECT 1 FROM suppression WHERE identifier='u@x.in'`)).length).toBe(1);
  });

  it('voice tools need the secret and mark DNC / BOOKED', async () => {
    const lead = await app.engine.createLead({ name: 'V', phone: '+919876543212', consent: 'inbound' });
    const post = (p: string, b: unknown) => fetch(base + p, { method: 'POST', body: JSON.stringify(b) });
    expect((await post('/voice-tools/trigger_dnc', { lead_id: lead.id })).status).toBe(401);
    expect((await post('/voice-tools/bol/book_slot', { lead_id: lead.id, booked_at: '2026-11-05T15:00:00+05:30' })).status).toBe(200);
    expect((await app.engine.getLead(lead.id))!.status).toBe('BOOKED');
    const l2 = await app.engine.createLead({ name: 'W', phone: '+919876543213', consent: 'inbound' });
    expect((await post('/voice-tools/bol/trigger_dnc', { lead_id: l2.id })).status).toBe(200);
    expect((await app.engine.getLead(l2.id))!.status).toBe('DNC');
  });
});

describe('admin', () => {
  it('rejects missing and wrong bearer tokens', async () => {
    for (const p of ['/admin/leads', '/admin/approvals', '/admin/report', '/admin/leads/x']) {
      expect((await fetch(base + p)).status).toBe(401);
      expect((await fetch(base + p, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    }
    expect((await fetch(base + '/admin/leads/import', { method: 'POST', body: 'name,email\nA,a@b.in' })).status).toBe(401);
    expect((await fetch(base + '/health')).status).toBe(200);
  });

  it('imports CSV, lists leads, shows a timeline and a report', async () => {
    const r = await admin('/admin/leads/import?consent=inbound', { method: 'POST', body: 'name,email,phone\nAsha,asha@x.in,9876543210\nAsha,asha@x.in,' });
    const sum: any = await r.json();
    expect(sum.imported).toBe(1);
    expect(sum.skipped).toHaveLength(1);
    const list: any = await (await admin('/admin/leads')).json();
    expect(list.leads).toHaveLength(1);
    const detail: any = await (await admin(`/admin/leads/${list.leads[0].id}`)).json();
    expect(detail.timeline[0].kind).toBe('lead_created');
    expect((await admin('/admin/leads/nope')).status).toBe(404);
    const rep: any = await (await admin('/admin/report')).json();
    expect(rep.funnel.leads).toBe(1);
  });

  it('approvals can be listed, edited-approved and rejected', async () => {
    await app.close();
    app = await buildApp({ ...ENV, APPROVAL_MODE: 'all' }, { now: () => new Date('2026-11-02T05:00:00Z') });
    base = `http://127.0.0.1:${await app.listen(0)}`;
    const lead = await app.engine.createLead({ name: 'Ap', email: 'ap@x.in', consent: 'inbound' });
    await app.engine.runDueWakeups();
    const list: any = await (await admin('/admin/approvals')).json();
    expect(list.approvals.length).toBeGreaterThan(0);
    const id = list.approvals[0].id;
    const ok: any = await (await admin(`/admin/approvals/${id}/approve`, { method: 'POST', body: JSON.stringify({ body: 'edited text' }) })).json();
    expect(ok.ok).toBe(true);
    expect((app.adapters.email as FakeAdapter).sent[0]!.body).toBe('edited text');
    expect(((await (await admin(`/admin/approvals/${id}/reject`, { method: 'POST' })).json()) as any).ok).toBe(false);
    expect(lead.id).toBeTruthy();
  });
});

describe('telegram', () => {
  it('ignores other chats, handles buttons and /edit', async () => {
    const db = await openDb();
    const fake = new FakeAdapter('email');
    const engine = new Engine({ db, adapters: { email: fake }, approval: 'all', now: () => new Date('2026-11-02T05:00:00Z') });
    const sent: string[] = [];
    const tg: any = { chatId: '42', sendMessage: async (t: string) => { sent.push(t); }, answerCallback: async () => {}, clearButtons: async () => {} };
    await engine.createLead({ name: 'T', email: 't@x.in', consent: 'inbound' });
    await engine.runDueWakeups();
    const [a] = await db.query('SELECT id FROM approvals WHERE status=$1', ['pending']);
    await handleTelegramUpdate({ callback_query: { id: 'c', data: `approve:${a.id}`, message: { chat: { id: 999 }, message_id: 1 } } }, engine, tg);
    expect(fake.sent).toHaveLength(0);
    await handleTelegramUpdate({ message: { chat: { id: 42 }, text: `/edit ${a.id} hello there` } }, engine, tg);
    expect(fake.sent[0]!.body).toBe('hello there');
  });
});

describe('analytics', () => {
  it('computes funnel, channels, steps, hours, cost on a seeded DB', async () => {
    const db = await openDb();
    const engine = new Engine({ db, adapters: {} });
    const ids: string[] = [];
    for (const n of ['a', 'b', 'c', 'd']) ids.push((await engine.createLead({ name: n, email: `${n}@x.in`, phone: `+9198765432${ids.length}0`, consent: 'inbound' })).id);
    const ev = (lead: string, ts: string, kind: string, channel: string | null, payload: object = {}) =>
      db.query(`INSERT INTO events (lead_id, ts, kind, channel, direction, payload) VALUES ($1,$2::timestamptz,$3,$4,'system',$5::jsonb)`, [lead, ts, kind, channel, JSON.stringify(payload)]);
    // a: email, reply at 10:30 IST (05:00Z), interested -> booked
    await ev(ids[0]!, '2026-11-02T04:00:00Z', 'message_sent', 'email');
    await ev(ids[0]!, '2026-11-02T05:00:00Z', 'message_received', 'email', { text: 'sure' });
    await ev(ids[0]!, '2026-11-02T05:01:00Z', 'wake', null, { trigger: 'inbound interested' });
    await engine.markBooked(ids[0]!, null, 'calcom');
    // b: email then whatsapp, then STOP
    await ev(ids[1]!, '2026-11-02T04:00:00Z', 'message_sent', 'email');
    await ev(ids[1]!, '2026-11-03T04:00:00Z', 'message_sent', 'whatsapp');
    await ev(ids[1]!, '2026-11-03T06:00:00Z', 'message_received', 'whatsapp', { text: 'stop' });
    await engine.markDnc(ids[1]!, 'stop');
    // c: answered 120s call + unanswered call, errors and blocks
    await ev(ids[2]!, '2026-11-02T04:00:00Z', 'call_placed', 'voice');
    await ev(ids[2]!, '2026-11-02T04:05:00Z', 'call_ended', 'voice', { answered: true, durationSec: 120 });
    await ev(ids[2]!, '2026-11-02T08:00:00Z', 'call_placed', 'voice');
    await ev(ids[2]!, '2026-11-02T08:01:00Z', 'call_ended', 'voice', { answered: false, durationSec: 0 });
    await ev(ids[2]!, '2026-11-02T09:00:00Z', 'error', 'email', { error: 'x' });
    await ev(ids[2]!, '2026-11-02T09:00:00Z', 'policy_block', 'email', { reason: 'daily touch cap' });

    const r = await buildReport(db, { COST_EMAIL: '1', COST_WHATSAPP: '2', COST_VOICE_PER_MIN: '10', TZ: 'Asia/Kolkata' });
    expect(r.funnel).toMatchObject({ leads: 4, contacted: 3, replied: 3, interested: 1, booked: 1, dnc: 1 });
    expect(r.channels.email).toMatchObject({ sends: 2, replies: 1 });
    expect(r.channels.whatsapp).toMatchObject({ sends: 1, replies: 1 });
    expect(r.channels.voice).toMatchObject({ callsPlaced: 2, callsEnded: 2, answeredCalls: 1, callMinutes: 2 });
    expect(r.steps.find((s) => s.channel === 'email' && s.step === 1)).toMatchObject({ sent: 2, replied: 1 });
    expect(r.steps.find((s) => s.channel === 'voice' && s.step === 1)).toMatchObject({ sent: 1, replied: 1 });
    expect(r.steps.find((s) => s.channel === 'voice' && s.step === 2)).toMatchObject({ sent: 1, replied: 0 });
    expect(r.repliesByHour[10]!.replies).toBe(1); // 05:00Z
    expect(r.repliesByHour[11]!.replies).toBe(1); // 06:00Z 11:30 IST
    expect(r.meetings.total).toBe(1);
    expect(r.dncRate).toBeCloseTo(1 / 3, 3);
    expect(r.errors).toBe(1);
    expect(r.policyBlocks).toBe(1);
    expect(r.cost).toMatchObject({ email: 2, whatsapp: 2, voice: 20, total: 24, perMeeting: 24 });
  });
});
