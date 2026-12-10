import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { openDb, type Db } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { scoped, UnscopedQueryError } from '../src/tenancy/scope.js';
import { acceptInbound, processInbound, isAutomaticReply } from '../src/messaging/intake.js';
import { parseWhatsappWebhook } from '../src/channels/whatsapp.js';
import { parseEmailInbound } from '../src/channels/email.js';
import { parseEmailingAgentsWebhook } from '../src/channels/emailingagents.js';
import { buildApp } from '../src/server.js';

async function setupWorkspaces() {
  const db = await openDb();
  await db.query(
    `INSERT INTO workspaces (id, name, slug) VALUES ('ws_a', 'WS A', 'ws-a'), ('ws_b', 'WS B', 'ws-b') ON CONFLICT (id) DO NOTHING`,
  );
  const adaptersA = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
  const adaptersB = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
  const engineA = new Engine({ db, workspaceId: 'ws_a', adapters: adaptersA });
  const engineB = new Engine({ db, workspaceId: 'ws_b', adapters: adaptersB });
  const leadA = await engineA.createLead({ name: 'Asha', email: 'asha@example.com', phone: '+919000000001', consent: 'inbound' });
  const leadB = await engineB.createLead({ name: 'Bharat', email: 'bharat@example.com', phone: '+919000000002', consent: 'inbound' });
  return { db, sdbA: scoped(db, 'ws_a'), sdbB: scoped(db, 'ws_b'), leadA, leadB };
}

describe('Task 1: inbound_messages & outbound_messages tables', () => {
  it('enforces primary key (workspace_id, channel, dedupe_key) and allows same key in another workspace', async () => {
    const { sdbA, sdbB, leadA, leadB } = await setupWorkspaces();
    await sdbA.query(
      `INSERT INTO inbound_messages (workspace_id, channel, dedupe_key, lead_id, text) VALUES ($WS, 'whatsapp', 'id:m1', $1, 'hi')`,
      [leadA.id],
    );
    await expect(
      sdbA.query(
        `INSERT INTO inbound_messages (workspace_id, channel, dedupe_key, lead_id, text) VALUES ($WS, 'whatsapp', 'id:m1', $1, 'hi again')`,
        [leadA.id],
      ),
    ).rejects.toThrow();

    await sdbB.query(
      `INSERT INTO inbound_messages (workspace_id, channel, dedupe_key, lead_id, text) VALUES ($WS, 'whatsapp', 'id:m1', $1, 'hi')`,
      [leadB.id],
    );
    const rowsB = await sdbB.query(`SELECT lead_id FROM inbound_messages WHERE workspace_id = $WS`);
    expect(rowsB).toHaveLength(1);
    expect(rowsB[0].lead_id).toBe(leadB.id);
  });

  it('rejects rows pointing at another workspace lead via composite FK', async () => {
    const { sdbA, leadB } = await setupWorkspaces();
    await expect(
      sdbA.query(
        `INSERT INTO inbound_messages (workspace_id, channel, dedupe_key, lead_id, text) VALUES ($WS, 'email', 'id:e1', $1, 'hello')`,
        [leadB.id],
      ),
    ).rejects.toThrow();
    await expect(
      sdbA.query(
        `INSERT INTO outbound_messages (workspace_id, send_key, lead_id, channel, state) VALUES ($WS, 'k1', $1, 'email', 'sending')`,
        [leadB.id],
      ),
    ).rejects.toThrow();
  });

  it('throws UnscopedQueryError on unscoped SELECT on either table', async () => {
    const { sdbA } = await setupWorkspaces();
    await expect(sdbA.query(`SELECT * FROM inbound_messages`)).rejects.toThrow(UnscopedQueryError);
    await expect(sdbA.query(`SELECT * FROM outbound_messages`)).rejects.toThrow(UnscopedQueryError);
  });
});

const T0 = new Date('2026-11-02T05:00:00Z').getTime();

async function setupIntake(opts: { db?: Db; workspaceId?: string } = {}) {
  const db = opts.db ?? (await openDb());
  let clock = T0;
  const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
  const engine = new Engine({ db, workspaceId: opts.workspaceId, adapters, now: () => new Date(clock) });
  const lead = await engine.createLead({ name: 'Asha', email: 'asha@example.com', phone: '+919000000001', consent: 'inbound' });
  return { db, engine, lead, setClock: (t: number) => { clock = t; }, clock: () => clock };
}

describe('Task 2: intake module', () => {
  it('handles a repeated provider id once', async () => {
    const { engine, lead } = await setupIntake();
    const r1 = await acceptInbound(engine, { channel: 'whatsapp', phone: lead.phone!, text: 'Interested', providerMessageId: 'wamid.1' });
    const r2 = await acceptInbound(engine, { channel: 'whatsapp', phone: lead.phone!, text: 'Interested', providerMessageId: 'wamid.1' });
    expect(r1.status).toBe('accepted');
    expect(r2).toEqual({ status: 'duplicate' });
    const done = await processInbound(engine);
    expect(done).toBe(1);
    const evs = await engine.sdb.query(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received'`, [lead.id]);
    expect(evs).toHaveLength(1);
  });

  it('handles concurrent duplicate deliveries once', async () => {
    const { engine, lead } = await setupIntake();
    const [r1, r2] = await Promise.all([
      acceptInbound(engine, { channel: 'email', email: lead.email!, text: 'Yes please', providerMessageId: 'msg-1' }),
      acceptInbound(engine, { channel: 'email', email: lead.email!, text: 'Yes please', providerMessageId: 'msg-1' }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual(['accepted', 'duplicate']);
    expect(await processInbound(engine)).toBe(1);
    const evs = await engine.sdb.query(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received'`, [lead.id]);
    expect(evs).toHaveLength(1);
  });

  it('keeps two different ids with the same text', async () => {
    const { engine, lead } = await setupIntake();
    await acceptInbound(engine, { channel: 'whatsapp', phone: lead.phone!, text: 'Hello', providerMessageId: 'w1' });
    await acceptInbound(engine, { channel: 'whatsapp', phone: lead.phone!, text: 'Hello', providerMessageId: 'w2' });
    expect(await processInbound(engine)).toBe(2);
    const evs = await engine.sdb.query(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received'`, [lead.id]);
    expect(evs).toHaveLength(2);
  });

  it('without an id, drops a repeat inside 2 minutes and keeps one after', async () => {
    const { engine, lead, setClock } = await setupIntake();
    const a1 = await acceptInbound(engine, { channel: 'whatsapp', phone: lead.phone!, text: 'Hello there' });
    setClock(T0 + 60_000);
    const a2 = await acceptInbound(engine, { channel: 'whatsapp', phone: lead.phone!, text: 'Hello there' });
    setClock(T0 + 121_000);
    const a3 = await acceptInbound(engine, { channel: 'whatsapp', phone: lead.phone!, text: 'Hello there' });
    expect(a1.status).toBe('accepted');
    expect(a2).toEqual({ status: 'duplicate' });
    expect(a3.status).toBe('accepted');
    expect(await processInbound(engine)).toBe(2);
    const evs = await engine.sdb.query(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received'`, [lead.id]);
    expect(evs).toHaveLength(2);
  });

  it('stores nothing for an unknown sender but honours stop', async () => {
    const { engine } = await setupIntake();
    const res = await acceptInbound(engine, { channel: 'whatsapp', phone: '+919000009999', text: 'STOP', providerMessageId: 'unk-1' });
    expect(res).toEqual({ status: 'unknown_sender' });
    const rows = await engine.sdb.query(`SELECT * FROM inbound_messages WHERE workspace_id=$WS`);
    expect(rows).toHaveLength(0);
    const sup = await engine.sdb.query(`SELECT * FROM suppression WHERE workspace_id=$WS AND identifier=$1`, ['+919000009999']);
    expect(sup).toHaveLength(1);
  });

  it('records an out-of-office without waking anything', async () => {
    const { engine, lead } = await setupIntake();
    const wakesBefore = await engine.sdb.query(`SELECT * FROM wakeups WHERE workspace_id=$WS AND lead_id=$1`, [lead.id]);
    expect(isAutomaticReply({ channel: 'whatsapp', phone: lead.phone!, text: 'I am out of the office', subject: 'Automatic reply: Hi' })).toBe(false);
    expect(isAutomaticReply({ channel: 'email', email: lead.email!, text: 'Back Monday', subject: 'Out of office: Re: Demo' })).toBe(true);
    await acceptInbound(engine, { channel: 'email', email: lead.email!, text: 'I am currently out of the office until Monday.', subject: 'Automatic reply: Demo', providerMessageId: 'ooo-1' });
    expect(await processInbound(engine)).toBe(1);
    const recv = await engine.sdb.query(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received'`, [lead.id]);
    expect(recv).toHaveLength(0);
    const notes = await engine.sdb.query(`SELECT payload FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='note'`, [lead.id]);
    expect(notes).toHaveLength(1);
    expect(notes[0].payload.automatic).toBe(true);
    const wakesAfter = await engine.sdb.query(`SELECT * FROM wakeups WHERE workspace_id=$WS AND lead_id=$1`, [lead.id]);
    expect(wakesAfter).toHaveLength(wakesBefore.length);
  });

  it('never treats a stop request as automatic, whatever the subject says', async () => {
    const { engine, lead } = await setupIntake();
    const text = 'I am out of office this week. Please unsubscribe me.';
    expect(isAutomaticReply({ channel: 'email', email: lead.email!, text, subject: 'Re: Demo' })).toBe(false);
    expect(isAutomaticReply({ channel: 'email', email: lead.email!, text, subject: 'Automatic reply: Demo' })).toBe(false);
    await acceptInbound(engine, { channel: 'email', email: lead.email!, text, subject: 'Automatic reply: Demo', providerMessageId: 'stop-ooo' });
    expect(await processInbound(engine)).toBe(1);
    expect((await engine.getLead(lead.id))!.status).toBe('DNC');
  });

  it('treats a reply that only mentions being out of office as a real reply', () => {
    const text = 'Yes, interested. I was out of office last week. Can we talk Monday?';
    expect(isAutomaticReply({ channel: 'email', email: 'asha@example.com', text, subject: 'Re: Demo' })).toBe(false);
    expect(isAutomaticReply({ channel: 'email', email: 'asha@example.com', text })).toBe(false);
  });

  it('runs one processing pass at a time per workspace, even from two engines', async () => {
    const db = await openDb();
    let running = 0;
    let most = 0;
    const triage = async () => {
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 50));
      running--;
      return { intent: 'unclear' as const, note: 'test' };
    };
    const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
    const one = new Engine({ db, adapters, triage });
    const two = new Engine({ db, adapters, triage });
    for (const [i, email] of ['asha@example.com', 'bina@example.com'].entries()) {
      await one.createLead({ name: `P${i}`, email, phone: `+91900000001${i}`, consent: 'inbound' });
      await acceptInbound(one, { channel: 'email', email, text: 'Tell me more', providerMessageId: `par-${i}` });
    }
    const done = await Promise.all([processInbound(one), processInbound(two)]);
    expect(done[0]! + done[1]!).toBe(2);
    expect(most).toBe(1);
  });

  it('reprocesses after a crash without logging twice', async () => {
    const baseDb = await openDb();
    let failOnce = false;
    const flakyDb: Db = {
      async query(sql, params) {
        if (failOnce && /UPDATE events SET payload/i.test(sql)) {
          failOnce = false;
          throw new Error('simulated crash after logging');
        }
        return baseDb.query(sql, params);
      },
      exec: (sql) => baseDb.exec(sql),
      close: () => baseDb.close(),
    };
    const { engine, lead } = await setupIntake({ db: flakyDb });
    await acceptInbound(engine, { channel: 'email', email: lead.email!, text: 'Call me tomorrow', providerMessageId: 'crash-1' });
    failOnce = true;
    await expect(processInbound(engine)).resolves.toBe(0);
    // Reclaim stale processing row by advancing clock 6 minutes, or verify second run after reclaim
    const rowMid = (await engine.sdb.query(`SELECT status, attempts FROM inbound_messages WHERE workspace_id=$WS`, []))[0];
    expect(rowMid.status).toBe('received');
    expect(rowMid.attempts).toBe(1);
    expect(await processInbound(engine)).toBe(1);
    const evs = await engine.sdb.query(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received'`, [lead.id]);
    expect(evs).toHaveLength(1);
    const rowDone = (await engine.sdb.query(`SELECT status FROM inbound_messages WHERE workspace_id=$WS`, []))[0];
    expect(rowDone.status).toBe('done');
  });

  it('gives up after 5 attempts, tells the owner, and processes others', async () => {
    const baseDb = await openDb();
    const { engine, lead } = await setupIntake({ db: baseDb });
    const other = await engine.createLead({ name: 'Bina', email: 'bina@example.com', phone: '+919000000002', consent: 'inbound' });
    const flakyDb: Db = {
      async query(sql, params) {
        if (/UPDATE events SET payload/i.test(sql) && params?.[0]) {
          const evs = await baseDb.query(`SELECT lead_id FROM events WHERE id=$1`, [params[0]]);
          if (evs[0]?.lead_id === lead.id) throw new Error('persistent failure');
        }
        return baseDb.query(sql, params);
      },
      exec: (sql) => baseDb.exec(sql),
      close: () => baseDb.close(),
    };
    const flakyEngine = new Engine({ db: flakyDb, adapters: { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') }, now: () => new Date(T0) });
    await acceptInbound(flakyEngine, { channel: 'email', email: lead.email!, text: 'Broken', providerMessageId: 'bad-1' });
    await acceptInbound(flakyEngine, { channel: 'email', email: other.email!, text: 'Good', providerMessageId: 'good-1' });
    for (let i = 0; i < 5; i++) await processInbound(flakyEngine);
    const badRow = (await engine.sdb.query(`SELECT status, attempts FROM inbound_messages WHERE workspace_id=$WS AND dedupe_key='id:bad-1'`))[0];
    expect(badRow.status).toBe('failed');
    expect(badRow.attempts).toBe(5);
    const goodRow = (await engine.sdb.query(`SELECT status FROM inbound_messages WHERE workspace_id=$WS AND dedupe_key='id:good-1'`))[0];
    expect(goodRow.status).toBe('done');
    const handoff = await engine.getOpenHandoff(lead.id);
    expect(handoff).not.toBeNull();
    expect(handoff!.summary).toContain('A message from this person could not be processed. Please read it and reply.');
  });

  it('keeps the same sender in two workspaces apart', async () => {
    const db = await openDb();
    await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_x', 'WS X', 'ws-x'), ('ws_y', 'WS Y', 'ws-y') ON CONFLICT (id) DO NOTHING`);
    const engX = new Engine({ db, workspaceId: 'ws_x', adapters: { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') } });
    const engY = new Engine({ db, workspaceId: 'ws_y', adapters: { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') } });
    const lX = await engX.createLead({ name: 'Sam', email: 'sam@example.com', consent: 'inbound' });
    const lY = await engY.createLead({ name: 'Sam', email: 'sam@example.com', consent: 'inbound' });
    const aX = await acceptInbound(engX, { channel: 'email', email: 'sam@example.com', text: 'Hi X', providerMessageId: 'same-id' });
    const aY = await acceptInbound(engY, { channel: 'email', email: 'sam@example.com', text: 'Hi Y', providerMessageId: 'same-id' });
    expect(aX.status).toBe('accepted');
    expect(aY.status).toBe('accepted');
    await processInbound(engX);
    await processInbound(engY);
    const evX = await engX.sdb.query(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received'`, [lX.id]);
    const evY = await engY.sdb.query(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received'`, [lY.id]);
    expect(evX).toHaveLength(1);
    expect(evY).toHaveLength(1);
  });
});

function signWa(raw: string, secret: string) {
  return 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
}

function signSvix(raw: string, id: string, ts: number, secret: string) {
  const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64');
  const sig = createHmac('sha256', key).update(`${id}.${ts}.${raw}`).digest('base64');
  return { 'svix-id': id, 'svix-timestamp': String(ts), 'svix-signature': `v1,${sig}` };
}

describe('Task 3: wire every inbound path', () => {
  it('parsers extract messageId and subject', () => {
    const waSecret = 'wa-sec';
    const waBody = JSON.stringify({
      entry: [{ changes: [{ value: { messages: [{ id: 'wamid.99', from: '919000000001', type: 'text', text: { body: 'Hi' } }] } }] }],
    });
    const wa = parseWhatsappWebhook(waBody, { 'x-hub-signature-256': signWa(waBody, waSecret) }, { WHATSAPP_APP_SECRET: waSecret });
    expect(wa).toEqual([{ phone: '+919000000001', text: 'Hi', messageId: 'wamid.99' }]);

    const emBody = JSON.stringify({
      type: 'email.received',
      data: { email_id: 're_123', from: 'asha@example.com', subject: 'Re: Demo', text: 'Yes please' },
    });
    const em = parseEmailInbound(emBody, {}, {});
    expect(em).toEqual([{ email: 'asha@example.com', text: 'Yes please', messageId: 're_123', subject: 'Re: Demo' }]);
  });

  it('deduplicates signed WhatsApp webhooks on default and workspace routes, and returns 500 on save failure', async () => {
    const waSecret = 'wa-secret-1';
    const env = {
      DATABASE_PATH: 'memory',
      ADMIN_TOKEN: 'adm-tok',
      WHATSAPP_APP_SECRET: waSecret,
      WHATSAPP_VERIFY_TOKEN: 'vt',
    };
    const app = await buildApp(env);
    const base = `http://127.0.0.1:${await app.listen(0)}`;
    try {
      const lead = await app.engine.createLead({ name: 'Asha', phone: '+919000000001', consent: 'inbound' });
      const raw = JSON.stringify({
        entry: [{ changes: [{ value: { messages: [{ id: 'wamid.dup1', from: '919000000001', type: 'text', text: { body: 'Hello' } }] } }] }],
      });
      const headers = { 'content-type': 'application/json', 'x-hub-signature-256': signWa(raw, waSecret) };
      const r1 = await fetch(`${base}/webhooks/whatsapp`, { method: 'POST', headers, body: raw });
      const r2 = await fetch(`${base}/webhooks/whatsapp`, { method: 'POST', headers, body: raw });
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      await app.settled();
      const evs = await app.engine.sdb.query(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received'`, [lead.id]);
      expect(evs).toHaveLength(1);

      // Workspace route
      await app.db.query(`INSERT INTO workspaces (id, name, slug, webhook_key) VALUES ('ws_w1', 'WS W1', 'ws-w1', 'wk_1') ON CONFLICT (id) DO NOTHING`);
      await app.db.query(`INSERT INTO settings (workspace_id, key, value) VALUES ('ws_w1', 'WHATSAPP_APP_SECRET', $1) ON CONFLICT (workspace_id, key) DO UPDATE SET value=$1`, [waSecret]);
      app.runtime.invalidate('ws_w1');
      const wsEng = (await app.runtime.get('ws_w1')).engine;
      const wsLead = await wsEng.createLead({ name: 'Bina', phone: '+919000000002', consent: 'inbound' });
      const wsRaw = JSON.stringify({
        entry: [{ changes: [{ value: { messages: [{ id: 'wamid.ws1', from: '919000000002', type: 'text', text: { body: 'Hi WS' } }] } }] }],
      });
      const wsHeaders = { 'content-type': 'application/json', 'x-hub-signature-256': signWa(wsRaw, waSecret) };
      expect((await fetch(`${base}/webhooks/w/wk_1/whatsapp`, { method: 'POST', headers: wsHeaders, body: wsRaw })).status).toBe(200);
      expect((await fetch(`${base}/webhooks/w/wk_1/whatsapp`, { method: 'POST', headers: wsHeaders, body: wsRaw })).status).toBe(200);
      await app.settled();
      const wsEvs = await wsEng.sdb.query(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received'`, [wsLead.id]);
      expect(wsEvs).toHaveLength(1);

      // Save failure -> 500
      const origQuery = app.db.query.bind(app.db);
      (app.db as any).query = async (sql: string, params?: unknown[]) => {
        if (/INSERT INTO inbound_messages/i.test(sql)) throw new Error('disk full');
        return origQuery(sql, params);
      };
      const failRaw = JSON.stringify({
        entry: [{ changes: [{ value: { messages: [{ id: 'wamid.fail1', from: '919000000001', type: 'text', text: { body: 'Fail me' } }] } }] }],
      });
      const failRes = await fetch(`${base}/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': signWa(failRaw, waSecret) },
        body: failRaw,
      });
      expect(failRes.status).toBe(500);
      (app.db as any).query = origQuery;
    } finally {
      await app.close();
    }
  });

  it('deduplicates EmailingAgents webhooks with different delivery ids and same message_id', async () => {
    const eaSecret = 'whsec_' + Buffer.from('ea-secret-key-bytes-32-chars-long').toString('base64');
    const app = await buildApp({
      DATABASE_PATH: 'memory',
      ADMIN_TOKEN: 'adm-tok',
      EMAIL_PROVIDER: 'emailingagents',
      EA_INBOX_ID: 'inb_1',
      EA_WEBHOOK_SECRET: eaSecret,
    });
    const base = `http://127.0.0.1:${await app.listen(0)}`;
    try {
      const lead = await app.engine.createLead({ name: 'Asha', email: 'asha@example.com', consent: 'inbound' });
      const raw = JSON.stringify({
        event_type: 'message.received',
        thread: { thread_id: 'thr_1' },
        message: { inbox_id: 'inb_1', message_id: 'ea_msg_1', from: 'asha@example.com', text: 'Reply here', subject: 'Re: Hi' },
      });
      const ts = Math.floor(Date.now() / 1000);
      const r1 = await fetch(`${base}/webhooks/emailingagents`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...signSvix(raw, 'deliv_1', ts, eaSecret) },
        body: raw,
      });
      const r2 = await fetch(`${base}/webhooks/emailingagents`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...signSvix(raw, 'deliv_2', ts, eaSecret) },
        body: raw,
      });
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      await app.settled();
      const evs = await app.engine.sdb.query(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received'`, [lead.id]);
      expect(evs).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('recovers received rows in a paused workspace via recoverInbound()', async () => {
    const app = await buildApp({ DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm-tok' });
    try {
      await app.db.query(`INSERT INTO workspaces (id, name, slug, paused) VALUES ('ws_p', 'Paused WS', 'ws-p', true) ON CONFLICT (id) DO NOTHING`);
      const eng = (await app.runtime.get('ws_p')).engine;
      const lead = await eng.createLead({ name: 'Cyrus', email: 'cyrus@example.com', consent: 'inbound' });
      const acc = await acceptInbound(eng, { channel: 'email', email: 'cyrus@example.com', text: 'Ping while paused', providerMessageId: 'p1' });
      expect(acc.status).toBe('accepted');
      const before = await eng.sdb.query(`SELECT status, lead_id FROM inbound_messages WHERE workspace_id=$WS`);
      expect(before).toHaveLength(1);
      const recovered = await app.runtime.recoverInbound();
      expect(recovered).toBe(1);
      const evs = await eng.sdb.query(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received'`, [lead.id]);
      expect(evs).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
});
