import { describe, it, expect, vi, afterEach } from 'vitest';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { scoped } from '../src/tenancy/scope.js';
import { sendOnce } from '../src/messaging/outbox.js';
import { DEFAULT_SCHEDULE, normalizeSteps } from '../src/agents/model.js';
import { insertAgent } from '../src/agents/store.js';
import { runAgents } from '../src/agents/runner.js';
import { createEmailAdapter } from '../src/channels/email.js';
import { createWhatsappAdapter } from '../src/channels/whatsapp.js';
import { createEmailingAgentsAdapter } from '../src/channels/emailingagents.js';
import type { ChannelAdapter, Lead, SendResult } from '../src/types.js';

const T0 = new Date('2026-11-02T05:00:00Z').getTime(); // 10:30 IST

async function setup(opts: { workspaceId?: string } = {}) {
  const db = await openDb();
  if (opts.workspaceId && opts.workspaceId !== 'default') {
    await db.query(
      `INSERT INTO workspaces (id, name, slug) VALUES ($1, $1, $1) ON CONFLICT (id) DO NOTHING`,
      [opts.workspaceId],
    );
  }
  let clock = T0;
  const adapters = {
    email: new FakeAdapter('email'),
    whatsapp: new FakeAdapter('whatsapp'),
    voice: new FakeAdapter('voice'),
  };
  const engine = new Engine({ db, workspaceId: opts.workspaceId, adapters, now: () => new Date(clock) });
  const lead = await engine.createLead({
    name: 'Asha',
    email: 'asha@example.com',
    phone: '+919000000001',
    consent: 'inbound',
  });
  return { db, engine, adapters, lead, setClock: (t: number) => { clock = t; }, now: () => new Date(clock) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Task 4: sendOnce & outbox', () => {
  it('calls the adapter once for the same key', async () => {
    const { engine, adapters, lead, now } = await setup();
    const r1 = await sendOnce(engine.sdb, {
      key: 'k-once',
      lead,
      channel: 'email',
      draft: { subject: 'Hi', body: 'Hello' },
      adapter: adapters.email,
      now: now(),
    });
    const r2 = await sendOnce(engine.sdb, {
      key: 'k-once',
      lead,
      channel: 'email',
      draft: { subject: 'Hi', body: 'Hello' },
      adapter: adapters.email,
      now: now(),
    });
    expect(r1).toMatchObject({ kind: 'sent', replayed: false });
    expect(r2).toMatchObject({ kind: 'sent', replayed: true });
    expect(adapters.email.sent).toHaveLength(1);
  });

  it('allows retry after a definite failure', async () => {
    const { engine, lead, now } = await setup();
    let calls = 0;
    const adapter: ChannelAdapter = {
      channel: 'email',
      async send(): Promise<SendResult> {
        calls++;
        if (calls === 1) return { ok: false, error: 'temporary 429' };
        return { ok: true, externalId: 'ext-2' };
      },
    };
    const r1 = await sendOnce(engine.sdb, { key: 'k-retry', lead, channel: 'email', draft: { body: 'Hi' }, adapter, now: now() });
    const r2 = await sendOnce(engine.sdb, { key: 'k-retry', lead, channel: 'email', draft: { body: 'Hi' }, adapter, now: now() });
    expect(r1.kind).toBe('failed');
    expect(r2).toMatchObject({ kind: 'sent', externalId: 'ext-2', replayed: false });
    expect(calls).toBe(2);
  });

  it('never resends after an uncertain result and asks the owner once', async () => {
    const db = await openDb();
    let calls = 0;
    const uncertainEmail: ChannelAdapter = {
      channel: 'email',
      async send(): Promise<SendResult> {
        calls++;
        return { ok: false, error: 'network timeout', uncertain: true };
      },
    };
    const engine = new Engine({
      db,
      adapters: { email: uncertainEmail, whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') },
      now: () => new Date(T0),
    });
    const lead = await engine.createLead({ name: 'Asha', email: 'asha@example.com', consent: 'inbound' });
    const action = { type: 'send_message' as const, channel: 'email' as const, intent: 'intro', subject: 'Hi', body: 'Hello' };

    const o1 = await engine.agentSend(lead, action, { forceApproval: false, useWriter: false, extra: {}, sendKey: 'k-unc' });
    const o2 = await engine.agentSend(lead, action, { forceApproval: false, useWriter: false, extra: {}, sendKey: 'k-unc' });
    expect(o1.result).toBe('unknown');
    expect(o2.result).toBe('unknown');
    expect(calls).toBe(1);

    const handoffs = await engine.sdb.query(`SELECT * FROM handoffs WHERE workspace_id=$WS AND lead_id=$1 AND status='open'`, [lead.id]);
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0].summary).toContain('We are not sure this message was sent. We have not sent it again. Please check, and send it yourself if needed.');
  });

  it('treats a stale sending row as unknown', async () => {
    const { engine, adapters, lead, now } = await setup();
    const sixMinAgo = new Date(T0 - 6 * 60_000).toISOString();
    await engine.sdb.query(
      `INSERT INTO outbound_messages (workspace_id, send_key, lead_id, channel, state, created_at, updated_at)
       VALUES ($WS, 'k-stale', $1, 'email', 'sending', $2::timestamptz, $2::timestamptz)`,
      [lead.id, sixMinAgo],
    );
    const r = await sendOnce(engine.sdb, { key: 'k-stale', lead, channel: 'email', draft: { body: 'Hi' }, adapter: adapters.email, now: now() });
    expect(r.kind).toBe('unknown');
    expect(adapters.email.sent).toHaveLength(0);
  });

  it('treats a fresh sending row as busy', async () => {
    const { engine, adapters, lead, now } = await setup();
    const oneMinAgo = new Date(T0 - 60_000).toISOString();
    await engine.sdb.query(
      `INSERT INTO outbound_messages (workspace_id, send_key, lead_id, channel, state, created_at, updated_at)
       VALUES ($WS, 'k-busy', $1, 'email', 'sending', $2::timestamptz, $2::timestamptz)`,
      [lead.id, oneMinAgo],
    );
    const r = await sendOnce(engine.sdb, { key: 'k-busy', lead, channel: 'email', draft: { body: 'Hi' }, adapter: adapters.email, now: now() });
    expect(r.kind).toBe('busy');
    expect(adapters.email.sent).toHaveLength(0);
  });

  it('restart after send but before logging logs once and does not resend', async () => {
    const { engine, adapters, lead } = await setup({ workspaceId: 'ws_crash' });
    await engine.sdb.query(
      `INSERT INTO outbound_messages (workspace_id, send_key, lead_id, channel, state, external_id, draft)
       VALUES ($WS, 'k-crash', $1, 'email', 'sent', 'ext-99', '{"subject":"Hi","body":"Hello"}'::jsonb)`,
      [lead.id],
    );
    const action = { type: 'send_message' as const, channel: 'email' as const, intent: 'intro', subject: 'Hi', body: 'Hello' };
    const o1 = await engine.agentSend(lead, action, { forceApproval: false, useWriter: false, extra: {}, sendKey: 'k-crash' });
    const o2 = await engine.agentSend(lead, action, { forceApproval: false, useWriter: false, extra: {}, sendKey: 'k-crash' });
    expect(o1.result).toBe('sent');
    expect(o2.result).toBe('sent');
    expect(adapters.email.sent).toHaveLength(0);
    const evs = await engine.sdb.query(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_sent'`, [lead.id]);
    expect(evs).toHaveLength(1);
  });

  it('an agent step with an unconfirmed send advances and waits on the handoff', async () => {
    const db = await openDb();
    await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_ag', 'WS AG', 'ws-ag') ON CONFLICT (id) DO NOTHING`);
    let calls = 0;
    const uncertainEmail: ChannelAdapter = {
      channel: 'email',
      async send(): Promise<SendResult> {
        calls++;
        return { ok: false, error: 'timeout', uncertain: true };
      },
    };
    let clock = T0;
    const engine = new Engine({
      db,
      workspaceId: 'ws_ag',
      adapters: { email: uncertainEmail, whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') },
      now: () => new Date(clock),
    });
    const lead = await engine.createLead({ name: 'Asha', email: 'asha@example.com', consent: 'owner_provided' });
    const st = normalizeSteps([
      { kind: 'email', text: 'Hello 1' },
      { kind: 'email', text: 'Hello 2', timing: '1 hour' },
    ]);
    if (!st.ok) throw new Error(st.error);
    await insertAgent(engine.sdb, {
      id: 'ag_unc',
      name: 'Outreach',
      template: 'custom',
      status: 'running',
      autonomy: 'acts_alone',
      goal: 'custom',
      schedule: DEFAULT_SCHEDULE,
      channels: ['email'],
      allowedTools: [],
      stopRules: { booked: true, optedOut: true, replied: false },
      budgetInr: 100,
    }, st.steps, new Date(clock));

    await runAgents(engine);
    expect(calls).toBe(1);
    const enr1 = (await engine.sdb.query(`SELECT current_step, state FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2`, ['ag_unc', lead.id]))[0];
    expect(enr1.current_step).toBe(1);
    const handoff = await engine.getOpenHandoff(lead.id);
    expect(handoff).not.toBeNull();

    // Subsequent runner tick does not send while handoff is open
    clock += 60 * 60_000;
    await runAgents(engine);
    expect(calls).toBe(1);
  });

  it('keeps equal keys in two workspaces apart', async () => {
    const db = await openDb();
    await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_o1', 'O1', 'o1'), ('ws_o2', 'O2', 'o2') ON CONFLICT (id) DO NOTHING`);
    const ad1 = new FakeAdapter('email');
    const ad2 = new FakeAdapter('email');
    const eng1 = new Engine({ db, workspaceId: 'ws_o1', adapters: { email: ad1, whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') } });
    const eng2 = new Engine({ db, workspaceId: 'ws_o2', adapters: { email: ad2, whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') } });
    const l1 = await eng1.createLead({ name: 'A', email: 'a@example.com', consent: 'inbound' });
    const l2 = await eng2.createLead({ name: 'B', email: 'b@example.com', consent: 'inbound' });
    const r1 = await sendOnce(scoped(db, 'ws_o1'), { key: 'shared-key', lead: l1, channel: 'email', draft: { body: '1' }, adapter: ad1, now: new Date(T0) });
    const r2 = await sendOnce(scoped(db, 'ws_o2'), { key: 'shared-key', lead: l2, channel: 'email', draft: { body: '2' }, adapter: ad2, now: new Date(T0) });
    expect(r1).toMatchObject({ kind: 'sent', replayed: false });
    expect(r2).toMatchObject({ kind: 'sent', replayed: false });
    expect(ad1.sent).toHaveLength(1);
    expect(ad2.sent).toHaveLength(1);
  });

  it('marks network errors uncertain in the Resend and WhatsApp Cloud adapters', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNRESET')));
    const lead: Lead = { id: 'l1', name: 'Asha', company: null, email: 'a@example.com', phone: '+919000000001', status: 'NEW', attrs: {}, consent: 'inbound', createdAt: new Date(T0).toISOString() };

    const emailAd = createEmailAdapter({
      RESEND_API_KEY: 're_test',
      EMAIL_FROM: 'hi@example.com',
      PUBLIC_URL: 'https://example.com',
      UNSUBSCRIBE_SECRET: 'sec',
    } as NodeJS.ProcessEnv)!;
    const waAd = createWhatsappAdapter({
      WHATSAPP_TOKEN: 'wa_tok',
      WHATSAPP_PHONE_NUMBER_ID: '12345',
      WHATSAPP_TEMPLATE_NAME: 'hello',
    } as NodeJS.ProcessEnv)!;

    const er = await emailAd.send(lead, { subject: 'Hi', body: 'Test' });
    const wr = await waAd.send(lead, { body: 'Test' });
    expect(er.ok).toBe(false);
    expect(er.uncertain).toBe(true);
    expect(wr.ok).toBe(false);
    expect(wr.uncertain).toBe(true);
  });

  // The EmailingAgents repeat-protection key includes the text, and a later retry may be reworded.
  it('marks EmailingAgents network errors and 5xx uncertain, but not definite refusals', async () => {
    const lead: Lead = { id: 'l1', name: 'Asha', company: null, email: 'a@example.com', phone: null, status: 'NEW', attrs: {}, consent: 'inbound', createdAt: new Date(T0).toISOString() };
    const send = (f: () => Promise<Response>) => createEmailingAgentsAdapter(
      { EA_API_KEY: 'am_test', EA_INBOX_ID: 'inbox_1', EA_BASE_URL: 'https://mail.example.test/', PUBLIC_URL: 'https://example.com', UNSUBSCRIBE_SECRET: 'sec' } as NodeJS.ProcessEnv,
      { fetch: f as unknown as typeof fetch, retryDelayMs: 0 },
    )!.send(lead, { subject: 'Hi', body: 'Test' });
    const reply = (status: number) => async () => new Response(JSON.stringify({ code: 'x' }), { status });

    expect((await send(async () => { throw new Error('ECONNRESET'); })).uncertain).toBe(true);
    expect((await send(reply(503))).uncertain).toBe(true);
    expect((await send(reply(400))).uncertain).toBeUndefined();
    expect((await send(reply(429))).uncertain).toBeUndefined();
  });
});
