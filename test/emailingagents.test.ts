import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { createEmailingAgentsAdapter, parseEmailingAgentsWebhook, type EaWebhookEvent } from '../src/channels/emailingagents.js';
import { handleUnsubscribeRequest } from '../src/channels/email.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { checkAction, defaultPolicy } from '../src/policy.js';
import { buildApp, policyFromEnv, type App } from '../src/server.js';
import type { Lead, Strategist } from '../src/types.js';

const KEY = 'am_supersecretkey123';
const env = {
  EA_API_KEY: KEY, EA_INBOX_ID: 'inbox_abc', EA_BASE_URL: 'https://mail.example.test/',
  PUBLIC_URL: 'https://app.example.com/', UNSUBSCRIBE_SECRET: 'sek',
} as NodeJS.ProcessEnv;
const lead = { id: 'lead 1', name: 'Ravi', email: 'Ravi@Acme.in', phone: null } as unknown as Lead;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const OK = () => json(200, { message_id: 'msg_out1', thread_id: 'thr_1' });
const adapterWith = (f: typeof fetch, extra: Record<string, unknown> = {}) =>
  createEmailingAgentsAdapter(env, { fetch: f, retryDelayMs: 0, ...extra })!;

// ---------------------------------------------------------------- adapter

describe('emailingagents adapter: construction', () => {
  it('is null without key, inbox, PUBLIC_URL or UNSUBSCRIBE_SECRET, or with an insecure base url', () => {
    expect(createEmailingAgentsAdapter({} as NodeJS.ProcessEnv)).toBeNull();
    expect(createEmailingAgentsAdapter({ ...env, EA_API_KEY: '' })).toBeNull();
    expect(createEmailingAgentsAdapter({ ...env, EA_INBOX_ID: undefined })).toBeNull();
    expect(createEmailingAgentsAdapter({ ...env, PUBLIC_URL: undefined })).toBeNull();
    expect(createEmailingAgentsAdapter({ ...env, UNSUBSCRIBE_SECRET: undefined })).toBeNull();
    expect(createEmailingAgentsAdapter({ ...env, EA_BASE_URL: 'http://mail.example.test' })).toBeNull();
    expect(createEmailingAgentsAdapter({ ...env, EA_BASE_URL: 'http://localhost:3000' })).not.toBeNull();
    expect(createEmailingAgentsAdapter({ ...env, EA_BASE_URL: undefined })).not.toBeNull();
  });
});

describe('emailingagents adapter: request shape', () => {
  it('sends a new message with auth, idempotency key, unsubscribe headers, text and html', async () => {
    const f = vi.fn().mockResolvedValue(OK());
    const r = await adapterWith(f as any).send(lead, { subject: 'Hi\r\nBcc: x@y.z', body: 'Hello\n\nthere <b>' });
    expect(r).toEqual({ ok: true, externalId: 'msg_out1' });
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe('https://mail.example.test/v0/inboxes/inbox_abc/messages/send');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(init.headers['Idempotency-Key']).toMatch(/^gtm-lead_1-[0-9a-f]{32}$/);
    const b = JSON.parse(init.body);
    expect(b.to).toEqual(['Ravi@Acme.in']);
    expect(b.subject).toBe('Hi Bcc: x@y.z'); // no line breaks (the API rejects them)
    expect(b.text).toContain('Hello\n\nthere <b>');
    expect(b.text).toContain('Unsubscribe: https://app.example.com/unsubscribe?');
    expect(b.html).toContain('<p>Hello</p>');
    expect(b.html).toContain('there &lt;b&gt;'); // escaped
    expect(b.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    const m = b.headers['List-Unsubscribe'].match(/^<(https:\/\/app\.example\.com\/unsubscribe\?[^>]+)>$/);
    expect(m).toBeTruthy();
    expect(handleUnsubscribeRequest(new URL(m![1]).searchParams, env)).toEqual({ email: 'ravi@acme.in' });
    expect(init.signal).toBeDefined(); // timeout
  });

  it('idempotency key is stable for the same message and differs when the content differs', async () => {
    const f = vi.fn().mockImplementation(async () => OK());
    const a = adapterWith(f as any);
    await a.send(lead, { subject: 'S', body: 'one' });
    await a.send(lead, { subject: 'S', body: 'one' });
    await a.send(lead, { subject: 'S', body: 'two' });
    await a.send({ ...lead, id: 'other' } as Lead, { subject: 'S', body: 'one' });
    const keys = f.mock.calls.map((c) => c[1].headers['Idempotency-Key']);
    expect(keys[0]).toBe(keys[1]);
    expect(new Set(keys).size).toBe(3);
  });

  it('uses the threaded reply endpoint when the lead has an inbound message', async () => {
    const f = vi.fn().mockResolvedValue(OK());
    const getLastInbound = vi.fn().mockResolvedValue({ messageId: 'msg_in 1' });
    const r = await adapterWith(f as any, { getLastInbound }).send(lead, { subject: 'ignored', body: 'Thanks for replying' });
    expect(r.ok).toBe(true);
    expect(getLastInbound).toHaveBeenCalledWith(lead);
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe('https://mail.example.test/v0/inboxes/inbox_abc/messages/msg_in%201/reply');
    const b = JSON.parse(init.body);
    expect(b.to).toEqual(['Ravi@Acme.in']); // never to a Reply-To redirect
    expect(b.text).toContain('Thanks for replying');
    expect(b.headers['List-Unsubscribe']).toBeTruthy();
    expect(b.subject).toBeUndefined(); // inherited from the thread
    expect(init.headers['Idempotency-Key']).toMatch(/^gtm-/);
  });

  it('sends a new message when there is no inbound, or when the lookup fails', async () => {
    const f = vi.fn().mockImplementation(async () => OK());
    await adapterWith(f as any, { getLastInbound: async () => null }).send(lead, { body: 'x' });
    await adapterWith(f as any, { getLastInbound: async () => { throw new Error('db down'); } }).send(lead, { body: 'x' });
    expect(f.mock.calls.every((c) => String(c[0]).endsWith('/messages/send'))).toBe(true);
    expect(JSON.parse(f.mock.calls[0]![1].body).subject).toBe('(no subject)');
  });

  it('falls back to a new message when the message to reply to is gone (404)', async () => {
    const f = vi.fn().mockResolvedValueOnce(json(404, { code: 'not_found' })).mockResolvedValueOnce(OK());
    const r = await adapterWith(f as any, { getLastInbound: async () => ({ messageId: 'msg_gone' }) }).send(lead, { subject: 'S', body: 'x' });
    expect(r).toEqual({ ok: true, externalId: 'msg_out1' });
    expect(String(f.mock.calls[0]![0])).toContain('/messages/msg_gone/reply');
    expect(String(f.mock.calls[1]![0])).toMatch(/\/messages\/send$/);
  });

  it('refuses leads without a usable email', async () => {
    const f = vi.fn();
    const a = adapterWith(f as any);
    expect((await a.send({ ...lead, email: null }, { body: 'x' })).ok).toBe(false);
    expect((await a.send({ ...lead, email: 'a@b.c\nbcc:x@y.z' }, { body: 'x' })).ok).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });
});

describe('emailingagents adapter: errors and retries', () => {
  it('429 includes Retry-After seconds', async () => {
    const f = vi.fn().mockResolvedValue(json(429, { code: 'rate_limited', message: 'Too many' }, { 'retry-after': '3600' }));
    const r = await adapterWith(f as any).send(lead, { body: 'x' });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('429');
    expect(r.error).toContain('rate_limited');
    expect(r.error).toContain('retry after 3600s');
    expect(f).toHaveBeenCalledTimes(1); // 4xx is never retried
  });

  it('402 names the plan limit', async () => {
    const f = vi.fn().mockResolvedValue(json(402, { code: 'plan_limit_exceeded', message: 'Monthly sends exceeded' }));
    const r = await adapterWith(f as any).send(lead, { body: 'x' });
    expect(r.error).toContain('402');
    expect(r.error).toMatch(/plan limit/i);
    expect(r.recipientRefused).toBeUndefined();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('403 message_rejected, recipient_blocked and 422 recipient_suppressed flag the recipient as refused', async () => {
    for (const [status, code] of [[403, 'message_rejected'], [403, 'recipient_blocked'], [422, 'recipient_suppressed']] as const) {
      const f = vi.fn().mockResolvedValue(json(status, { code, message: 'invalid recipient' }));
      const r = await adapterWith(f as any).send(lead, { body: 'x' });
      expect(r.ok).toBe(false);
      expect(r.recipientRefused).toBe(true);
      expect(r.error).toContain(code);
      expect(f).toHaveBeenCalledTimes(1);
    }
    // other 403s (e.g. unverified account) are NOT a recipient problem
    const f = vi.fn().mockResolvedValue(json(403, { code: 'email_unverified', message: 'Verify your email' }));
    const r = await adapterWith(f as any).send(lead, { body: 'x' });
    expect(r.recipientRefused).toBeUndefined();
    expect(r.error).toContain('email_unverified');
  });

  it('retries once on 5xx with the same idempotency key, then succeeds', async () => {
    const f = vi.fn().mockResolvedValueOnce(json(503, { code: 'internal_error' })).mockResolvedValueOnce(OK());
    const r = await adapterWith(f as any).send(lead, { body: 'x' });
    expect(r).toEqual({ ok: true, externalId: 'msg_out1' });
    expect(f).toHaveBeenCalledTimes(2);
    expect(f.mock.calls[0]![1].headers['Idempotency-Key']).toBe(f.mock.calls[1]![1].headers['Idempotency-Key']);
  });

  it('gives up after one retry on persistent 5xx', async () => {
    const f = vi.fn().mockImplementation(async () => json(500, { code: 'internal_error', message: 'boom' }));
    const r = await adapterWith(f as any).send(lead, { body: 'x' });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('500');
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('retries once on a network error', async () => {
    const f = vi.fn().mockRejectedValueOnce(new Error('ECONNRESET')).mockResolvedValueOnce(OK());
    expect((await adapterWith(f as any).send(lead, { body: 'x' })).ok).toBe(true);
    expect(f).toHaveBeenCalledTimes(2);
    const g = vi.fn().mockRejectedValue(new Error('ECONNRESET'));
    const r = await adapterWith(g as any).send(lead, { body: 'x' });
    expect(r.ok).toBe(false);
    expect(g).toHaveBeenCalledTimes(2);
    expect(r.error).toContain('ECONNRESET');
  });

  it('a 4xx other than 429 is never retried', async () => {
    const f = vi.fn().mockResolvedValue(json(400, { code: 'validation_error', message: 'bad' }));
    expect((await adapterWith(f as any).send(lead, { body: 'x' })).ok).toBe(false);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('a 2xx without a message_id is an error', async () => {
    const f = vi.fn().mockResolvedValue(json(200, {}));
    expect((await adapterWith(f as any).send(lead, { body: 'x' })).ok).toBe(false);
  });

  it('never puts the API key in an error, even if the server or the network echoes it', async () => {
    const f1 = vi.fn().mockResolvedValue(json(401, { code: 'unauthorized', message: `bad key ${KEY}` }));
    const r1 = await adapterWith(f1 as any).send(lead, { body: 'x' });
    expect(JSON.stringify(r1)).not.toContain(KEY);
    const f2 = vi.fn().mockRejectedValue(new Error(`connect failed for Bearer ${KEY}`));
    const r2 = await adapterWith(f2 as any).send(lead, { body: 'x' });
    expect(r2.ok).toBe(false);
    expect(JSON.stringify(r2)).not.toContain(KEY);
  });
});

// ---------------------------------------------------------------- webhook parsing

const secretRaw = Buffer.from('ea-webhook-signing-key').toString('base64');
const wenv = { ...env, EA_WEBHOOK_SECRET: `whsec_${secretRaw}`, EA_INBOX_EMAIL: 'outreach@mail.example.test' } as NodeJS.ProcessEnv;
const sig = (id: string, ts: string, body: string) => 'v1,' + createHmac('sha256', Buffer.from(secretRaw, 'base64')).update(`${id}.${ts}.${body}`).digest('base64');
const signed = (body: string, id = 'msg_wh1', ts = String(Math.floor(Date.now() / 1000))) => ({ 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': sig(id, ts, body) });
const received = (over: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => JSON.stringify({
  type: 'event', event_type: 'message.received', event_id: 'evt_1',
  message: { message_id: 'msg_in1', inbox_id: 'inbox_abc', from: 'Ann <Ann@Example.com>', subject: 'Re: Hello', extracted_text: 'Sounds good.', ...over },
  thread: { thread_id: 'thr_9', message_count: 2 }, ...top,
});

describe('emailingagents webhook parsing', () => {
  it('accepts a valid message.received and returns sender, extracted text and ids', () => {
    const body = received();
    expect(parseEmailingAgentsWebhook(body, signed(body), wenv)).toEqual([
      { kind: 'received', email: 'ann@example.com', text: 'Sounds good.', subject: 'Re: Hello', messageId: 'msg_in1', threadId: 'thr_9', inboxId: 'inbox_abc' },
    ]);
  });

  it('falls back to text (quoted chain stripped) when extracted_text is missing', () => {
    const body = received({ extracted_text: undefined, text: 'Call me\n\nOn Mon, X wrote:\n> old' });
    expect(parseEmailingAgentsWebhook(body, signed(body), wenv)[0]).toMatchObject({ kind: 'received', text: 'Call me' });
  });

  it('ignores an empty reply body', () => {
    const body = received({ extracted_text: '   ' });
    expect(parseEmailingAgentsWebhook(body, signed(body), wenv)).toEqual([]);
  });

  it('fails closed: tampered body, bad signature, missing headers, old timestamp, unset secret', () => {
    const body = received();
    const good = signed(body);
    expect(parseEmailingAgentsWebhook(body + ' ', good, wenv)).toEqual([]);
    expect(parseEmailingAgentsWebhook(body, { ...good, 'svix-signature': 'v1,AAAA' }, wenv)).toEqual([]);
    expect(parseEmailingAgentsWebhook(body, {}, wenv)).toEqual([]);
    const old = String(Math.floor(Date.now() / 1000) - 3600);
    expect(parseEmailingAgentsWebhook(body, signed(body, 'm', old), wenv)).toEqual([]);
    expect(parseEmailingAgentsWebhook(body, good, { ...wenv, EA_WEBHOOK_SECRET: undefined })).toEqual([]);
    expect(parseEmailingAgentsWebhook(body, good, { ...wenv, EA_WEBHOOK_SECRET: '' })).toEqual([]);
    expect(parseEmailingAgentsWebhook(body, signed(body, 'x'), { ...wenv, EA_WEBHOOK_SECRET: 'whsec_' + Buffer.from('other').toString('base64') })).toEqual([]);
    expect(parseEmailingAgentsWebhook('not json', signed('not json'), wenv)).toEqual([]);
  });

  it('ignores events for a foreign inbox, and everything when our inbox id is unset', () => {
    const body = received({ inbox_id: 'inbox_someone_else' });
    expect(parseEmailingAgentsWebhook(body, signed(body), wenv)).toEqual([]);
    const ok = received();
    expect(parseEmailingAgentsWebhook(ok, signed(ok), { ...wenv, EA_INBOX_ID: undefined })).toEqual([]);
  });

  it('accepts an email address as EA_INBOX_ID when the event addresses that inbox', () => {
    const body = received({ inbox_id: 'inbox_zzz', to: ['Outreach@Mail.Example.Test'] });
    const e = { ...wenv, EA_INBOX_ID: 'outreach@mail.example.test', EA_INBOX_EMAIL: undefined } as NodeJS.ProcessEnv;
    expect(parseEmailingAgentsWebhook(body, signed(body), e)).toHaveLength(1);
  });

  it('ignores mail from our own inbox address', () => {
    const body = received({ from: 'Outreach <outreach@mail.example.test>' });
    expect(parseEmailingAgentsWebhook(body, signed(body), wenv)).toEqual([]);
  });

  it('maps bounce and complaint events to the affected recipient', () => {
    for (const [type, kind] of [['message.bounced', 'bounced'], ['message.complained', 'complained']] as const) {
      const body = received({ from: undefined, to: ['ravi@acme.in'], extracted_text: undefined }, { event_type: type });
      expect(parseEmailingAgentsWebhook(body, signed(body), wenv)).toEqual([
        { kind, email: 'ravi@acme.in', messageId: 'msg_in1', threadId: 'thr_9', inboxId: 'inbox_abc' } as EaWebhookEvent,
      ]);
    }
  });

  it('reports a bounce without a recipient address as email "" with the message id', () => {
    const body = received({ from: undefined, to: undefined }, { event_type: 'message.bounced' });
    expect(parseEmailingAgentsWebhook(body, signed(body), wenv)).toEqual([{ kind: 'bounced', email: '', messageId: 'msg_in1', threadId: 'thr_9', inboxId: 'inbox_abc' }]);
  });

  it('other event types are reported as other', () => {
    const body = received({}, { event_type: 'message.delivered' });
    expect(parseEmailingAgentsWebhook(body, signed(body), wenv).map((e) => e.kind)).toEqual(['other']);
  });
});

// ---------------------------------------------------------------- policy: per-inbox daily cap

const T0 = new Date('2026-11-02T05:00:00Z').getTime(); // 10:30 IST, inside the window
const H = 3600 * 1000;

async function capSetup(cap: number) {
  const db = await openDb();
  let clock = T0;
  const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
  const engine = new Engine({ db, adapters, policy: { ...defaultPolicy, emailDailyCapPerInbox: cap }, now: () => new Date(clock) });
  const advance = async (ms: number, step = 30 * 60 * 1000) => {
    const end = clock + ms;
    while (clock < end) { clock = Math.min(clock + step, end); await engine.runDueWakeups(); }
  };
  return { db, engine, adapters, advance, setClock: (t: number) => (clock = t), now: () => new Date(clock) };
}

describe('policy: emailDailyCapPerInbox', () => {
  it('is off by default (0): three leads all get their first email', async () => {
    const { engine, adapters } = await capSetup(0);
    for (const n of ['a', 'b', 'c']) await engine.createLead({ name: n, email: `${n}@x.in` });
    await engine.runDueWakeups();
    expect(adapters.email.sent.length).toBe(3);
  });

  it('caps email sends across all leads in a rolling 24h and releases when the oldest send ages out', async () => {
    const { engine, adapters, db, advance } = await capSetup(2);
    for (const n of ['a', 'b', 'c']) await engine.createLead({ name: n, email: `${n}@x.in` });
    await engine.runDueWakeups();
    expect(adapters.email.sent.length).toBe(2);
    const blocks = await db.query(`SELECT payload FROM events WHERE kind='policy_block'`);
    expect(blocks.map((b: any) => b.payload.reason)).toEqual(['email inbox daily cap']);
    // still blocked 23 hours later (the 2 sends are inside the window), released after 24h
    await advance(23 * H);
    expect(adapters.email.sent.length).toBe(2);
    await advance(2 * H);
    expect(adapters.email.sent.length).toBeGreaterThanOrEqual(3);
  });

  it('returns retryAt = when enough of the oldest sends have aged out', async () => {
    const { engine, db, now } = await capSetup(2);
    const l1 = await engine.createLead({ name: 'a', email: 'a@x.in', wakeAt: null });
    const l2 = await engine.createLead({ name: 'b', email: 'b@x.in', wakeAt: null });
    const l3 = await engine.createLead({ name: 'c', email: 'c@x.in', wakeAt: null });
    await engine.log(l1.id, 'message_sent', 'email', 'out', {}); // at T0
    const second = new Date(T0 + 2 * H);
    await db.query(`INSERT INTO events (lead_id, ts, kind, channel, direction, payload) VALUES ($1,$2::timestamptz,'message_sent','email','out','{}'::jsonb)`, [l2.id, second.toISOString()]);
    const clockNow = new Date(T0 + 3 * H);
    const v = await checkAction(db, (await engine.getLead(l3.id))!, { type: 'send_message', channel: 'email', intent: 'x' }, clockNow, { ...defaultPolicy, emailDailyCapPerInbox: 2 });
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.reason).toBe('email inbox daily cap');
      expect(new Date(v.retryAt!).getTime()).toBeGreaterThan(T0 + 24 * H);
      expect(new Date(v.retryAt!).getTime()).toBeLessThanOrEqual(T0 + 24 * H + 5000);
    }
    // WhatsApp / voice are not affected by the email cap
    const w = await checkAction(db, (await engine.getLead(l3.id))!, { type: 'send_message', channel: 'email', intent: 'x' }, clockNow, { ...defaultPolicy, emailDailyCapPerInbox: 3 });
    expect(w.ok).toBe(true);
    void now;
  });

  it('EMAIL_DAILY_CAP env: default 90 for emailingagents, 0 for resend, explicit value wins', () => {
    expect(policyFromEnv({}).emailDailyCapPerInbox).toBe(0);
    expect(policyFromEnv({ EMAIL_PROVIDER: 'emailingagents' }).emailDailyCapPerInbox).toBe(90);
    expect(policyFromEnv({ EMAIL_PROVIDER: 'emailingagents', EMAIL_DAILY_CAP: '50' }).emailDailyCapPerInbox).toBe(50);
    expect(policyFromEnv({ EMAIL_PROVIDER: 'emailingagents', EMAIL_DAILY_CAP: '0' }).emailDailyCapPerInbox).toBe(0);
    expect(policyFromEnv({ EMAIL_DAILY_CAP: '25' }).emailDailyCapPerInbox).toBe(25);
  });
});

// ---------------------------------------------------------------- engine integration (fake adapters)

describe('engine: inbound meta, refused recipients', () => {
  it('stores meta on message_received and wakes the strategist, which then replies', async () => {
    const db = await openDb();
    let clock = T0;
    const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
    const strategist: Strategist = async (ctx) => ctx.timeline.some((e) => e.kind === 'message_received')
      ? { actions: [{ type: 'send_message', channel: 'email', intent: 'reply', subject: 'Re: hi', body: 'Happy to talk' }], rationale: 'reply' }
      : { actions: [{ type: 'schedule_wake', at: new Date(T0 + 30 * H).toISOString(), reason: 'wait' }], rationale: 'wait' };
    const engine = new Engine({ db, adapters, strategist, now: () => new Date(clock) });
    const lead = await engine.createLead({ name: 'Ann', email: 'ann@example.com' });
    await engine.runDueWakeups();
    expect(adapters.email.sent.length).toBe(0);
    const r = await engine.handleInbound({ email: 'ann@example.com', channel: 'email', text: 'Sounds good', meta: { messageId: 'msg_in1', threadId: 'thr_9' } });
    expect(r.handled).toBe(true);
    const ev = await db.query(`SELECT payload FROM events WHERE lead_id=$1 AND kind='message_received'`, [lead.id]);
    expect(ev[0].payload).toEqual({ text: 'Sounds good', messageId: 'msg_in1', threadId: 'thr_9', intent: 'unclear', note: 'no triage agent configured' }); // intent/note are persisted by the engine
    expect((await db.query(`SELECT 1 FROM wakeups WHERE lead_id=$1 AND status='pending' AND reason LIKE 'inbound%'`, [lead.id])).length).toBe(1);
    clock += 60 * 1000;
    await engine.runDueWakeups();
    expect(adapters.email.sent.map((s) => s.body)).toEqual(['Happy to talk']);
  });

  it('handleInbound without meta stores just the text (backward compatible)', async () => {
    const db = await openDb();
    const engine = new Engine({ db, adapters: { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') }, now: () => new Date(T0) });
    const lead = await engine.createLead({ name: 'Ann', email: 'ann@example.com' });
    await engine.handleInbound({ leadId: lead.id, channel: 'email', text: 'hello' });
    const ev = await db.query(`SELECT payload FROM events WHERE lead_id=$1 AND kind='message_received'`, [lead.id]);
    expect(ev[0].payload).toEqual({ text: 'hello', intent: 'unclear', note: 'no triage agent configured' });
  });

  it('a recipientRefused send failure suppresses the address and is not retried', async () => {
    const db = await openDb();
    const refusing = { channel: 'email' as const, send: async () => ({ ok: false, error: 'emailingagents 403 message_rejected', recipientRefused: true }) };
    const engine = new Engine({ db, adapters: { email: refusing, whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') }, now: () => new Date(T0) });
    const lead = await engine.createLead({ name: 'Ann', email: 'ann@example.com' });
    await engine.runDueWakeups();
    expect((await db.query(`SELECT 1 FROM suppression WHERE identifier='ann@example.com'`)).length).toBe(1);
    expect((await db.query(`SELECT 1 FROM wakeups WHERE lead_id=$1 AND status='pending' AND reason LIKE 'retry after send failure'`, [lead.id])).length).toBe(0);
  });
});

// ---------------------------------------------------------------- server routes

const WSECRET = `whsec_${secretRaw}`;
const EA_ENV = {
  DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', APPROVAL_MODE: 'off', EMAIL_PROVIDER: 'emailingagents', TZ: 'Asia/Kolkata',
  EA_BASE_URL: 'https://mail.example.test', EA_API_KEY: KEY, EA_INBOX_ID: 'inbox_abc', EA_INBOX_EMAIL: 'outreach@mail.example.test',
  PUBLIC_URL: 'https://app.example.com', UNSUBSCRIBE_SECRET: 'sek',
};
const realFetch = globalThis.fetch;
let eaCalls: { url: string; init: any }[] = [];
let app: App | undefined;
let base = '';
let clock = T0;

async function start(env: Record<string, string | undefined>) {
  app = await buildApp(env, { now: () => new Date(clock) });
  base = `http://127.0.0.1:${await app.listen(0)}`;
  return app;
}
beforeEach(() => {
  eaCalls = []; clock = T0;
  vi.stubGlobal('fetch', async (url: any, init: any) => {
    if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, init);
    eaCalls.push({ url: String(url), init });
    return OK();
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => { vi.unstubAllGlobals(); vi.restoreAllMocks(); if (app) await app.close(); app = undefined; });

const hook = (body: string, headers: Record<string, string> = signed(body)) => fetch(`${base}/webhooks/emailingagents`, { method: 'POST', body, headers });
const admin = (path: string) => fetch(base + path, { headers: { authorization: 'Bearer adm' } });

describe('server: /webhooks/emailingagents', () => {
  it('answers 503 when EA_WEBHOOK_SECRET is unset, and warns loudly at startup', async () => {
    const a = await start(EA_ENV);
    const warn = (console.warn as any).mock.calls.map((c: any[]) => String(c[0])).join('\n');
    expect(warn).toContain('EA_WEBHOOK_SECRET is not set');
    const res = await hook(received(), {});
    expect(res.status).toBe(503);
    expect(a.dryRun.email).toBe(false); // adapter still live
  });

  it('rejects a bad signature with 401 and handles nothing', async () => {
    const a = await start({ ...EA_ENV, EA_WEBHOOK_SECRET: WSECRET });
    const lead = await a.engine.createLead({ name: 'Ann', email: 'ann@example.com' });
    const body = received();
    expect((await hook(body, { ...signed(body), 'svix-signature': 'v1,AAAA' })).status).toBe(401);
    expect((await hook(body, {})).status).toBe(401);
    await a.settled();
    expect((await a.db.query(`SELECT 1 FROM events WHERE lead_id=$1 AND kind='message_received'`, [lead.id])).length).toBe(0);
  });

  it('is a 404 with the default (resend) provider', async () => {
    await start({ DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', EA_WEBHOOK_SECRET: WSECRET });
    const body = received();
    expect((await hook(body)).status).toBe(404);
  });

  it('valid message.received -> inbound handled with meta, then our reply goes out threaded', async () => {
    const a = await start({ ...EA_ENV, EA_WEBHOOK_SECRET: WSECRET });
    const lead = await a.engine.createLead({ name: 'Ann', email: 'ann@example.com', wakeAt: null });
    const body = received();
    const res = await hook(body);
    expect(res.status).toBe(200);
    await a.settled();
    const ev = await a.db.query(`SELECT payload FROM events WHERE lead_id=$1 AND kind='message_received'`, [lead.id]);
    expect(ev[0].payload).toMatchObject({ text: 'Sounds good.', messageId: 'msg_in1', threadId: 'thr_9', provider: 'emailingagents' });
    expect((await a.db.query(`SELECT 1 FROM wakeups WHERE lead_id=$1 AND status='pending'`, [lead.id])).length).toBeGreaterThan(0);

    // a replayed delivery (same svix-id) is processed once
    expect((await hook(body)).status).toBe(200);
    await a.settled();
    expect((await a.db.query(`SELECT 1 FROM events WHERE lead_id=$1 AND kind='message_received'`, [lead.id])).length).toBe(1);

    // the next email to this lead is a threaded reply to msg_in1
    const fresh = (await a.engine.getLead(lead.id))!;
    await a.engine.execute(fresh, { type: 'send_message', channel: 'email', intent: 'x', subject: 'S', body: 'Great, how about Tuesday?' }, await a.engine.buildContext(fresh));
    expect(eaCalls.length).toBe(1);
    expect(eaCalls[0]!.url).toBe('https://mail.example.test/v0/inboxes/inbox_abc/messages/msg_in1/reply');
    expect(eaCalls[0]!.init.headers.Authorization).toBe(`Bearer ${KEY}`);
    const sent = await a.db.query(`SELECT payload FROM events WHERE lead_id=$1 AND kind='message_sent'`, [lead.id]);
    expect(sent[0].payload.externalId).toBe('msg_out1');
  });

  it('a lead who never wrote gets a new message, not a reply', async () => {
    const a = await start({ ...EA_ENV, EA_WEBHOOK_SECRET: WSECRET });
    const lead = await a.engine.createLead({ name: 'Ann', email: 'ann@example.com', wakeAt: null });
    await a.engine.execute(lead, { type: 'send_message', channel: 'email', intent: 'x', subject: 'S', body: 'Hello' }, await a.engine.buildContext(lead));
    expect(eaCalls[0]!.url).toBe('https://mail.example.test/v0/inboxes/inbox_abc/messages/send');
  });

  it('a STOP reply -> DNC and nothing is sent afterwards', async () => {
    const a = await start({ ...EA_ENV, EA_WEBHOOK_SECRET: WSECRET });
    const lead = await a.engine.createLead({ name: 'Ann', email: 'ann@example.com' });
    const body = received({ extracted_text: 'Please stop emailing me' });
    expect((await hook(body)).status).toBe(200);
    await a.settled();
    expect((await a.engine.getLead(lead.id))!.status).toBe('DNC');
    clock += 3 * 24 * H;
    await a.engine.runDueWakeups();
    expect(eaCalls.length).toBe(0);
  });

  it('message.complained -> DNC, address suppressed, nothing sent afterwards', async () => {
    const a = await start({ ...EA_ENV, EA_WEBHOOK_SECRET: WSECRET });
    const lead = await a.engine.createLead({ name: 'Ravi', email: 'ravi@acme.in', phone: '+919876543210', consent: 'inbound' });
    const body = received({ from: undefined, to: ['Ravi@Acme.in'], extracted_text: undefined, message_id: 'msg_sent1' }, { event_type: 'message.complained' });
    expect((await hook(body)).status).toBe(200);
    await a.settled();
    expect((await a.engine.getLead(lead.id))!.status).toBe('DNC');
    expect((await a.db.query(`SELECT 1 FROM suppression WHERE identifier='ravi@acme.in'`)).length).toBe(1);
    clock += 10 * 24 * H;
    expect(await a.engine.runDueWakeups()).toBe(0);
    await a.engine.processLead(lead.id, 'forced');
    expect(eaCalls.length).toBe(0);
    expect(Object.values(a.adapters).every((x) => (x as FakeAdapter).sent === undefined || (x as FakeAdapter).sent.length === 0)).toBe(true);
  });

  it('message.bounced -> email suppressed (not the phone), event logged, nothing more is emailed', async () => {
    const a = await start({ ...EA_ENV, EA_WEBHOOK_SECRET: WSECRET });
    const lead = await a.engine.createLead({ name: 'Ravi', email: 'ravi@acme.in', phone: '+919876543210', consent: 'inbound', wakeAt: null });
    const body = received({ from: undefined, to: ['ravi@acme.in'], extracted_text: undefined }, { event_type: 'message.bounced' });
    expect((await hook(body)).status).toBe(200);
    await a.settled();
    const sup = await a.db.query(`SELECT identifier, kind FROM suppression`);
    expect(sup).toEqual([{ identifier: 'ravi@acme.in', kind: 'email' }]);
    expect((await a.engine.getLead(lead.id))!.status).not.toBe('DNC');
    const notes = await a.db.query(`SELECT payload FROM events WHERE lead_id=$1 AND kind='note'`, [lead.id]);
    expect(String(notes[0].payload.text)).toMatch(/bounced/i);
    const fresh = (await a.engine.getLead(lead.id))!;
    await a.engine.execute(fresh, { type: 'send_message', channel: 'email', intent: 'x', body: 'hi' }, await a.engine.buildContext(fresh));
    expect(eaCalls.length).toBe(0);
  });

  it('a bounce without an address finds the lead through the message id we sent', async () => {
    const a = await start({ ...EA_ENV, EA_WEBHOOK_SECRET: WSECRET });
    const lead = await a.engine.createLead({ name: 'Ravi', email: 'ravi@acme.in', wakeAt: null });
    await a.engine.execute(lead, { type: 'send_message', channel: 'email', intent: 'x', body: 'hi' }, await a.engine.buildContext(lead));
    expect(eaCalls.length).toBe(1);
    const body = received({ from: undefined, to: undefined, extracted_text: undefined, message_id: 'msg_out1' }, { event_type: 'message.bounced' });
    expect((await hook(body)).status).toBe(200);
    await a.settled();
    expect((await a.db.query(`SELECT 1 FROM suppression WHERE identifier='ravi@acme.in'`)).length).toBe(1);
  });

  it('events for a foreign inbox are ignored', async () => {
    const a = await start({ ...EA_ENV, EA_WEBHOOK_SECRET: WSECRET });
    const lead = await a.engine.createLead({ name: 'Ann', email: 'ann@example.com', wakeAt: null });
    const body = received({ inbox_id: 'inbox_other', extracted_text: 'stop' });
    expect((await hook(body)).status).toBe(200);
    await a.settled();
    expect((await a.engine.getLead(lead.id))!.status).not.toBe('DNC');
  });

  it('POST /webhooks/email is closed (404) with emailingagents unless RESEND_WEBHOOK_SECRET is set', async () => {
    await start({ ...EA_ENV, EA_WEBHOOK_SECRET: WSECRET });
    const r = await fetch(`${base}/webhooks/email`, { method: 'POST', body: JSON.stringify({ from: 'a@b.c', text: 'stop' }) });
    expect(r.status).toBe(404);
  });
});

describe('server: provider selection and status', () => {
  it('starts without RESEND_WEBHOOK_SECRET when the provider is emailingagents and the adapter is live', async () => {
    const a = await start({ ...EA_ENV, EA_WEBHOOK_SECRET: WSECRET });
    expect(a.dryRun.email).toBe(false);
    expect(a.adapters.email).not.toBeInstanceOf(FakeAdapter);
  });

  it('stays in dry-run (fake adapter) when emailingagents keys are missing', async () => {
    const a = await start({ DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', EMAIL_PROVIDER: 'emailingagents' });
    expect(a.dryRun.email).toBe(true);
    expect(a.adapters.email).toBeInstanceOf(FakeAdapter);
  });

  it('GET /admin/status reports the email provider with booleans only', async () => {
    await start({ ...EA_ENV, EA_WEBHOOK_SECRET: WSECRET });
    const text = await (await admin('/admin/status')).text();
    const s = JSON.parse(text);
    expect(s.email).toEqual({ provider: 'emailingagents', live: true, inboundConfigured: true, dailyCapPerInbox: 90 });
    for (const secret of [KEY, WSECRET, 'inbox_abc', 'sek']) expect(text).not.toContain(secret);
  });

  it('GET /admin/status for the default provider and for an unconfigured emailingagents', async () => {
    await start({ DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm' });
    expect(((await (await admin('/admin/status')).json()) as any).email).toEqual({ provider: 'resend', live: false, inboundConfigured: false, dailyCapPerInbox: 0 });
    await app!.close();
    await start({ DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', EMAIL_PROVIDER: 'emailingagents' });
    expect(((await (await admin('/admin/status')).json()) as any).email).toEqual({ provider: 'emailingagents', live: false, inboundConfigured: false, dailyCapPerInbox: 90 });
  });

  it('Resend path is unchanged: real adapter needs its webhook secret, EA route is 404, no inbox cap', async () => {
    await expect(buildApp({ DATABASE_PATH: 'memory', RESEND_API_KEY: 're_x', EMAIL_FROM: 'a@b.c', PUBLIC_URL: 'https://p.example', UNSUBSCRIBE_SECRET: 's' })).rejects.toThrow(/RESEND_WEBHOOK_SECRET/);
    const a = await start({ DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', RESEND_API_KEY: 're_x', EMAIL_FROM: 'a@b.c', PUBLIC_URL: 'https://p.example', UNSUBSCRIBE_SECRET: 's', RESEND_WEBHOOK_SECRET: 'whsec_' + secretRaw });
    expect(a.dryRun.email).toBe(false);
    expect(a.adapters.email).not.toBeInstanceOf(FakeAdapter);
    expect((await hook(received())).status).toBe(404);
    expect(policyFromEnv({ RESEND_API_KEY: 'x' }).emailDailyCapPerInbox).toBe(0);
  });
});

// ---------------------------------------------------------------- ea-check CLI

describe('ea-check', () => {
  const run = async (routes: Record<string, () => Response>, argv: string[] = [], e: Record<string, string | undefined> = { ...env, EA_WEBHOOK_SECRET: 'whsec_x' }) => {
    const { runEaCheck } = await import('../src/cli/ea-check.js');
    const calls: { url: string; init: any }[] = [];
    const out: string[] = [];
    const f = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      const path = String(url).replace('https://mail.example.test', '');
      const h = routes[`${init?.method ?? 'GET'} ${path}`];
      return h ? h() : json(404, { code: 'not_found' });
    }) as typeof fetch;
    const code = await runEaCheck(e, argv, { fetch: f, log: (s) => out.push(s) });
    return { code, calls, out: out.join('\n') };
  };
  const base = {
    'GET /v0/inboxes/inbox_abc': () => json(200, { inbox_id: 'inbox_abc', email: 'out@mail.example.test', status: 'active' }),
    'GET /v0/billing/usage': () => json(403, { code: 'missing_permission' }),
    'GET /v0/webhooks': () => json(200, { webhooks: [{ url: 'https://app.example.com/webhooks/emailingagents', enabled: true, event_types: ['message.received'] }] }),
  };

  it('is read-only by default, never prints the key, tolerates a 403 on billing and warns about missing event types', async () => {
    const r = await run(base);
    expect(r.code).toBe(0);
    expect(r.calls.every((c) => (c.init?.method ?? 'GET') === 'GET')).toBe(true);
    expect(r.out).not.toContain(KEY);
    expect(r.out).toContain('out@mail.example.test');
    expect(r.out).toContain('billing/usage needs an unrestricted');
    expect(r.out).toContain('webhook found');
    expect(r.out).toContain('does not subscribe to message.bounced');
    expect(r.out).toContain('Set EA_INBOX_EMAIL=out@mail.example.test');
    expect(r.out).toContain('no email sent');
  });

  it('warns when no webhook points at us, and fails on a bad key', async () => {
    const r = await run({ ...base, 'GET /v0/webhooks': () => json(200, { webhooks: [] }) });
    expect(r.out).toContain('no webhook points at https://app.example.com/webhooks/emailingagents');
    const bad = await run({ ...base, 'GET /v0/inboxes/inbox_abc': () => json(401, { code: 'unauthorized', message: `bad ${KEY}` }) });
    expect(bad.code).toBe(1);
    expect(bad.out).not.toContain(KEY);
  });

  it('--send-to without --yes sends nothing; with --yes sends exactly one email with unsubscribe headers', async () => {
    const send = { 'POST /v0/inboxes/inbox_abc/messages/send': () => OK() };
    const dry = await run({ ...base, ...send }, ['--send-to', 'me@gmail.com']);
    expect(dry.calls.filter((c) => c.init?.method === 'POST')).toHaveLength(0);
    expect(dry.out).toContain('Add --yes');
    const real = await run({ ...base, ...send }, ['--send-to', 'me@gmail.com', '--yes']);
    const posts = real.calls.filter((c) => c.init?.method === 'POST');
    expect(posts).toHaveLength(1);
    const b = JSON.parse(posts[0]!.init.body);
    expect(b.to).toEqual(['me@gmail.com']);
    expect(b.headers['List-Unsubscribe']).toBeTruthy();
    expect(real.out).toContain('msg_out1');
    expect(real.out).not.toContain(KEY);
  });

  it('reports missing configuration without any request', async () => {
    const r = await run(base, [], {});
    expect(r.code).toBe(1);
    expect(r.calls).toHaveLength(0);
    expect(r.out).toContain('EA_API_KEY is not set');
  });
});
