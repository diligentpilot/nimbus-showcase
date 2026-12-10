/** Unit 7.2: a customer workspace connects its own EmailingAgents inbox from Integrations. Fake EmailingAgents server, no network, no real sends. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { buildWorld, type Tenant, type World } from './helpers-isolation.js';
import { ADMIN, FakeEA } from './helpers-fake-ea.js';
import { ENGINE_KEY_PERMISSIONS, WEBHOOK_EVENTS } from '../src/settings/ea-connect.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const PUBLIC = 'https://gtm.example.test';
let fake = new FakeEA();
let w: World; let A: Tenant; let B: Tenant;
const P = (p = '', ws = () => A.wsId) => `/api/v1/workspaces/${ws()}/channels${p}`;
const call = async (m: string, p: string, who: any, body?: unknown, ws?: () => string) => { const r = await w.call(m, P(p, ws), who, body); const t = await r.text(); return { status: r.status, text: t, body: t ? JSON.parse(t) : null }; };
const connect = (t: Tenant, body: Record<string, unknown>) => call('PUT', '/email', t.users.admin, { provider: 'emailingagents', ...body }, () => t.wsId);
const state = async (t: Tenant) => (await call('GET', '', t.users.admin, undefined, () => t.wsId)).body.email;
const stored = async (t: Tenant) => Object.fromEntries((await w.app.db.query<any>(`SELECT key, value FROM settings WHERE workspace_id=$1 AND key LIKE 'EA\\_%' ESCAPE '\\' OR workspace_id=$1 AND key='EMAIL_PROVIDER'`, [t.wsId])).map((r: any) => [r.key, r.value]));
const everything = async (t: Tenant) => JSON.stringify([await w.snapshot(t.wsId), await w.app.db.query(`SELECT * FROM audit_log WHERE workspace_id=$1`, [t.wsId])]);
const logs: string[] = [];
const capture = () => { for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { logs.push(JSON.stringify(a)); }); };
const logged = () => logs.join('\n');

const whsecOf = (id: string) => `whsec_${Buffer.from(`k-${id}`).toString('base64')}`;
const sign = (secret: string, body: string, id = `evt_${Math.random().toString(36).slice(2)}`) => {
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${id}.${ts}.${body}`).digest('base64');
  return { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${sig}` };
};
const hook = (key: string, body: string, headers: Record<string, string>) => fetch(`${w.base}/webhooks/w/${key}/emailingagents`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });

beforeAll(async () => {
  w = await buildWorld({
    env: { PUBLIC_URL: PUBLIC, AUTH_COOKIE_SECURE: 'false', UNSUBSCRIBE_SECRET: 'unsub-secret-for-tests-0123456789' },
    app: { fetch: ((...a: Parameters<typeof fetch>) => fake.fetch(...a)) as typeof fetch, dryRunOnly: false },
  });
  A = w.A; B = w.B;
  capture();
});
afterAll(async () => { await w?.close(); });

describe('input and server checks (nothing is created at EmailingAgents)', () => {
  it('rejects a missing or malformed key and a bad inbox name with the field to fix', async () => {
    fake = new FakeEA();
    const none = await connect(B, {});
    expect(none.status).toBe(400);
    expect(none.body.errors).toEqual([{ key: 'apiKey', message: 'Paste your EmailingAgents API key.' }]);
    const bad = await connect(B, { apiKey: 'not-a-key', username: 'Bad Name!' });
    expect(bad.body.errors.map((e: any) => e.key).sort()).toEqual(['apiKey', 'username']);
    expect(fake.calls).toEqual([]);
  });
  it('a missing server setup gives a plain message and creates nothing', async () => {
    const w2 = await buildWorld({ env: { PUBLIC_URL: PUBLIC, AUTH_COOKIE_SECURE: 'false' }, app: { fetch: ((...a: Parameters<typeof fetch>) => fake.fetch(...a)) as typeof fetch, dryRunOnly: false } });
    try {
      fake = new FakeEA();
      const r = await w2.call('PUT', `/api/v1/workspaces/${w2.A.wsId}/channels/email`, w2.A.users.admin, { provider: 'emailingagents', apiKey: ADMIN });
      const j = await r.json() as any;
      expect(r.status).toBe(503);
      expect(j.error).toBe('server_not_ready');
      expect(j.message).toMatch(/unsubscribe/i);
      expect(fake.calls).toEqual([]);
    } finally { await w2.close(); capture(); }
  });
  it('viewers and members cannot connect; another workspace is invisible', async () => {
    fake = new FakeEA();
    for (const who of [A.users.viewer, A.users.member]) expect((await call('PUT', '/email', who, { provider: 'emailingagents', apiKey: ADMIN })).status).toBe(403);
    expect((await call('PUT', '/email', A.users.owner, { provider: 'emailingagents', apiKey: ADMIN }, () => B.wsId)).status).toBe(404);
    expect(fake.calls).toEqual([]);
  });
});

describe('error mapping (plain English, the field to fix, the key is never kept)', () => {
  const notConnected = async (t: Tenant) => { expect((await state(t)).connected).toBe(false); expect(await everything(t)).not.toContain(ADMIN); expect(logged()).not.toContain(ADMIN); };
  it('invalid key', async () => {
    fake = new FakeEA(); fake.adminValid = false;
    const r = await connect(B, { apiKey: ADMIN });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ error: 'invalid_key', errors: [{ key: 'apiKey' }] });
    expect(r.body.message).toMatch(/did not accept that key/);
    expect(r.text).not.toContain(ADMIN);
    await notConnected(B);
  });
  it('account email not verified', async () => {
    fake = new FakeEA(); fake.unverified = true;
    const r = await connect(B, { apiKey: ADMIN });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ error: 'email_unverified', errors: [{ key: 'apiKey' }] });
    expect(r.body.message).toMatch(/not verified/);
    expect(r.text).not.toContain('Fix:'); // no CLI wording
    await notConnected(B);
  });
  it('no inbox left on the plan', async () => {
    fake = new FakeEA(); fake.inboxError = { status: 402, body: { code: 'plan_limit_exceeded', message: 'x', errors: [{ limit: 'inboxes', current: 3, max: 3, plan: 'free' }], fix: 'upgrade' } };
    const r = await connect(B, { apiKey: ADMIN });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe('inbox_limit');
    expect(r.body.message).toMatch(/no inboxes left/);
    await notConnected(B);
  });
  it('inbox name taken, and reserved', async () => {
    fake = new FakeEA(); fake.inboxError = { status: 403, body: { code: 'already_exists', message: 'taken' } };
    const r = await connect(B, { apiKey: ADMIN, username: 'sales' });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ error: 'username_taken', errors: [{ key: 'username', message: 'That inbox name is already taken. Choose another.' }] });
    fake = new FakeEA(); fake.inboxError = { status: 400, body: { code: 'reserved_username', message: 'reserved' } };
    const r2 = await connect(B, { apiKey: ADMIN, username: 'admin' });
    expect(r2.body).toMatchObject({ error: 'username_reserved', errors: [{ key: 'username' }] });
    await notConnected(B);
  });
  it('EmailingAgents unreachable', async () => {
    const real = fake;
    const w3 = await buildWorld({ env: { PUBLIC_URL: PUBLIC, AUTH_COOKIE_SECURE: 'false', UNSUBSCRIBE_SECRET: 'u'.repeat(32) }, app: { fetch: (async () => { throw new Error('connect ECONNREFUSED'); }) as typeof fetch, dryRunOnly: false } });
    try {
      const r = await w3.call('PUT', `/api/v1/workspaces/${w3.A.wsId}/channels/email`, w3.A.users.admin, { provider: 'emailingagents', apiKey: ADMIN });
      const j = await r.json() as any;
      expect(r.status).toBe(502);
      expect(j.error).toBe('emailingagents_unreachable');
      expect(JSON.stringify(j)).not.toContain('ECONNREFUSED');
    } finally { await w3.close(); fake = real; capture(); }
  });
  it('a webhook limit leaves the workspace "waiting" (sending set up, replies not), and a retry finishes it', async () => {
    fake = new FakeEA(); fake.webhookError = { status: 402, body: { code: 'plan_limit_exceeded', message: 'x', errors: [{ limit: 'webhooks', current: 1, max: 1, plan: 'free' }] } };
    const r = await connect(B, { apiKey: ADMIN, username: 'bsales' });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe('webhook_limit');
    const mid = await state(B);
    expect(mid).toMatchObject({ connected: true, status: 'waiting', provider: 'emailingagents', fromEmail: 'bsales@agents.example.com', inboundConfigured: false });
    fake.webhookError = null;
    const again = await connect(B, { apiKey: ADMIN, username: 'bsales' });
    expect(again.status).toBe(200);
    expect(again.body.email).toMatchObject({ status: 'connected', inboundConfigured: true });
    expect(fake.pods).toHaveLength(1); expect(fake.inboxes).toHaveLength(1); expect(fake.keys).toHaveLength(1); // reused, not duplicated
    expect(await everything(B)).not.toContain(ADMIN);
    // leave B disconnected for the isolation tests
    expect((await call('DELETE', '/email', B.users.admin, undefined, () => B.wsId)).status).toBe(200);
  });
});

describe('connect, test email, unsubscribe, disconnect', () => {
  let scopedKey = ''; let secretA = ''; let inboxA = '';
  it('creates the pod, inbox, minimal key and the workspace webhook, and stores only the results', async () => {
    fake = new FakeEA();
    const r = await connect(A, { apiKey: ADMIN, username: 'hello' });
    expect(r.status).toBe(200);
    expect(r.body.address).toBe('hello@agents.example.com');
    expect(r.body.email).toMatchObject({ connected: true, status: 'connected', provider: 'emailingagents', fromEmail: 'hello@agents.example.com', secretSaved: true, inboundConfigured: true });
    // what was created, named by the workspace
    expect(fake.pods).toHaveLength(1);
    expect(fake.pods[0].client_id).toContain(A.wsId.replace(/^ws_/, '').slice(0, 8));
    expect(fake.pods[0].name).toBe('Tenant A');
    expect(fake.inboxes[0]).toMatchObject({ pod_id: fake.pods[0].pod_id, display_name: 'Tenant A' });
    expect(fake.keys[0].meta.permissions).toEqual([...ENGINE_KEY_PERMISSIONS]);
    expect(fake.keys[0].meta.pod_id).toBe(fake.pods[0].pod_id);
    expect(fake.hooks[0].url).toBe(`${PUBLIC}/webhooks/w/${A.webhookKey}/emailingagents`);
    expect(fake.hooks[0].event_types).toEqual([...WEBHOOK_EVENTS]);
    // stored (encrypted at rest): the scoped key, the inbox, the webhook secret; never the organization key
    const st = await stored(A);
    expect(Object.keys(st).sort()).toEqual(['EA_API_KEY', 'EA_INBOX_EMAIL', 'EA_INBOX_ID', 'EA_WEBHOOK_SECRET', 'EMAIL_PROVIDER']);
    scopedKey = fake.keys[0].secret; secretA = fake.hooks[0].secret; inboxA = fake.inboxes[0].inbox_id;
    for (const v of Object.values(st)) expect(v).not.toBe(ADMIN);
    expect(Object.values(st).join('|')).not.toContain(scopedKey); // ciphertext, not plain text
    // the organization key was never stored, logged, audited or returned
    expect(r.text).not.toContain(ADMIN); expect(r.text).not.toContain(scopedKey); expect(r.text).not.toContain(secretA);
    expect(await everything(A)).not.toContain(ADMIN);
    expect(logged()).not.toContain(ADMIN);
    expect((await call('GET', '', A.users.viewer)).text).not.toContain(scopedKey);
    // the daily cap defaults to 90 for this provider
    expect((await w.app.runtime.get(A.wsId)).policy.emailDailyCapPerInbox).toBe(90);
  });
  it('connecting again with the same key changes nothing at EmailingAgents', async () => {
    const before = fake.mutations().length;
    const r = await connect(A, { apiKey: ADMIN, username: 'hello' });
    expect(r.status).toBe(200);
    expect(fake.mutations().length).toBe(before);
    expect(fake.keys).toHaveLength(1);
    expect(fake.keys[0].secret).toBe(scopedKey);
  });
  it('the test email goes out through this workspace inbox with its own unsubscribe link', async () => {
    const to = A.leads[0]!.email;
    const r = await call('POST', '/email/test', A.users.admin, { to });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ recorded: false, sent: true });
    expect(fake.sent).toHaveLength(1);
    const m = fake.sent[0]!;
    expect(m.inbox).toBe(inboxA); // the sending address is this workspace's inbox
    expect(m.key).toBe(scopedKey); // the scoped key, never the organization key
    expect(m.body.to).toEqual([to]);
    const unsub = /<(https:\/\/gtm\.example\.test\/unsubscribe\?[^>]+)>/.exec(m.body.headers['List-Unsubscribe'])![1]!;
    const u = new URL(unsub);
    expect(u.searchParams.get('w')).toBe(A.wsId);
    expect(m.body.text).toContain(unsub);

    // a link for A works for A only: tampering with the workspace is refused and B is untouched
    const bBefore = await w.snapshot(B.wsId);
    const forged = new URL(unsub); forged.searchParams.set('w', B.wsId);
    expect((await fetch(`${w.base}${forged.pathname}${forged.search}`)).status).toBe(400);
    const noW = new URL(unsub); noW.searchParams.delete('w');
    expect((await fetch(`${w.base}${noW.pathname}${noW.search}`)).status).toBe(400);
    expect(await w.snapshot(B.wsId)).toBe(bBefore);
    const aBefore = await w.app.db.query<any>(`SELECT status FROM leads WHERE workspace_id=$1 AND email=$2`, [A.wsId, to]);
    expect(aBefore[0].status).not.toBe('DNC');
    expect((await fetch(`${w.base}${u.pathname}${u.search}`, { method: 'POST' })).status).toBe(200); // RFC 8058 one-click
    await w.app.settled();
    expect((await w.app.db.query<any>(`SELECT status FROM leads WHERE workspace_id=$1 AND email=$2`, [A.wsId, to]))[0].status).toBe('DNC');
    expect(await w.snapshot(B.wsId)).toBe(bBefore);
    expect(await w.app.db.query(`SELECT 1 FROM suppression WHERE workspace_id=$1 AND identifier=$2`, [A.wsId, to.toLowerCase()])).toHaveLength(1);
    expect(await w.app.db.query(`SELECT 1 FROM suppression WHERE workspace_id=$1 AND identifier=$2`, [B.wsId, to.toLowerCase()])).toHaveLength(0);
  });
  it('another workspace connects its own inbox; nothing is shared and the webhooks are tenant-scoped', async () => {
    const r = await connect(B, { apiKey: ADMIN, username: 'bhello' });
    expect(r.status).toBe(200);
    expect(fake.pods).toHaveLength(2); expect(fake.keys).toHaveLength(2); expect(fake.hooks).toHaveLength(2);
    expect(new Set(fake.pods.map((p) => p.client_id)).size).toBe(2);
    const bInbox = fake.inboxes.find((i) => i.email === 'bhello@agents.example.com')!;
    const bKey = fake.keys.find((k) => k.meta.pod_id === bInbox.pod_id)!.secret as string;
    const bSecret = fake.hooks.find((h) => h.url.includes(B.webhookKey)).secret as string;
    expect(bKey).not.toBe(scopedKey);
    // each workspace sees only its own address and never the other's key
    expect(await state(A)).toMatchObject({ fromEmail: 'hello@agents.example.com' });
    expect(await state(B)).toMatchObject({ fromEmail: 'bhello@agents.example.com' });
    expect(await everything(A)).not.toContain(bKey); expect(await everything(B)).not.toContain(scopedKey);
    expect(JSON.stringify((await call('GET', '', A.users.owner)).body)).not.toContain('bhello');
    // B's scoped key cannot read A's inbox at EmailingAgents either (the fake enforces the pod scope like the real service)
    expect((await fake.fetch(`https://mail.yble.in/v0/inboxes/${inboxA}`, { headers: { Authorization: `Bearer ${bKey}` } })).status).toBe(404);

    const leadA = A.leads[1]!, leadB = B.leads[1]!;
    const received = (inbox: string, from: string, text: string) => JSON.stringify({ event_type: 'message.received', message: { message_id: `m_${Math.random().toString(36).slice(2)}`, inbox_id: inbox, from, extracted_text: text }, thread: { thread_id: 'thr_1' } });
    const count = async (t: Tenant, lead: { id: string }) => Number((await w.app.db.query<any>(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$1 AND lead_id=$2 AND kind='message_received'`, [t.wsId, lead.id]))[0].n);
    const a0 = await count(A, leadA), b0 = await count(B, leadB);

    // A's signed reply is accepted on A's URL
    const bodyA = received(inboxA, leadA.email, 'Yes, call me tomorrow');
    expect((await hook(A.webhookKey, bodyA, sign(secretA, bodyA))).status).toBe(200);
    // the same signed payload sent to B's URL, and B's signature on A's URL, are both refused
    expect((await hook(B.webhookKey, bodyA, sign(secretA, bodyA))).status).toBe(401);
    const bodyB = received(bInbox.inbox_id, leadB.email, 'Send the price list');
    expect((await hook(A.webhookKey, bodyB, sign(bSecret, bodyB))).status).toBe(401);
    expect((await hook(B.webhookKey, bodyB, sign(bSecret, bodyB))).status).toBe(200);
    await w.app.settled();
    expect(await count(A, leadA)).toBe(a0 + 1);
    expect(await count(B, leadB)).toBe(b0 + 1);
    // A's inbox id arriving on B's URL (even correctly signed by B's secret) is not for B's inbox: nothing is recorded
    const crossed = received(inboxA, leadB.email, 'crossed wires');
    expect((await hook(B.webhookKey, crossed, sign(bSecret, crossed))).status).toBe(200);
    await w.app.settled();
    expect(await count(B, leadB)).toBe(b0 + 1);

    // a complaint for A's lead marks A's lead do-not-contact and leaves B alone
    const bBefore = await w.snapshot(B.wsId);
    const complaint = JSON.stringify({ event_type: 'message.complained', message: { message_id: 'm_c1', inbox_id: inboxA, to: [leadA.email] } });
    expect((await hook(A.webhookKey, complaint, sign(secretA, complaint))).status).toBe(200);
    await w.app.settled();
    expect((await w.app.db.query<any>(`SELECT status FROM leads WHERE workspace_id=$1 AND id=$2`, [A.wsId, leadA.id]))[0].status).toBe('DNC');
    expect(await w.snapshot(B.wsId)).toBe(bBefore);
  });
  it('disconnect removes the stored values and leaves EmailingAgents alone; connecting again issues a fresh key and webhook', async () => {
    const calls = fake.calls.length;
    const r = await call('DELETE', '/email', A.users.admin);
    expect(r.status).toBe(200);
    expect(r.body.email).toMatchObject({ connected: false, status: 'not_connected', secretSaved: false });
    expect(await stored(A)).toEqual({});
    expect(fake.calls.length).toBe(calls); // no call to EmailingAgents
    expect(await state(B)).toMatchObject({ connected: true }); // the other workspace is unaffected

    const again = await connect(A, { apiKey: ADMIN, username: 'hello' });
    expect(again.status).toBe(200);
    expect(fake.keys.filter((k) => k.meta.pod_id === fake.pods[0].pod_id)).toHaveLength(2); // the old key is left for the owner to revoke
    expect(fake.hooks.filter((h) => h.url.includes(A.webhookKey))).toHaveLength(1); // the old webhook was replaced
    expect(again.body.email).toMatchObject({ connected: true, status: 'connected', fromEmail: 'hello@agents.example.com' });
    expect(await everything(A)).not.toContain(ADMIN);
  });
});

describe('Resend is unchanged', () => {
  it('still saves with its own fields and reports the provider', async () => {
    const r = await call('PUT', '/email', B.users.admin, { provider: 'resend', secret: 're_key_123456', fromEmail: 'hi@iso.test', fromName: 'Iso' }, () => B.wsId);
    expect(r.status).toBe(200);
    expect(r.body.email).toMatchObject({ provider: 'resend', connected: true, fromEmail: 'hi@iso.test' });
    expect((await call('PUT', '/email', B.users.admin, { provider: 'carrier-pigeon' }, () => B.wsId)).body.errors[0].message).toBe('Choose Google, Zoho, EmailingAgents or Resend.');
  });
});
