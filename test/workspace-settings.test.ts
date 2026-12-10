import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openDb } from '../src/db.js';
import { buildApp, type App } from '../src/server.js';
import { SettingsStore } from '../src/settings/store.js';
import { Config } from '../src/settings/config.js';
import { encryptValue, parseKey } from '../src/settings/crypto.js';
import { createChannelRegistry } from '../src/channels/registry.js';

const KEY_HEX = 'ab'.repeat(32);
const KEY = parseKey(KEY_HEX)!;
const warn = () => undefined;
const SECRET = 'wa-super-secret-token-XYZ';

async function twoWs() {
  const db = await openDb();
  await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_a','A','a'),('ws_b','B','b')`);
  return db;
}

describe('secrets bound to the workspace (2.5)', () => {
  it('a ciphertext copied to another workspace does not decrypt', async () => {
    const db = await twoWs();
    await new SettingsStore(db, KEY_HEX, warn, 'ws_a').set('WHATSAPP_TOKEN', SECRET);
    const raw = (await db.query<any>(`SELECT value FROM settings WHERE workspace_id='ws_a' AND key='WHATSAPP_TOKEN'`))[0].value;
    expect(raw).not.toContain(SECRET);
    await db.query(`INSERT INTO settings (workspace_id, key, value, is_secret) VALUES ('ws_b','WHATSAPP_TOKEN',$1,true)`, [raw]);
    const warns: string[] = [];
    const b = new SettingsStore(db, KEY_HEX, (m) => warns.push(m), 'ws_b');
    expect((await b.loadAll()).has('WHATSAPP_TOKEN')).toBe(false);
    expect(b.unreadable.has('WHATSAPP_TOKEN')).toBe(true);
    expect(warns.join(' ')).not.toContain(SECRET);
    // the same ciphertext also does not decrypt when moved into 'default'
    await db.query(`INSERT INTO settings (workspace_id, key, value, is_secret) VALUES ('default','WHATSAPP_TOKEN',$1,true)`, [raw]);
    expect((await new SettingsStore(db, KEY_HEX, warn).loadAll()).has('WHATSAPP_TOKEN')).toBe(false);
    expect((await new SettingsStore(db, KEY_HEX, warn, 'ws_a').loadAll()).get('WHATSAPP_TOKEN')!.value).toBe(SECRET);
  });

  it('legacy values (AAD = name) still read for default, are re-encrypted on write, and are refused elsewhere', async () => {
    const db = await twoWs();
    const legacy = encryptValue('legacy-secret', KEY, 'RESEND_API_KEY');
    await db.query(`INSERT INTO settings (workspace_id, key, value, is_secret) VALUES ('default','RESEND_API_KEY',$1,true),('ws_a','RESEND_API_KEY',$1,true)`, [legacy]);
    const d = new SettingsStore(db, KEY_HEX, warn);
    expect((await d.loadAll()).get('RESEND_API_KEY')!.value).toBe('legacy-secret');
    expect((await new SettingsStore(db, KEY_HEX, warn, 'ws_a').loadAll()).has('RESEND_API_KEY')).toBe(false);
    await d.set('RESEND_API_KEY', 'legacy-secret');
    const now = (await d.rawRow('RESEND_API_KEY'))!.value;
    expect(now).not.toBe(legacy);
    const { decryptValue } = await import('../src/settings/crypto.js');
    expect(() => decryptValue(now, KEY, 'RESEND_API_KEY')).toThrow();
    expect(decryptValue(now, KEY, 'default:RESEND_API_KEY')).toBe('legacy-secret');
  });

  it('env fallback applies only to workspace default', async () => {
    const db = await twoWs();
    const env = { SETTINGS_ENCRYPTION_KEY: KEY_HEX, WHATSAPP_TOKEN: 'env-token', WHATSAPP_PHONE_NUMBER_ID: '123', COMPANY_NAME: 'EnvCo' };
    const d = await Config.create(db, env, warn, 'default');
    const a = await Config.create(db, env, warn, 'ws_a');
    expect(d.get('WHATSAPP_TOKEN')).toBe('env-token');
    expect(a.get('WHATSAPP_TOKEN')).toBeUndefined();
    expect(a.env.WHATSAPP_TOKEN).toBeUndefined();
    expect(a.effectiveEnv().WHATSAPP_TOKEN).toBeUndefined();
    expect(a.snapshot().WHATSAPP_TOKEN).toMatchObject({ isSet: false, source: 'unset' });
    // its own stored secrets still decrypt (master key is borrowed from the env)
    await a.store.set('WHATSAPP_TOKEN', 'own-token'); await a.reload();
    expect(a.get('WHATSAPP_TOKEN')).toBe('own-token');
    expect(a.get('COMPANY_NAME')).toBeUndefined();
  });
});

describe('per-workspace channel adapters (2.5)', () => {
  it('two workspaces get different adapters; env never leaks; changes invalidate; test mode stays fake', async () => {
    const db = await twoWs();
    const env = { SETTINGS_ENCRYPTION_KEY: KEY_HEX, WHATSAPP_TOKEN: 'env-token', WHATSAPP_PHONE_NUMBER_ID: '999' };
    const reg = createChannelRegistry({ db, env, dryRunOnly: false, fetch: vi.fn() as any });
    const none = await reg.forWorkspace('ws_b');
    expect(none.dryRun).toEqual({ email: true, whatsapp: true, voice: true, instagram: true, facebook: true });
    expect((await reg.forWorkspace('default')).dryRun.whatsapp).toBe(false); // default keeps env behaviour
    const a0 = await reg.forWorkspace('ws_a');
    expect(a0.dryRun.whatsapp).toBe(true);
    const sa = new SettingsStore(db, KEY_HEX, warn, 'ws_a');
    await sa.set('WHATSAPP_MODE', 'cloud'); await sa.set('WHATSAPP_TOKEN', 'tok-a'); await sa.set('WHATSAPP_PHONE_NUMBER_ID', '111');
    reg.invalidate('ws_a');
    const a1 = await reg.forWorkspace('ws_a');
    expect(a1.dryRun.whatsapp).toBe(false);
    expect(a1.adapters.whatsapp).not.toBe(a0.adapters.whatsapp);
    expect(a1.adapters.whatsapp).not.toBe((await reg.forWorkspace('ws_b')).adapters.whatsapp);
    expect((await reg.forWorkspace('ws_b')).dryRun.whatsapp).toBe(true);
    expect(await reg.forWorkspace('ws_a')).toBe(a1); // cached
    await sa.clear('WHATSAPP_TOKEN'); // changed from outside the API: fingerprint notices, no explicit invalidate
    expect((await reg.forWorkspace('ws_a')).dryRun.whatsapp).toBe(true);
    // test mode: never real
    const t = createChannelRegistry({ db, env, dryRunOnly: true });
    await sa.set('WHATSAPP_TOKEN', 'tok-a');
    expect((await t.forWorkspace('ws_a')).dryRun.whatsapp).toBe(true);
  });
});

describe('workspace settings routes (2.5)', () => {
  const PW = 'correct horse battery';
  const realFetch = globalThis.fetch;
  let app: App; let base: string;
  beforeEach(async () => {
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
    app = await buildApp({ DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', PLAYBOOK_PATH: '/nonexistent/pb.md', PUBLIC_URL: 'http://127.0.0.1', SETTINGS_ENCRYPTION_KEY: KEY_HEX, WHATSAPP_TOKEN: 'ENV_WA_TOKEN', WHATSAPP_PHONE_NUMBER_ID: '777' });
    base = `http://127.0.0.1:${await app.listen(0)}`;
  });
  afterEach(async () => { await app.close(); vi.restoreAllMocks(); });

  type U = { email: string; h: Record<string, string> };
  async function user(email: string): Promise<U> {
    await app.auth.service.signUp({ email, password: PW, name: 'x' }); await app.auth.service.settled();
    const t = new URL(app.auth.dryMailer.last(email, 'verify_email')!.link!).searchParams.get('token')!;
    await app.auth.service.verifyEmail(t);
    const r = await app.auth.service.signIn({ email, password: PW });
    if (!r.ok) throw new Error('signin');
    return { email, h: { cookie: `gtm_session=${r.token}`, 'x-csrf-token': r.session.csrfToken } };
  }
  const call = (method: string, p: string, who: U | null, body?: unknown, extra: Record<string, string> = {}) =>
    realFetch(base + '/api/v1/workspaces' + p, { method, headers: { 'content-type': 'application/json', ...(who?.h ?? {}), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = async (r: Response) => (await r.json()) as any;

  async function team() {
    const owner = await user('owner@x.com');
    const ws = (await j(await call('POST', '', owner, { name: 'Acme Co' }))).workspace;
    const out: Record<string, U> = { owner };
    for (const role of ['admin', 'member', 'viewer'] as const) {
      const u = await user(`${role}@x.com`);
      await call('POST', `/${ws.id}/invitations`, owner, { email: u.email, role });
      const tok = new URL(app.auth.dryMailer.last(u.email, 'invite')!.link!).searchParams.get('token')!;
      await realFetch(base + '/api/v1/auth/accept-invite', { method: 'POST', headers: { 'content-type': 'application/json', ...u.h }, body: JSON.stringify({ token: tok }) });
      out[role] = u;
    }
    const outsider = await user('out@x.com');
    return { ws, outsider, ...out } as { ws: any; owner: U; admin: U; member: U; viewer: U; outsider: U };
  }

  it('role matrix, csrf, masking, audit and per-workspace adapters', async () => {
    const t = await team();
    const S = `/${t.ws.id}/settings`;
    // read: any member role; outsider 404; anonymous 401
    for (const u of [t.owner, t.admin, t.member, t.viewer]) expect((await call('GET', S, u)).status).toBe(200);
    expect((await call('GET', S, t.outsider)).status).toBe(404);
    expect((await call('GET', S, null)).status).toBe(401);
    // write: admin+ only
    const put = { values: { WHATSAPP_TOKEN: SECRET, WHATSAPP_PHONE_NUMBER_ID: '4242', WHATSAPP_MODE: 'cloud' } };
    expect((await call('PUT', S, t.viewer, put)).status).toBe(403);
    expect((await call('PUT', S, t.member, put)).status).toBe(403);
    // csrf: cookie mutation without token / with bad origin is refused
    expect((await call('PUT', S, { ...t.admin, h: { cookie: t.admin.h.cookie! } } as U, put)).status).toBe(403);
    expect((await call('PUT', S, t.admin, put, { origin: 'http://evil.example' })).status).toBe(403);
    const r = await call('PUT', S, t.admin, put);
    expect(r.status).toBe(200);
    const txt = JSON.stringify(await r.json());
    expect(txt).not.toContain(SECRET);
    const g = await j(await call('GET', S, t.viewer));
    expect(JSON.stringify(g)).not.toContain(SECRET);
    expect(JSON.stringify(g)).not.toContain('ENV_WA_TOKEN');
    const f = g.groups.find((x: any) => x.id === 'whatsapp').fields;
    expect(f.find((x: any) => x.key === 'WHATSAPP_TOKEN')).toMatchObject({ isSet: true, value: null, secret: true });
    expect(f.find((x: any) => x.key === 'WHATSAPP_PHONE_NUMBER_ID').value).toBe('4242');
    expect(g.canEdit).toBe(false);
    expect(g.groups.find((x: any) => x.id === 'calls').readOnly).toBe(true);
    // voice and out-of-scope settings are not writable
    expect((await call('PUT', S, t.owner, { values: { BOLNA_API_KEY: 'x' } })).status).toBe(400);
    expect((await call('PUT', S, t.owner, { values: { COMPANY_NAME: 'x' } })).status).toBe(400);
    expect((await call('PUT', S, t.owner, { values: { WHATSAPP_MODE: 'baileys' } })).status).toBe(400);
    // approval mode needs its confirm token to go below "all"
    expect((await call('PUT', S, t.owner, { values: { APPROVAL_MODE: 'off' } })).status).toBe(409);
    expect((await call('PUT', S, t.owner, { values: { APPROVAL_MODE: 'off' }, confirm: 'review-off' })).status).toBe(200);
    // secrets are encrypted at rest and audit rows hold names only
    const rows = await app.db.query<any>(`SELECT value FROM settings WHERE workspace_id=$1 AND key='WHATSAPP_TOKEN'`, [t.ws.id]);
    expect(rows[0].value).not.toContain(SECRET);
    const audit = JSON.stringify(await app.db.query(`SELECT * FROM audit_log WHERE workspace_id=$1`, [t.ws.id]));
    const sa = JSON.stringify(await app.db.query(`SELECT * FROM settings_audit WHERE workspace_id=$1`, [t.ws.id]));
    expect(audit).toContain('settings.update'); expect(audit).toContain('WHATSAPP_TOKEN');
    for (const s of [audit, sa]) { expect(s).not.toContain(SECRET); expect(s).not.toContain('4242'); }
    // adapters: this workspace sees only its own settings; default keeps the env one
    expect(app.dryRun.whatsapp).toBe(false);
    const ch = await app.channels.forWorkspace(t.ws.id);
    expect(ch.config.get('WHATSAPP_TOKEN')).toBe(SECRET);
    expect(ch.adapters.whatsapp).not.toBe(app.adapters.whatsapp);
    // the default workspace is managed through the legacy admin settings
    expect((await call('PUT', '/default/settings', t.owner, put)).status).toBe(404); // not a member
    // clear
    expect((await call('PUT', S, t.owner, { clear: ['WHATSAPP_TOKEN'] })).status).toBe(200);
    const g2 = await j(await call('GET', S, t.owner));
    expect(g2.groups.find((x: any) => x.id === 'whatsapp').fields.find((x: any) => x.key === 'WHATSAPP_TOKEN').isSet).toBe(false);
  });
});
