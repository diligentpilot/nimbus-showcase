import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildApp, type App } from '../src/server.js';
import { checkAction, usableChannels, whatsappDailyCap } from '../src/policy.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { createAgents, loadPlaybook } from '../src/agents/index.js';
import type { Driver, DriverEvents } from '../src/channels/baileys.js';
import { ADMIN, FakeEA } from './helpers-fake-ea.js';

const KEY = 'ab'.repeat(32);
const TOKEN = 'adm-token';
const realFetch = globalThis.fetch;
let app: App; let base: string;
let logs: string[] = [];
let outbound: { url: string; init?: RequestInit }[] = [];
let outboundHandler: (url: string, init?: RequestInit) => Response | Promise<Response> = () => new Response('{}', { status: 200 });
let tmp: string;

const ENV = { DATABASE_PATH: 'memory', ADMIN_TOKEN: TOKEN, SETTINGS_ENCRYPTION_KEY: KEY, TZ: 'Asia/Kolkata', CONTACT_WINDOW_START: '0', CONTACT_WINDOW_END: '24', PLAYBOOK_PATH: '/nonexistent/pb.md' };

async function mk(env: Record<string, string | undefined> = {}, o: Parameters<typeof buildApp>[1] = {}) {
  app = await buildApp({ ...ENV, BAILEYS_AUTH_DIR: path.join(tmp, 'auth'), ...env }, o);
  base = `http://127.0.0.1:${await app.listen(0)}`;
}
const call = (method: string, p: string, body?: unknown, token: string | null = TOKEN) => realFetch(base + p, {
  method, body: body === undefined || method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
});
const put = async (values: Record<string, unknown>, confirm?: string[]) => { const r = await call('PUT', '/admin/settings', { values, confirm }); return { status: r.status, body: (await r.json()) as any }; };
const getSettings = async () => (await (await call('GET', '/admin/settings')).json()) as any;
const field = (s: any, k: string) => s.groups.flatMap((g: any) => g.fields).find((f: any) => f.key === k);
const health = async () => (await (await realFetch(base + '/health')).json()) as any;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), 'settings-'));
  logs = []; outbound = [];
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a: any[]) => { logs.push(a.map(String).join(' ')); });
  vi.stubGlobal('fetch', (u: any, init?: RequestInit) => {
    const url = String(u);
    if (url.startsWith('http://127.0.0.1')) return realFetch(u, init);
    outbound.push({ url, init });
    return Promise.resolve(outboundHandler(url, init));
  });
});
afterEach(async () => { await app?.close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); rmSync(tmp, { recursive: true, force: true }); });

describe('security', () => {
  it('every new route is 401 without or with a wrong token', async () => {
    await mk();
    const routes: [string, string][] = [['GET', '/admin/settings'], ['PUT', '/admin/settings'], ['POST', '/admin/settings/generate-secret'], ['POST', '/admin/settings/email/connect'],
      ['POST', '/admin/settings/whatsapp/connect'], ['POST', '/admin/settings/whatsapp/disconnect'], ['GET', '/admin/playbook'], ['PUT', '/admin/playbook'], ['POST', '/admin/playbook/restore'], ['POST', '/admin/setup/test-call']];
    for (const [m, p] of routes) {
      expect((await call(m, p, {}, null)).status, p).toBe(401);
      expect((await call(m, p, {}, 'nope')).status, p).toBe(401);
    }
    expect((await call('GET', '/admin/settings')).headers.get('cache-control')).toBe('no-store');
  });
  it('PUT bodies over 64 KB get 413 and writes are rate limited to 30 a minute', async () => {
    await mk();
    const big = await call('PUT', '/admin/settings', { values: { COMPANY_NAME: 'x'.repeat(70_000) } });
    expect(big.status).toBe(413);
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await put({ COMPANY_NAME: `Co ${i}` })).status;
    expect(last).toBe(429);
  });
  it('no secret ever appears in GET responses, errors, logs or the audit table', async () => {
    await mk();
    const secrets = ['re_SUPERSECRET_key_1', 'whsec_RESENDHOOK_zz9', 'wa_TOKEN_SECRET_77'];
    const r = await put({ RESEND_API_KEY: secrets[0], RESEND_WEBHOOK_SECRET: secrets[1], WHATSAPP_TOKEN: secrets[2], EMAIL_FROM: 'Acme <hi@acme.com>', PUBLIC_URL: 'https://x.example.com' });
    expect(r.status).toBe(200);
    const bad = await put({ RESEND_API_KEY: secrets[0] + ' spaced', EMAIL_DAILY_CAP: 5000 });
    const view = await getSettings();
    const generated = ['UNSUBSCRIBE_SECRET'];
    const text = JSON.stringify(view) + JSON.stringify(r.body) + JSON.stringify(bad.body) + JSON.stringify(await (await call('GET', '/admin/setup')).json()) + JSON.stringify(await (await call('GET', '/admin/status')).json()) + logs.join('\n') + JSON.stringify(await app.db.query('SELECT * FROM settings_audit')) + JSON.stringify(await (await realFetch(base + '/health')).json());
    for (const s of secrets) expect(text).not.toContain(s);
    expect(field(view, 'RESEND_API_KEY')).toMatchObject({ value: null, isSet: true, source: 'saved' });
    expect(generated.every((k) => field(view, k).isSet)).toBe(true);
    const unsub = app.config.explicit('UNSUBSCRIBE_SECRET')!;
    expect(JSON.stringify(view)).not.toContain(unsub);
    expect(logs.join('\n')).not.toContain(unsub);
  });
  it('without an encryption key secrets are read-only with a plain reason, plain settings still save', async () => {
    await mk({ SETTINGS_ENCRYPTION_KEY: undefined });
    const v = await getSettings();
    expect(v).toMatchObject({ editable: true, secretsEditable: false });
    expect(v.reason).toMatch(/encryption key/);
    const s = await put({ RESEND_API_KEY: 're_x_secret' });
    expect(s.status).toBe(400);
    expect(s.body.errors[0].message).toMatch(/encryption key/);
    expect((await put({ COMPANY_NAME: 'Acme' })).status).toBe(200);
    expect((await call('POST', '/admin/settings/email/connect', { adminKey: ADMIN, brand: 'Acme', publicUrl: 'https://x.example.com' })).status).toBe(409);
    expect((await call('POST', '/admin/settings/generate-secret', { key: 'LEADS_WEBHOOK_SECRET' })).status).toBe(409);
  });
  it('a rotated encryption key reads saved secrets as unset without crashing', async () => {
    const dir = path.join(tmp, 'db'); mkdirSync(dir);
    await mk({ DATABASE_PATH: dir });
    await put({ RESEND_API_KEY: 're_x_secret', COMPANY_NAME: 'Acme' });
    await app.close();
    await mk({ DATABASE_PATH: dir, SETTINGS_ENCRYPTION_KEY: 'cd'.repeat(32) });
    const v = await getSettings();
    expect(field(v, 'RESEND_API_KEY').isSet).toBe(false);
    expect(field(v, 'COMPANY_NAME').value).toBe('Acme');
    expect(v.reason).toMatch(/RESEND_API_KEY/);
    expect(logs.join('\n')).toMatch(/RESEND_API_KEY.*cannot be read/);
    expect(logs.join('\n')).not.toContain('re_x_secret');
  });
});

describe('validation over HTTP', () => {
  beforeEach(() => mk());
  it('rejects unknown, forbidden and read-only keys, bad values, and saves nothing when any key fails', async () => {
    for (const k of ['ADMIN_TOKEN', 'DATABASE_URL', 'EA_BASE_URL', 'PORT', 'GEMINI_API_KEY', 'NOPE', 'SARVAM_WEBHOOK_URL']) {
      const r = await put({ [k]: 'x' });
      expect(r.status, k).toBe(400);
      expect(r.body.errors[0].key).toBe(k);
    }
    const r = await put({ COMPANY_NAME: 'Good', PUBLIC_URL: 'http://evil.example.com', EMAIL_DAILY_CAP: 5000, VOICE_FROM_NUMBER: '123', SENDER_NAME: 'a\u0007b' });
    expect(r.status).toBe(400);
    expect(r.body.errors.map((e: any) => e.key).sort()).toEqual(['EMAIL_DAILY_CAP', 'PUBLIC_URL', 'SENDER_NAME', 'VOICE_FROM_NUMBER']);
    expect(field(await getSettings(), 'COMPANY_NAME').isSet).toBe(false);
    expect((await put({ CONTACT_WINDOW_START: 12, CONTACT_WINDOW_END: 10 })).body.errors[0].key).toBe('CONTACT_WINDOW_END');
    expect((await put({ CONTACT_WINDOW_START: 9, CONTACT_WINDOW_END: 21 })).status).toBe(200);
    expect((await put({ CONTACT_WINDOW_START: 22 })).status).toBe(400); // against the saved end
  });
  it('safety changes need their confirm token, named in the error', async () => {
    for (const [values, token] of [[{ APPROVAL_MODE: 'off' }, 'review-off'], [{ APPROVAL_MODE: 'calls_only' }, 'review-off'], [{ ALLOW_COLD_WHATSAPP: true }, 'cold-whatsapp'], [{ INBOUND_AUTO_FIRST_TOUCH: true }, 'auto-first-touch']] as const) {
      const r = await put(values);
      expect(r.status).toBe(400);
      expect(r.body.errors[0].message).toContain(token);
      expect((await put(values, ['wrong'])).status).toBe(400);
    }
    expect((await put({ APPROVAL_MODE: 'off' }, ['review-off'])).status).toBe(200);
    expect((await put({ APPROVAL_MODE: 'all' })).status).toBe(200);
    expect((await put({ ALLOW_COLD_WHATSAPP: false })).status).toBe(200);
    const f = field(await getSettings(), 'APPROVAL_MODE');
    expect(f.confirm.token).toBe('review-off');
  });
  it('null clears the saved value so the server value applies; the unsubscribe secret cannot be replaced or removed', async () => {
    await put({ COMPANY_NAME: 'Saved' });
    expect(field(await getSettings(), 'COMPANY_NAME')).toMatchObject({ value: 'Saved', source: 'saved' });
    const r = await put({ COMPANY_NAME: null });
    expect(r.body.changed).toEqual(['COMPANY_NAME']);
    expect(field(await getSettings(), 'COMPANY_NAME').isSet).toBe(false);
    await put({ EMAIL_FROM: 'a@b.com', PUBLIC_URL: 'https://x.example.com' }); // auto-generates UNSUBSCRIBE_SECRET
    expect(app.config.explicit('UNSUBSCRIBE_SECRET')).toMatch(/^[0-9a-f]{64}$/);
    expect((await put({ UNSUBSCRIBE_SECRET: 'newsecret' })).status).toBe(400);
    expect((await put({ UNSUBSCRIBE_SECRET: null })).status).toBe(400);
    expect((await call('POST', '/admin/settings/generate-secret', { key: 'UNSUBSCRIBE_SECRET' })).status).toBe(409);
    expect((await call('POST', '/admin/settings/generate-secret', { key: 'COMPANY_NAME' })).status).toBe(400);
  });
  it('generate-secret creates a secret without returning it, and the new lead-form secret works at once', async () => {
    expect((await call('POST', '/admin/webhooks/none')).status).toBe(404);
    const lead = (secret?: string) => realFetch(base + '/webhooks/leads', { method: 'POST', headers: { 'content-type': 'application/json', ...(secret ? { 'x-webhook-secret': secret } : {}) }, body: JSON.stringify({ name: 'Riya', phone: '+919876543210' }) });
    expect((await lead('anything')).status).toBe(503);
    const r = await call('POST', '/admin/settings/generate-secret', { key: 'LEADS_WEBHOOK_SECRET' });
    const body = await r.json() as any;
    expect(body).toEqual({ ok: true, isSet: true });
    const secret = app.config.explicit('LEADS_WEBHOOK_SECRET')!;
    expect(JSON.stringify(await getSettings())).not.toContain(secret);
    expect((await lead('wrong')).status).toBe(401);
    expect((await lead(secret)).status).toBe(200);
  });
  it('shows derived webhook addresses read-only and suggests a public url', async () => {
    await put({ PUBLIC_URL: 'https://x.example.com', VOICE_PROVIDER: 'sarvam' });
    const v = await getSettings();
    expect(field(v, 'SARVAM_WEBHOOK_URL')).toMatchObject({ type: 'readonly' });
    expect(field(v, 'SARVAM_WEBHOOK_URL').value).toMatch(/^https:\/\/x\.example\.com\/webhooks\/sarvam\?secret=/);
    expect(field(v, 'LEADS_WEBHOOK_URL').value).toBe('https://x.example.com/webhooks/leads');
    expect(v.groups.map((g: any) => g.id)).toEqual(['business', 'email', 'whatsapp', 'calls', 'safety', 'leads']);
  });
});

describe('live apply', () => {
  it('saving email keys flips dryRun.email without a restart, the new adapter sends, clearing reverts', async () => {
    const sent: { url: string; auth: string }[] = [];
    await mk({ EMAIL_PROVIDER: undefined }, { fetch: (async (u: any, init: any) => { sent.push({ url: String(u), auth: init?.headers?.Authorization }); return new Response(JSON.stringify({ message_id: 'm1' }), { status: 200 }); }) as typeof fetch });
    expect((await health()).dryRun.email).toBe(true);
    const r = await put({ EMAIL_PROVIDER: 'emailingagents', PUBLIC_URL: 'https://x.example.com', EA_API_KEY: 'am_scopedkey_12345', EA_INBOX_ID: 'inbox_1', EA_WEBHOOK_SECRET: 'whsec_abc123' });
    expect(r.status).toBe(200);
    expect(r.body.applied.email.live).toBe(true);
    expect(r.body.changed).toContain('UNSUBSCRIBE_SECRET');
    expect((await health()).dryRun.email).toBe(false);
    const lead: any = { id: 'l1', name: 'A', email: 'a@b.co', phone: null, status: 'NEW', consent: 'cold', attrs: {}, company: null, createdAt: '' };
    const res = await app.adapters.email.send(lead, { subject: 's', body: 'b' });
    expect(res.ok).toBe(true);
    expect(sent[0]!.auth).toBe('Bearer am_scopedkey_12345');
    expect((await (await call('GET', '/admin/setup')).json() as any).testMode.email).toBe(false);
    await put({ EA_API_KEY: null });
    expect((await health()).dryRun.email).toBe(true);
    expect(app.adapters.email).toBeInstanceOf(FakeAdapter);
    expect((await (await call('GET', '/admin/setup')).json() as any).testMode.email).toBe(true);
  });
  it('a failed rebuild or a failed save keeps the previous adapters and saves nothing', async () => {
    let fail = false;
    await mk({}, { testHooks: { prepare: () => { if (fail) throw new Error('boom'); } } });
    await put({ EMAIL_PROVIDER: 'emailingagents', PUBLIC_URL: 'https://x.example.com', EA_API_KEY: 'am_scopedkey_12345', EA_INBOX_ID: 'inbox_1', EA_WEBHOOK_SECRET: 'whsec_abc' });
    const before = app.adapters.email;
    fail = true;
    const r = await put({ EA_INBOX_ID: 'inbox_2' });
    expect(r.status).toBe(400);
    expect(r.body.errors[0].message).toMatch(/previous settings are still running/);
    expect(app.adapters.email).toBe(before);
    expect(app.config.explicit('EA_INBOX_ID')).toBe('inbox_1');
    fail = false;
    const orig = app.db.query.bind(app.db);
    (app.db as any).query = (sql: string, p?: unknown[]) => (/INSERT INTO settings \(/.test(sql) && p?.[0] === 'EA_INBOX_ID' ? Promise.reject(new Error('db down')) : orig(sql, p));
    const r2 = await put({ COMPANY_NAME: 'Zed', EA_INBOX_ID: 'inbox_3' });
    (app.db as any).query = orig;
    expect(r2.status).toBe(400);
    expect(app.adapters.email).toBe(before);
    expect(app.config.explicit('COMPANY_NAME')).toBeUndefined(); // rolled back
    expect(app.config.explicit('EA_INBOX_ID')).toBe('inbox_1');
  });
  it('calls: saving provider keys goes live; the new webhook secret verifies the next webhook', async () => {
    await mk();
    expect((await health()).dryRun.voice).toBe(true);
    const r = await put({ VOICE_PROVIDER: 'bolna', BOLNA_API_KEY: 'bol_key_123456', BOLNA_AGENT_ID: 'agent-1', PUBLIC_URL: 'https://x.example.com' });
    expect(r.body.applied.calls.live).toBe(true);
    expect((await health()).dryRun.voice).toBe(false);
    expect(app.config.explicit('BOLNA_WEBHOOK_SECRET')).toMatch(/^[0-9a-f]{64}$/); // generated
    const lead = await app.engine.createLead({ name: 'Riya', phone: '+919876543210', consent: 'inbound', wakeAt: null });
    const hook = (secret: string) => realFetch(`${base}/webhooks/voice?secret=${secret}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lead_id: lead.id, status: 'completed', user_data: { lead_id: lead.id }, transcript: 'agent: hi' }) });
    expect(await (await hook('wrong')).json()).toEqual({ ignored: true });
    expect(await (await hook(app.config.explicit('BOLNA_WEBHOOK_SECRET')!)).json()).toEqual({ ok: true });
    await put({ VOICE_PROVIDER: 'sarvam' });
    expect((await health()).dryRun.voice).toBe(true); // sarvam keys missing: test mode again
  });
  it('WhatsApp mode switch starts and stops a fake Baileys driver; QR works after connect; disconnect clears the session', async () => {
    const drivers: { ended: boolean; ev: DriverEvents }[] = [];
    const connect = async (_dir: string, ev: DriverEvents): Promise<Driver> => {
      const d = { ended: false, ev }; drivers.push(d);
      queueMicrotask(() => ev.onQr('2@qr-string'));
      return { lookup: async (jid) => ({ exists: true, jid }), sendText: async () => ({ id: 'x' }), resolveLid: async () => null, end() { d.ended = true; } };
    };
    await mk({}, { baileys: { connect } });
    expect(app.baileys).toBeNull();
    expect((await call('POST', '/admin/settings/whatsapp/connect', {})).status).toBe(409);
    const r = await put({ WHATSAPP_MODE: 'baileys' });
    expect(r.body.applied.whatsapp.live).toBe(true);
    expect(app.baileys).not.toBeNull();
    expect(drivers).toHaveLength(0); // no saved session yet: waits for Connect
    const c = await (await call('POST', '/admin/settings/whatsapp/connect', {})).json() as any;
    expect(c).toMatchObject({ ok: true, mode: 'baileys' });
    expect(drivers).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 10));
    const qr = await (await call('GET', '/admin/whatsapp/qr')).json() as any;
    expect(qr.qr).toBe(true);
    expect(qr.svg).toContain('<svg');
    mkdirSync(path.join(tmp, 'auth'), { recursive: true }); writeFileSync(path.join(tmp, 'auth', 'creds.json'), '{}');
    expect((await (await call('POST', '/admin/settings/whatsapp/disconnect', {})).json() as any).ok).toBe(true);
    expect(drivers[0]!.ended).toBe(true);
    expect(existsSync(path.join(tmp, 'auth'))).toBe(false);
    await put({ WHATSAPP_MODE: 'off' });
    expect(app.baileys).toBeNull();
    expect((await health()).dryRun.whatsapp).toBe(true);
    // with a saved session the switch starts it by itself
    mkdirSync(path.join(tmp, 'auth'), { recursive: true }); writeFileSync(path.join(tmp, 'auth', 'creds.json'), '{}');
    await put({ WHATSAPP_MODE: 'baileys' });
    expect(drivers).toHaveLength(2);
    await put({ WHATSAPP_MODE: 'cloud' });
    expect(drivers[1]!.ended).toBe(true);
    expect(app.baileys).toBeNull();
  });
  it('contact hours, warm-up date and cold WhatsApp apply to the very next check', async () => {
    await mk();
    const lead = await app.engine.createLead({ name: 'Cold', email: 'c@x.co', phone: '+919876543210', consent: 'cold', wakeAt: null });
    const act: any = { type: 'send_message', channel: 'email', intent: 'hi', body: 'hi' };
    const noon = new Date('2026-11-14T06:30:00Z'); // 12:00 IST
    expect((await checkAction(app.db, lead, act, noon, app.policy)).ok).toBe(true);
    await put({ CONTACT_WINDOW_START: 13, CONTACT_WINDOW_END: 14 });
    const r = await checkAction(app.db, lead, act, noon, app.policy);
    expect(r.ok).toBe(false);
    expect((r as any).reason).toMatch(/contact window/i);
    expect(await usableChannels(app.db, lead, app.policy)).not.toContain('whatsapp');
    await put({ ALLOW_COLD_WHATSAPP: true }, ['cold-whatsapp']);
    expect(await usableChannels(app.db, lead, app.policy)).toContain('whatsapp');
    await put({ ALLOW_COLD_WHATSAPP: false });
    expect(await usableChannels(app.db, lead, app.policy)).not.toContain('whatsapp');
    expect(whatsappDailyCap(app.policy, noon)).toBe(5);
    await put({ WHATSAPP_WARMUP_START: '2026-10-01' });
    expect(whatsappDailyCap(app.policy, noon)).toBe(40);
    expect((await put({ EMAIL_DAILY_CAP: 7 })).status).toBe(200);
    expect(app.policy.emailDailyCapPerInbox).toBe(7);
  });
  it('approval mode change needs the token and takes effect for the next action', async () => {
    await mk();
    const send = async () => {
      const lead = await app.engine.createLead({ name: 'L' + Math.random(), email: `l${Math.random()}@x.co`, consent: 'cold', wakeAt: null });
      await app.engine.scheduleWake(lead.id, new Date(), 'x');
      await app.engine.runWakeupsFor(lead.id);
      const n = Number((await app.db.query(`SELECT count(*)::int AS n FROM approvals WHERE lead_id=$1`, [lead.id]))[0].n);
      const sent = Number((await app.db.query(`SELECT count(*)::int AS n FROM events WHERE lead_id=$1 AND kind='message_sent'`, [lead.id]))[0].n);
      return { approvals: n, sent };
    };
    expect(await send()).toMatchObject({ approvals: 1, sent: 0 });
    expect((await put({ APPROVAL_MODE: 'off' })).status).toBe(400);
    expect((await health()).approval).toBe('all');
    await put({ APPROVAL_MODE: 'off' }, ['review-off']);
    expect((await health()).approval).toBe('off');
    expect(await send()).toMatchObject({ approvals: 0, sent: 1 });
    await put({ APPROVAL_MODE: 'all' });
    expect(await send()).toMatchObject({ approvals: 1, sent: 0 });
  });
  it('names are used by writer prompts on the next call', async () => {
    await mk();
    const agents = createAgents(new Proxy(app.config.env, { get: (t, p) => (p === 'GEMINI_API_KEY' ? 'g-test' : (t as any)[p]) }) as any);
    const lead: any = { id: 'l', name: 'Riya Sen', email: 'r@x.co', phone: null, status: 'NEW', consent: 'cold', attrs: {}, company: null, createdAt: '' };
    const ctx: any = { lead, timeline: [], now: new Date().toISOString(), stepsDone: { email: 0, whatsapp: 0, voice: 0 }, channelsAvailable: ['email'], playbook: '' };
    outboundHandler = () => { throw new Error('offline'); };
    const act: any = { type: 'send_message', channel: 'email', intent: 'say hello', body: 'hello there' };
    await put({ SENDER_NAME: 'Asha', COMPANY_NAME: 'Zenith' });
    expect((await agents.writer!(ctx, act))!.body).toContain("I'm Asha from Zenith");
    await put({ SENDER_NAME: 'Bina' });
    expect((await agents.writer!(ctx, act))!.body).toContain("I'm Bina from Zenith");
  });
});

describe('playbook', () => {
  beforeEach(() => mk());
  it('saves versions, restores, enforces the size limit, and agents read the new text on the next call', async () => {
    let seen = '';
    const e2 = new Engine({ db: app.db, adapters: { email: new FakeAdapter('email') }, approval: 'all', playbook: () => app.config.playbook(), strategist: async (ctx) => { seen = ctx.playbook; return { actions: [{ type: 'complete', reason: 'x' } as any], rationale: 'x' }; } });
    const lead = await e2.createLead({ name: 'P', email: 'p@x.co', consent: 'cold', wakeAt: null });
    expect(await (await call('GET', '/admin/playbook')).json()).toMatchObject({ text: '', source: 'none', versions: [] });
    const a = await (await call('PUT', '/admin/playbook', { text: 'Offer A' })).json() as any;
    expect(a.ok).toBe(true);
    await e2.processLead(lead.id, 'x');
    expect(seen).toContain('Offer A');
    const b = await (await call('PUT', '/admin/playbook', { text: 'Offer B' })).json() as any;
    const g = await (await call('GET', '/admin/playbook')).json() as any;
    expect(g).toMatchObject({ text: 'Offer B', source: 'saved' });
    expect(g.versions.map((v: any) => v.id)).toEqual([b.id, a.id]);
    expect((await call('POST', '/admin/playbook/restore', { id: a.id })).status).toBe(200);
    expect(loadPlaybook(app.config.env as any)).toBe('Offer A');
    expect((await call('POST', '/admin/playbook/restore', { id: 99999 })).status).toBe(404);
    expect((await call('PUT', '/admin/playbook', { text: 'x'.repeat(20_001) })).status).toBe(400);
    expect((await call('PUT', '/admin/playbook', { text: 'ok' + String.fromCharCode(0) })).status).toBe(400);
    expect((await call('PUT', '/admin/playbook', { text: '   ' })).status).toBe(400);
    expect((await call('PUT', '/admin/playbook', { text: 'x'.repeat(20_000) })).status).toBe(200);
  });
});

describe('emailingagents connect over the API', () => {
  let fake: FakeEA;
  beforeEach(async () => {
    fake = new FakeEA();
    outboundHandler = (url, init) => fake.fetch(url, init);
    await mk({ PUBLIC_URL: undefined });
  });
  const connect = async (body: Record<string, unknown> = {}) => { const r = await call('POST', '/admin/settings/email/connect', { adminKey: ADMIN, brand: 'Acme Corp', publicUrl: 'https://gtm.example.com', ...body }); return { status: r.status, body: (await r.json()) as any }; };
  const everyText = async () => JSON.stringify(await app.db.query('SELECT * FROM settings')) + JSON.stringify(await app.db.query('SELECT * FROM settings_audit')) + logs.join('\n') + JSON.stringify(await getSettings());

  it('provisions, stores only the scoped results, goes live, never stores or logs the admin key; re-run is idempotent', async () => {
    const r = await connect();
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.steps.map((s: any) => s.name)).toEqual(['Pod', 'Inbox', 'API key', 'Webhook', 'Save settings', 'Go live', 'Checks']);
    expect(r.body.steps.every((s: any) => s.status === 'done')).toBe(true);
    expect(r.body.email).toMatchObject({ live: true, address: expect.stringContaining('@agents.example.com') });
    const rows = await app.db.query<any>('SELECT key FROM settings ORDER BY key');
    expect(rows.map((x) => x.key)).toEqual(['EA_API_KEY', 'EA_INBOX_EMAIL', 'EA_INBOX_ID', 'EA_WEBHOOK_SECRET', 'EMAIL_DAILY_CAP', 'EMAIL_PROVIDER', 'PUBLIC_URL', 'UNSUBSCRIBE_SECRET']);
    expect(app.config.explicit('EMAIL_DAILY_CAP')).toBe('90');
    expect((await health()).dryRun.email).toBe(false);
    const text = await everyText() + JSON.stringify(r.body);
    expect(text).not.toContain(ADMIN);
    expect(text).not.toContain(app.config.explicit('EA_API_KEY')!);
    expect(text).not.toContain(app.config.explicit('EA_WEBHOOK_SECRET')!);
    const keyPerms = fake.keys[0].meta.permissions;
    expect(keyPerms).toHaveLength(5);
    const mutations = fake.mutations().length;
    const again = await connect();
    expect(again.status).toBe(200);
    expect(fake.mutations().length).toBe(mutations); // nothing created twice
    expect(fake.pods).toHaveLength(1); expect(fake.inboxes).toHaveLength(1); expect(fake.keys).toHaveLength(1); expect(fake.hooks).toHaveLength(1);
    expect(await everyText()).not.toContain(ADMIN);
  });
  it('plain errors for bad input and provider problems; never 401; the admin key is redacted', async () => {
    expect((await connect({ adminKey: 'nope' })).status).toBe(400);
    expect((await connect({ brand: '' })).status).toBe(400);
    expect((await connect({ username: 'Bad Name!' })).status).toBe(400);
    expect((await connect({ publicUrl: 'http://x.example.com' })).status).toBe(400);
    expect((await connect({ publicUrl: 'https://localhost' })).status).toBe(400);
    fake.adminValid = false;
    const wrong = await connect();
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toMatch(/admin key was rejected/);
    fake.adminValid = true;
    fake.unverified = true;
    const unv = await connect();
    expect(unv.status).toBe(403);
    expect(unv.body.error).toMatch(/email_unverified/);
    fake.unverified = false;
    fake.inboxError = { status: 402, body: { code: 'plan_limit_exceeded', message: `limit hit for ${ADMIN}`, errors: [{ limit: 'inboxes', current: 3, max: 3, plan: 'free' }] } };
    const lim = await connect({ brand: 'Other Brand' });
    expect(lim.status).toBe(402);
    const text = JSON.stringify(lim.body) + logs.join('\n');
    expect(text).not.toContain(ADMIN);
    expect((await health()).dryRun.email).toBe(true);
  });
});

describe('test call', () => {
  const sarvamEnv = { PUBLIC_URL: 'https://x.example.com' };
  async function live() {
    await mk(sarvamEnv);
    outboundHandler = () => new Response(JSON.stringify({ attempt_id: 'att-1' }), { status: 200 });
    await put({ VOICE_PROVIDER: 'sarvam', SARVAM_API_KEY: 'sk_sarvam_123', SARVAM_ORG_ID: 'o', SARVAM_WORKSPACE_ID: 'w', SARVAM_APP_ID: 'a', SARVAM_APP_VERSION: 1, SARVAM_CONNECTION_ID: 'c', SARVAM_AGENT_PHONE_NUMBER: '+918012345678' });
    expect((await health()).dryRun.voice).toBe(false);
  }
  const tc = async (to: unknown) => { const r = await call('POST', '/admin/setup/test-call', { to }); return { status: r.status, body: (await r.json()) as any }; };

  it('refuses in test mode, validates the number, places ONE call, rate limits 3 per 10 minutes', async () => {
    await mk();
    expect((await tc('+919876543210')).status).toBe(409);
    expect(outbound).toHaveLength(0);
    await app.close(); await live();
    expect((await tc('9876543210')).status).toBe(400);
    expect((await tc('+919876543210,+919876543211')).status).toBe(400);
    expect((await tc(['+919876543210'])).status).toBe(400);
    const before = outbound.length;
    const r = await tc('+919876543210');
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.message).toMatch(/test call/i);
    expect(outbound.length - before).toBe(1);
    const sent = JSON.parse(String(outbound[outbound.length - 1]!.init!.body));
    expect(JSON.stringify(sent)).toContain('+919876543210');
    expect((await tc('+919876543210')).status).toBe(200);
    expect((await tc('+919876543210')).status).toBe(200);
    expect((await tc('+919876543210')).status).toBe(429);
  });
  it('refuses while paused and reports provider failures as 502, not 401', async () => {
    await live();
    await call('POST', '/admin/pause');
    expect((await tc('+919876543210')).status).toBe(409);
    await call('POST', '/admin/resume');
    outboundHandler = () => new Response(JSON.stringify({ message: 'bad key' }), { status: 401 });
    const r = await tc('+919876543210');
    expect(r.status).toBe(502);
    expect(r.body.error).toBeTruthy();
  });
  it('leaves no trace: no lead, event, wake-up or count, and a late result webhook is ignored', async () => {
    await live();
    await tc('+919876543210');
    for (const t of ['leads', 'events', 'wakeups', 'approvals', 'handoffs', 'deferred_sends']) expect(Number((await app.db.query(`SELECT count(*)::int AS n FROM ${t}`))[0].n), t).toBe(0);
    const conv = await (await call('GET', '/admin/conversations')).json() as any;
    expect(conv.total).toBe(0);
    const today = await (await call('GET', '/admin/today')).json() as any;
    expect(today.counts).toMatchObject({ newLeadsToday: 0, talkingNow: 0 });
    const dash = await (await call('GET', '/admin/dashboard')).json() as any;
    expect(dash.report.funnel?.leads ?? 0).toBe(0);
    const secret = app.config.explicit('SARVAM_WEBHOOK_SECRET')!;
    const hook = await realFetch(`${base}/webhooks/sarvam?secret=${secret}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ attempt_id: 'att-1', status: 'completed', metadata: { lead_id: 'setup-test-xyz' } }) });
    expect(hook.status).toBe(200);
    await app.settled();
    expect(Number((await app.db.query('SELECT count(*)::int AS n FROM events'))[0].n)).toBe(0);
    expect(Number((await app.db.query('SELECT count(*)::int AS n FROM wakeups'))[0].n)).toBe(0);
  });
});
