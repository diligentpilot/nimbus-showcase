/** Unit 3.3: channel connection endpoints (WhatsApp QR pairing with a fake manager, Meta Cloud, email, voice). No Baileys, no network. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { buildWorld, KEY_HEX, type Tenant, type World } from './helpers-isolation.js';
import { createChannelRegistry } from '../src/channels/registry.js';
import { createFakePairingManager } from '../src/channels/pairing.js';
import type { FakeAdapter } from '../src/channels/fake.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let w: World; let A: Tenant; let B: Tenant;
const pairing = () => w.app.pairing as ReturnType<typeof createFakePairingManager>;
const P = (p = '', ws = () => A.wsId) => `/api/v1/workspaces/${ws()}/channels${p}`;
const call = async (m: string, p: string, who: any, body?: unknown) => { const r = await w.call(m, P(p), who, body); const t = await r.text(); return { status: r.status, text: t, body: t ? JSON.parse(t) : null }; };
const SECRET_TOKEN = 'EAAG-super-secret-token-9f3k2';
const SECRET_KEY = 're_live_SECRETKEY_123456';

beforeAll(async () => { w = await buildWorld(); A = w.A; B = w.B; });
afterAll(async () => { await w?.close(); });

describe('GET /channels (ChannelsState)', () => {
  it('returns the web shape for every role, voice read only, no secrets', async () => {
    for (const who of [A.users.viewer, A.users.member, A.users.admin, { bearer: A.keys.viewer }]) {
      const r = await call('GET', '', who);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({
        whatsapp: { status: 'not_connected', testMode: true, tokenSaved: true }, // the fixture saved a token but no phone number id
        email: { connected: false, provider: 'resend', testMode: true },
        voice: { managed: true, testMode: true },
      });
      expect(r.text).not.toContain(A.settingSecret);
    }
    expect((await call('GET', '/voice', A.users.viewer)).body).toMatchObject({ managed: true });
    for (const m of ['PUT', 'POST', 'DELETE', 'PATCH']) expect((await call(m, '/voice', A.users.owner, {})).status, m).toBe(405);
    expect((await call('POST', '', A.users.owner, {})).status).toBe(405);
  });
  it('only admins see the webhook URL', async () => {
    const adm = (await call('GET', '', A.users.admin)).body.whatsapp.webhookUrl as string;
    expect(adm).toContain(`/webhooks/w/${A.webhookKey}/whatsapp`);
    expect((await call('GET', '', A.users.viewer)).body.whatsapp.webhookUrl).toBe('');
  });
});

describe('role matrix and CSRF', () => {
  const writes: [string, string, unknown][] = [
    ['POST', '/whatsapp/pair', {}], ['DELETE', '/whatsapp', undefined], ['PUT', '/whatsapp/api', { phoneNumberId: '1', token: 'x' }],
    ['PUT', '/email', { provider: 'resend', secret: 'k', fromEmail: 'a@b.co', fromName: 'A' }], ['POST', '/email/test', { to: 'a@b.co' }], ['DELETE', '/email', undefined],
  ];
  it('viewer and member get 403 on every write, admin and owner are allowed past the gate', async () => {
    const before = await w.snapshot(A.wsId);
    for (const who of [A.users.viewer, A.users.member, { bearer: A.keys.viewer }]) for (const [m, p, b] of writes) expect((await call(m, p, who, b)).status, `${m} ${p}`).toBe(403);
    expect(await w.snapshot(A.wsId)).toBe(before);
    expect((await call('GET', '/whatsapp/pair', A.users.viewer)).status).toBe(200);
    expect((await call('POST', '/email/test', { bearer: A.keys.admin }, { to: 'qa@example.com' })).status).toBe(200);
  });
  it('a cookie mutation without the CSRF token is refused; wrong origin too', async () => {
    const noCsrf = { h: { cookie: A.users.admin.h.cookie } };
    expect((await call('POST', '/whatsapp/pair', noCsrf, {})).status).toBe(403);
    expect((await w.call('POST', P('/email/test'), A.users.admin, { to: 'a@b.co' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect(pairing().state(A.wsId).status).toBe('not_connected');
  });
  it('another workspace is invisible (404) for every channel route', async () => {
    for (const [m, p, b] of [['GET', '', undefined], ['GET', '/whatsapp/pair', undefined], ...writes] as [string, string, unknown][]) {
      expect((await w.call(m, P(p, () => B.wsId), A.users.owner, b)).status, `${m} ${p}`).toBe(404);
    }
  });
});

describe('WhatsApp QR pairing lifecycle (fake manager)', () => {
  it('start -> waiting with a QR -> scanned -> connected -> disconnect', async () => {
    expect((await call('GET', '/whatsapp/pair', A.users.admin)).body).toMatchObject({ status: 'not_connected', qr: null });
    const s = await call('POST', '/whatsapp/pair', A.users.admin, {});
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({ status: 'waiting', whatsapp: { status: 'waiting', mode: 'qr' } });
    expect(s.body.qr).toMatch(/^fake-qr-/);
    expect(s.body.whatsapp.qr).toBe(s.body.qr);
    // server-drawn QR: an SVG image, deterministic for the fake payload, no external references, admins only, only while waiting
    expect(s.body.qrSvg).toMatch(/^<svg [^>]*viewBox=/);
    expect(s.body.qrSvg).not.toMatch(/<script|<image|<style|<foreignObject|href=|\son\w+=/i);
    expect(s.body.whatsapp.qrSvg).toBe(s.body.qrSvg);
    expect((await call('POST', '/whatsapp/pair', A.users.admin, {})).body.qrSvg).toBe(s.body.qrSvg);
    expect((await call('GET', '/whatsapp/pair', A.users.admin)).body.qrSvg).toBe(s.body.qrSvg);
    // idempotent while waiting: same QR, one audit row
    expect((await call('POST', '/whatsapp/pair', A.users.admin, {})).body.qr).toBe(s.body.qr);
    // the QR can link a phone: viewers see the status but not the code
    const v = await call('GET', '/whatsapp/pair', A.users.viewer);
    expect(v.body).toMatchObject({ status: 'waiting', qr: null });
    expect(v.text).not.toContain('fake-qr');
    expect(v.body.qrSvg).toBeNull();
    expect(v.text).not.toContain('<svg');
    expect((await call('GET', '/whatsapp/pair', A.users.admin)).body.qr).toBe(s.body.qr);
    // the Business API cannot be configured while a phone is being linked
    expect((await call('PUT', '/whatsapp/api', A.users.admin, { phoneNumberId: '123', token: SECRET_TOKEN })).status).toBe(409);
    pairing().scan(A.wsId, '919800003210');
    const done = await call('GET', '/whatsapp/pair', A.users.admin);
    expect(done.body.qrSvg).toBeNull();
    expect(done.body).toMatchObject({ status: 'connected', qr: null, whatsapp: { status: 'connected', mode: 'qr', number: '••••3210' } });
    expect(done.text).not.toContain('919800003210');
    // still test mode: nothing real is attached to the workspace's adapters in dry-run-only mode
    expect((await w.app.channels.forWorkspace(A.wsId)).dryRun.whatsapp).toBe(true);
    const d = await call('DELETE', '/whatsapp', A.users.admin);
    expect(d.body.whatsapp).toMatchObject({ status: 'not_connected', mode: null, tokenSaved: false }); // disconnect also clears the fixture's saved API token
    expect(pairing().state(A.wsId).status).toBe('not_connected');
    const audit = JSON.stringify((await (await w.call('GET', `/api/v1/workspaces/${A.wsId}/audit-log`, A.users.owner)).json()));
    expect(audit).toContain('channel.whatsapp.pair_start');
    expect(audit).toContain('channel.whatsapp.disconnect');
    expect(audit).not.toContain('fake-qr');
  });
});

describe('WhatsApp Meta Cloud', () => {
  it('stores encrypted keys, returns masked state, never echoes the token anywhere', async () => {
    expect((await call('PUT', '/whatsapp/api', A.users.admin, { phoneNumberId: '', token: SECRET_TOKEN })).status).toBe(400);
    const r = await call('PUT', '/whatsapp/api', A.users.admin, { phoneNumberId: '109876543210', token: SECRET_TOKEN, appSecret: 'appsecret-xyz-1' });
    expect(r.status, r.text).toBe(200);
    expect(r.body.whatsapp).toMatchObject({ status: 'connected', mode: 'api', phoneNumberId: '••••3210', tokenSaved: true, appSecretSaved: true });
    const row = await w.app.db.query<any>(`SELECT value, is_secret FROM settings WHERE workspace_id=$1 AND key='WHATSAPP_TOKEN'`, [A.wsId]);
    expect(row[0].is_secret).toBe(true);
    expect(row[0].value).not.toContain(SECRET_TOKEN);
    // linked phone cannot be started while the API is connected
    expect((await call('POST', '/whatsapp/pair', A.users.admin, {})).body).toMatchObject({ error: 'disconnect_first' });
    const everything = [r.text, (await call('GET', '', A.users.owner)).text, (await call('GET', '', A.users.viewer)).text,
      await (await w.call('GET', `/api/v1/workspaces/${A.wsId}/settings`, A.users.owner)).text(),
      await (await w.call('GET', `/api/v1/workspaces/${A.wsId}/audit-log`, A.users.owner)).text(),
      JSON.stringify(await w.app.db.query(`SELECT * FROM audit_log WHERE workspace_id=$1`, [A.wsId])),
      JSON.stringify(await w.app.db.query(`SELECT * FROM settings_audit WHERE workspace_id=$1`, [A.wsId]))].join('\n');
    for (const s of [SECRET_TOKEN, 'appsecret-xyz-1']) expect(everything).not.toContain(s);
    // a later save may leave the token out (keeps the stored one)
    expect((await call('PUT', '/whatsapp/api', A.users.admin, { phoneNumberId: '109876543211' })).body.whatsapp.phoneNumberId).toBe('••••3211');
    const d = await call('DELETE', '/whatsapp', A.users.admin);
    expect(d.body.whatsapp).toMatchObject({ status: 'not_connected', mode: null, tokenSaved: false, appSecretSaved: false });
  });
});

describe('Email', () => {
  it('saves Resend settings masked, test-sends are recorded (never sent), disconnect clears the keys', async () => {
    expect((await call('PUT', '/email', A.users.admin, { provider: 'smtp', fromEmail: 'a@b.co', fromName: 'A', secret: 'x' })).body.error).toBe('smtp_not_supported');
    expect((await call('PUT', '/email', A.users.admin, { provider: 'resend', fromEmail: 'nope', secret: SECRET_KEY })).status).toBe(400);
    expect((await call('PUT', '/email', A.users.admin, { provider: 'resend', fromEmail: 'hello@acme.co' })).status).toBe(400); // no key stored yet
    const r = await call('PUT', '/email', A.users.admin, { provider: 'resend', secret: SECRET_KEY, fromName: 'Acme Sales', fromEmail: 'hello@acme.co', replyTo: 'support@acme.co' });
    expect(r.status, r.text).toBe(200);
    expect(r.body.email).toMatchObject({ connected: true, provider: 'resend', secretSaved: true, fromName: 'Acme Sales', fromEmail: 'hello@acme.co', replyTo: 'support@acme.co', testMode: true });
    expect(r.text).not.toContain(SECRET_KEY);

    const adapter = (await w.app.channels.forWorkspace(A.wsId)).adapters.email as FakeAdapter;
    const sentBefore = adapter.sent.length;
    const t = await call('POST', '/email/test', A.users.admin, { to: 'Owner@Example.com' });
    expect(t.body).toEqual({ recorded: true });
    const a2 = (await w.app.channels.forWorkspace(A.wsId)).adapters.email as FakeAdapter;
    expect(a2.dryRun).toBe(true);
    expect(a2.sent.length + adapter.sent.length).toBeGreaterThan(sentBefore); // recorded in the fake, nothing left the process
    expect((await call('POST', '/email/test', A.users.admin, { to: 'not-an-email' })).status).toBe(400);
    expect((await call('GET', '', A.users.viewer)).body.email.lastTest).toBeTruthy();
    for (let i = 0; i < 5; i++) await call('POST', '/email/test', A.users.admin, { to: 'a@example.com' });
    expect((await call('POST', '/email/test', A.users.admin, { to: 'a@example.com' })).status).toBe(429);

    const everything = [r.text, (await call('GET', '', A.users.viewer)).text,
      await (await w.call('GET', `/api/v1/workspaces/${A.wsId}/settings`, A.users.owner)).text(),
      JSON.stringify(await w.app.db.query(`SELECT * FROM audit_log WHERE workspace_id=$1`, [A.wsId]))].join('\n');
    expect(everything).not.toContain(SECRET_KEY);
    expect(everything).not.toContain('owner@example.com');

    const d = await call('DELETE', '/email', A.users.admin);
    expect(d.body.email).toMatchObject({ connected: false, secretSaved: false });
    expect(d.body.email.fromEmail).toBeNull();
    const left = await w.app.db.query<any>(`SELECT key FROM settings WHERE workspace_id=$1 AND key IN ('RESEND_API_KEY','EMAIL_FROM','EMAIL_REPLY_TO','EMAIL_PROVIDER')`, [A.wsId]);
    expect(left).toEqual([]);
  });
});

describe('default workspace and pause', () => {
  it('channel writes are refused for default; GET /pause mirrors the in-process flag', async () => {
    const own = A.users.owner;
    await w.app.db.query(`INSERT INTO memberships (workspace_id, user_id, role) VALUES ('default', $1, 'admin') ON CONFLICT DO NOTHING`, [own.id]);
    const D = (p: string) => `/api/v1/workspaces/default${p}`;
    expect((await w.call('GET', D('/channels'), own)).status).toBe(200);
    for (const [m, p, b] of [['POST', '/channels/whatsapp/pair', {}], ['DELETE', '/channels/whatsapp', undefined], ['PUT', '/channels/email', { provider: 'resend', secret: 'k', fromEmail: 'a@b.co' }]] as [string, string, unknown][]) {
      expect((await w.call(m, D(p), own, b)).status, `${m} ${p}`).toBe(409);
    }
    expect(await (await w.call('GET', D('/pause'), own)).json()).toEqual({ paused: false });
    w.app.state.paused = true;
    expect(await (await w.call('GET', D('/pause'), own)).json()).toEqual({ paused: true });
    w.app.state.paused = false;
  });
});

describe('registry: paired workspace gets the Baileys-backed adapter, dry-run in test mode', () => {
  it('uses the paired adapter only when not dry-run-only and only once connected', async () => {
    const fake = createFakePairingManager();
    const mk = (dryRunOnly: boolean) => createChannelRegistry({ db: w.app.db, env: { SETTINGS_ENCRYPTION_KEY: KEY_HEX }, dryRunOnly, pairing: fake });
    await fake.start(A.wsId);
    expect((await mk(false).forWorkspace(A.wsId)).dryRun.whatsapp).toBe(true); // waiting for the scan: still test mode
    fake.scan(A.wsId);
    const live = await mk(false).forWorkspace(A.wsId);
    expect(live.dryRun.whatsapp).toBe(false);
    expect(live.adapters.whatsapp).toBe(fake.adapterFor(A.wsId));
    const test = await mk(true).forWorkspace(A.wsId);
    expect(test.dryRun.whatsapp).toBe(true);
    expect(test.adapters.whatsapp).not.toBe(fake.adapterFor(A.wsId));
    // a status change is picked up without a settings write
    const reg = mk(false);
    expect((await reg.forWorkspace(A.wsId)).dryRun.whatsapp).toBe(false);
    await fake.disconnect(A.wsId);
    expect((await reg.forWorkspace(A.wsId)).dryRun.whatsapp).toBe(true);
    expect((await reg.forWorkspace(B.wsId)).dryRun.whatsapp).toBe(true); // other workspaces unaffected
  });
});
