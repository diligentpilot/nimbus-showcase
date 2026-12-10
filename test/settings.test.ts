import { describe, it, expect, vi } from 'vitest';
import { openDb } from '../src/db.js';
import { decryptValue, encryptValue, parseKey } from '../src/settings/crypto.js';
import { SettingsStore, SecretsLocked } from '../src/settings/store.js';
import { Config } from '../src/settings/config.js';
import { FIELD_BY_KEY, FIELDS, validateValue } from '../src/settings/schema.js';
import { loadPlaybook } from '../src/agents/index.js';

const KEY_HEX = 'ab'.repeat(32);
const KEY = parseKey(KEY_HEX)!;
const OTHER = parseKey('cd'.repeat(32))!;

describe('crypto', () => {
  it('round-trips and uses a fresh IV every time with the v1 prefix', () => {
    const a = encryptValue('re_secret_value', KEY, 'RESEND_API_KEY');
    const b = encryptValue('re_secret_value', KEY, 'RESEND_API_KEY');
    expect(a.startsWith('v1:')).toBe(true);
    expect(a).not.toBe(b);
    expect(a).not.toContain('re_secret_value');
    expect(decryptValue(a, KEY, 'RESEND_API_KEY')).toBe('re_secret_value');
  });
  it('detects tampering, a wrong key, a moved row and unknown formats', () => {
    const a = encryptValue('hello', KEY, 'K');
    const parts = a.split(':');
    const ct = Buffer.from(parts[3]!, 'base64'); ct[0] = ct[0]! ^ 1;
    expect(() => decryptValue([parts[0], parts[1], parts[2], ct.toString('base64')].join(':'), KEY, 'K')).toThrow();
    expect(() => decryptValue(a, OTHER, 'K')).toThrow();
    expect(() => decryptValue(a, KEY, 'OTHER_ROW')).toThrow();
    expect(() => decryptValue('v2:x:y:z', KEY, 'K')).toThrow();
    expect(() => decryptValue('plain', KEY, 'K')).toThrow();
  });
  it('only accepts 64 hex characters as a key', () => {
    expect(parseKey('short')).toBeNull();
    expect(parseKey('zz'.repeat(32))).toBeNull();
    expect(parseKey(undefined)).toBeNull();
    expect(parseKey(KEY_HEX)).not.toBeNull();
  });
});

describe('store', () => {
  it('sets, clears and audits key names and actions only; secrets are encrypted at rest', async () => {
    const db = await openDb();
    const st = new SettingsStore(db, KEY_HEX);
    await st.set('COMPANY_NAME', 'Acme Pvt');
    await st.set('RESEND_API_KEY', 're_live_SECRET_123');
    await st.clear('COMPANY_NAME');
    const rows = await db.query<any>('SELECT * FROM settings');
    expect(rows.map((r) => r.key)).toEqual(['RESEND_API_KEY']);
    expect(rows[0].is_secret).toBe(true);
    expect(rows[0].value).not.toContain('SECRET');
    const audit = await db.query<any>('SELECT key, action FROM settings_audit ORDER BY id');
    expect(audit).toEqual([{ key: 'COMPANY_NAME', action: 'set' }, { key: 'RESEND_API_KEY', action: 'set' }, { key: 'COMPANY_NAME', action: 'clear' }]);
    expect(JSON.stringify(await db.query('SELECT * FROM settings_audit'))).not.toContain('Acme');
    expect(JSON.stringify(await db.query('SELECT * FROM settings_audit'))).not.toContain('SECRET');
    expect((await st.loadAll()).get('RESEND_API_KEY')?.value).toBe('re_live_SECRET_123');
    await db.close();
  });
  it('a wrong or rotated key never crashes: the secret reads as unset with a warning that holds no value', async () => {
    const db = await openDb();
    await new SettingsStore(db, KEY_HEX).set('RESEND_API_KEY', 're_live_SECRET_123');
    await new SettingsStore(db, KEY_HEX).set('COMPANY_NAME', 'Acme');
    const warns: string[] = [];
    const rotated = new SettingsStore(db, 'cd'.repeat(32), (m) => warns.push(m));
    const all = await rotated.loadAll();
    expect(all.has('RESEND_API_KEY')).toBe(false);
    expect(all.get('COMPANY_NAME')?.value).toBe('Acme');
    expect(warns.join()).toContain('RESEND_API_KEY');
    expect(warns.join()).not.toContain('SECRET_123');
    expect([...rotated.unreadable]).toEqual(['RESEND_API_KEY']);
    const none = new SettingsStore(db, undefined, () => undefined);
    expect((await none.loadAll()).has('RESEND_API_KEY')).toBe(false);
    await db.close();
  });
  it('without a key secrets are read-only but plain settings still save', async () => {
    const db = await openDb();
    const st = new SettingsStore(db, undefined);
    expect(st.secretsEditable).toBe(false);
    expect(st.keyProblem).toMatch(/SETTINGS_ENCRYPTION_KEY/);
    await expect(st.set('RESEND_API_KEY', 'x')).rejects.toBeInstanceOf(SecretsLocked);
    await st.set('COMPANY_NAME', 'Acme');
    expect((await st.loadAll()).get('COMPANY_NAME')?.value).toBe('Acme');
    await db.close();
  });
  it('keeps the last 20 playbook versions, newest is current', async () => {
    const db = await openDb();
    const st = new SettingsStore(db, KEY_HEX);
    for (let i = 1; i <= 23; i++) await st.savePlaybook(`version ${i}`);
    expect((await st.latestPlaybook())!.text).toBe('version 23');
    const v = await st.playbookVersions();
    expect(v).toHaveLength(20);
    expect(v[19]!.preview).toBe('version 4');
    expect(await st.restorePlaybook(v[19]!.id)).not.toBeNull();
    expect((await st.latestPlaybook())!.text).toBe('version 4');
    expect(await st.restorePlaybook(999999)).toBeNull();
    await db.close();
  });
});

describe('config precedence: saved > server env > default', () => {
  it('resolves, reports the source and refreshes on reload', async () => {
    const db = await openDb();
    const cfg = await Config.create(db, { COMPANY_NAME: 'FromEnv', SENDER_NAME: 'EnvSender', SETTINGS_ENCRYPTION_KEY: KEY_HEX, OTHER_KEY: 'x' });
    expect(cfg.get('COMPANY_NAME')).toBe('FromEnv');
    expect(cfg.source('COMPANY_NAME')).toBe('server');
    expect(cfg.get('WHATSAPP_MODE')).toBe('cloud');
    expect(cfg.source('WHATSAPP_MODE')).toBe('default');
    expect(cfg.source('FOUNDER_NAME')).toBe('unset');
    await cfg.store.set('COMPANY_NAME', 'Saved');
    await cfg.reload();
    expect(cfg.get('COMPANY_NAME')).toBe('Saved');
    expect(cfg.source('COMPANY_NAME')).toBe('saved');
    expect(cfg.env.COMPANY_NAME).toBe('Saved');
    expect(cfg.env.OTHER_KEY).toBe('x');
    // defaults are for display only: the env view never invents values
    expect(cfg.env.WHATSAPP_MODE).toBeUndefined();
    await cfg.store.clear('COMPANY_NAME');
    await cfg.reload();
    expect(cfg.get('COMPANY_NAME')).toBe('FromEnv');
    expect(cfg.snapshot().COMPANY_NAME).toEqual({ value: 'FromEnv', isSet: true, source: 'server' });
    await cfg.store.set('RESEND_API_KEY', 're_secret_zzz');
    await cfg.reload();
    expect(cfg.snapshot().RESEND_API_KEY).toEqual({ value: null, isSet: true, source: 'saved' });
    expect({ ...cfg.env }.RESEND_API_KEY).toBe('re_secret_zzz');
    await db.close();
  });
  it('the playbook prefers the newest saved version over the file and is read per call', async () => {
    const db = await openDb();
    const cfg = await Config.create(db, { PLAYBOOK_PATH: '/nonexistent/playbook.md' });
    expect(cfg.playbook()).toBe('');
    expect(cfg.playbookSource()).toBe('none');
    await cfg.store.savePlaybook('first'); await cfg.refreshPlaybook();
    expect(loadPlaybook(cfg.env as any)).toBe('first');
    expect(loadPlaybook(cfg.effectiveEnv() as any)).toBe('first');
    await cfg.store.savePlaybook('second'); await cfg.refreshPlaybook();
    expect(loadPlaybook(cfg.env as any)).toBe('second');
    expect(cfg.playbookSource()).toBe('saved');
    await db.close();
  });
  it('webhook URLs derive only for secrets saved from the browser', async () => {
    const db = await openDb();
    const cfg = await Config.create(db, { PUBLIC_URL: 'https://x.example.com', SARVAM_WEBHOOK_SECRET: 'envsecret', SETTINGS_ENCRYPTION_KEY: KEY_HEX });
    expect(cfg.env.SARVAM_WEBHOOK_URL).toBeUndefined(); // env-only behaviour unchanged
    expect(cfg.displayDerived('SARVAM_WEBHOOK_URL')).toBe('https://x.example.com/webhooks/sarvam?secret=envsecret');
    await cfg.store.set('SARVAM_WEBHOOK_SECRET', 'savedsecret'); await cfg.reload();
    expect(cfg.env.SARVAM_WEBHOOK_URL).toBe('https://x.example.com/webhooks/sarvam?secret=savedsecret');
    await db.close();
  });
});

describe('whitelist and validation', () => {
  const v = (k: string, x: unknown) => validateValue(FIELD_BY_KEY.get(k)!, x);
  it('only the documented keys exist; the forbidden ones do not', () => {
    for (const k of ['ADMIN_TOKEN', 'SETTINGS_ENCRYPTION_KEY', 'DATABASE_URL', 'DATABASE_PATH', 'PORT', 'HOST', 'GEMINI_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'EA_BASE_URL', 'ALLOW_INBOUND_DND_CALLS']) expect(FIELD_BY_KEY.has(k)).toBe(false);
    expect(FIELDS.filter((f) => !f.derived).length).toBe(46); // 46: the three MAILBOX_ keys added in unit 19
  });
  it('urls: https only, http only for localhost, no credentials', () => {
    expect(v('PUBLIC_URL', 'https://a.example.com/')).toEqual({ ok: true, value: 'https://a.example.com' });
    expect(v('PUBLIC_URL', 'http://localhost:8080')).toEqual({ ok: true, value: 'http://localhost:8080' });
    expect(v('PUBLIC_URL', 'http://a.example.com').ok).toBe(false);
    expect(v('PUBLIC_URL', 'ftp://a.example.com').ok).toBe(false);
    expect(v('PUBLIC_URL', 'not a url').ok).toBe(false);
    expect(v('PUBLIC_URL', 'https://u:p@a.example.com').ok).toBe(false);
  });
  it('numbers, selects, bools, dates, phones, control characters, length', () => {
    expect(v('EMAIL_DAILY_CAP', 1001).ok).toBe(false);
    expect(v('EMAIL_DAILY_CAP', -1).ok).toBe(false);
    expect(v('EMAIL_DAILY_CAP', 1.5).ok).toBe(false);
    expect(v('EMAIL_DAILY_CAP', '90')).toEqual({ ok: true, value: '90' });
    expect(v('CONTACT_WINDOW_END', 25).ok).toBe(false);
    expect(v('EMAIL_PROVIDER', 'gmail').ok).toBe(false);
    expect(v('ALLOW_COLD_WHATSAPP', 'maybe').ok).toBe(false);
    expect(v('ALLOW_COLD_WHATSAPP', true)).toEqual({ ok: true, value: 'true' });
    expect(v('WHATSAPP_WARMUP_START', '2026-02-30').ok).toBe(false);
    expect(v('WHATSAPP_WARMUP_START', '2026-11-14').ok).toBe(true);
    expect(v('VOICE_FROM_NUMBER', '9876543210').ok).toBe(false);
    expect(v('VOICE_FROM_NUMBER', '+919876543210').ok).toBe(true);
    expect(v('COMPANY_NAME', 'Ac\nme').ok).toBe(false);
    expect(v('COMPANY_NAME', 'Ac\u0000me').ok).toBe(false);
    expect(v('COMPANY_NAME', 'x'.repeat(501)).ok).toBe(false);
    expect(v('RESEND_API_KEY', 'has space').ok).toBe(false);
    expect(v('EMAIL_FROM', 'Acme <hello@acme.com>').ok).toBe(true);
    expect(v('EMAIL_FROM', 'nope').ok).toBe(false);
  });
});
vi.fn();
