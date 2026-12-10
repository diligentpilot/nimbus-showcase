/** Unit 7.1: per-workspace voice profiles (storage, encryption, isolation), readiness and status, the operator CLI, the webhook URL and the webhook route's fail-closed rules. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db.js';
import { buildApp, type App } from '../src/server.js';
import { VoiceProfiles, maskNumber, profileReadiness, validateProfileInput, voiceStatus } from '../src/voice/profiles.js';
import { workspaceSarvamWebhookUrl } from '../src/voice/config.js';
import { runVoiceCli, parseVoiceArgs } from '../src/cli/voice.js';
import { SecretsLocked } from '../src/settings/store.js';
import { callWebhook } from './helpers-sarvam-mock.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const KEY = 'ab'.repeat(32);
const base = { appId: 'app_1', appVersion: 2, connectionId: 'conn_1', agentPhoneNumber: '+918012345678' };
let db: Db;
beforeEach(async () => {
  db = await openDb();
  for (const [id, key] of [['ws_a', 'keyA_aaaaaaaaaaaaaaaaaaaaaa'], ['ws_b', 'keyB_bbbbbbbbbbbbbbbbbbbbbb']]) await db.query(`INSERT INTO workspaces (id, name, slug, webhook_key) VALUES ($1,$1,$1,$2)`, [id, key]);
});
afterEach(async () => { await db.close(); });

describe('profile storage', () => {
  it('keeps several profiles per workspace with one default; the first becomes the default and --default moves it', async () => {
    const s = new VoiceProfiles(db, KEY);
    const a = await s.upsert('ws_a', { ...base, name: 'Hindi reminder', purpose: ['Reminders', 'hindi'] });
    expect(a).toMatchObject({ ok: true, created: true, profile: { name: 'Hindi reminder', isDefault: true, purpose: ['reminders', 'hindi'], apiKeyRef: 'platform', hasOwnKey: false, appVersion: 2 } });
    await s.upsert('ws_a', { ...base, name: 'Sales', appId: 'app_sales' });
    expect((await s.list('ws_a')).map((p) => [p.name, p.isDefault])).toEqual([['Hindi reminder', true], ['Sales', false]]);
    await s.upsert('ws_a', { ...base, name: 'Sales', appId: 'app_sales', isDefault: true });
    expect((await s.list('ws_a')).map((p) => [p.name, p.isDefault])).toEqual([['Sales', true], ['Hindi reminder', false]]);
    expect((await s.resolve('ws_a'))!.name).toBe('Sales');
    expect((await s.resolve('ws_a', 'hindi REMINDER'))!.name).toBe('Hindi reminder'); // by name, any case
    expect(await s.resolve('ws_a', 'nope')).toBeNull();
    // updating by name replaces (case-insensitive), it does not duplicate
    const upd = await s.upsert('ws_a', { ...base, name: 'sales', appId: 'app_sales_v2', appVersion: 5 });
    expect(upd).toMatchObject({ ok: true, created: false, profile: { name: 'Sales', appId: 'app_sales_v2', appVersion: 5, isDefault: true } });
    expect(await s.list('ws_a')).toHaveLength(2);
    // removing the default promotes the oldest remaining one
    expect(await s.remove('ws_a', 'Sales')).toBe(true);
    expect((await s.list('ws_a')).map((p) => [p.name, p.isDefault])).toEqual([['Hindi reminder', true]]);
    expect(await s.remove('ws_a', 'Sales')).toBe(false);
    expect(await s.setDefault('ws_a', 'Hindi reminder')).toBe(true);
    expect(await s.setDefault('ws_a', 'missing')).toBe(false);
  });

  it('a single profile is the default even with no flag, and resolve picks it', async () => {
    const s = new VoiceProfiles(db, KEY);
    await s.upsert('ws_b', { ...base, name: 'Only one' });
    expect((await s.resolve('ws_b'))!.name).toBe('Only one');
    expect(await s.resolve('ws_a')).toBeNull();
  });

  it('validates what an operator types', () => {
    const bad = (o: object) => { const r = validateProfileInput({ ...base, name: 'X', ...o } as any); return r.ok ? [] : r.errors.join('|'); };
    expect(bad({ agentPhoneNumber: '9876543210' })).toMatch(/E\.164/);
    expect(bad({ agentPhoneNumber: '+0123' })).toMatch(/E\.164/);
    expect(bad({ name: '   ' })).toMatch(/name is required/);
    expect(bad({ appId: '' })).toMatch(/app id/);
    expect(bad({ connectionId: '' })).toMatch(/connection id/);
    expect(bad({ appVersion: 0 })).toMatch(/app version/);
    expect(bad({ purpose: ['Has Space'] })).toMatch(/purpose tag/);
    expect(bad({ apiKeyRef: 'platform', apiKey: 'k' })).toMatch(/cannot also carry/);
    expect(bad({ agentPhoneNumber: '+91 80 1234 5678' })).toEqual([]); // spaces are tolerated
    expect(maskNumber('+918012345678')).toBe('+91••••5678');
    expect(maskNumber('')).toBe('');
  });
});

describe('secrets', () => {
  it('an own key is stored encrypted, never returned, bound to its workspace and profile, and unreadable with another encryption key', async () => {
    const s = new VoiceProfiles(db, KEY);
    const r = await s.upsert('ws_a', { ...base, name: 'Sales', apiKeyRef: 'own', apiKey: 'sk-secret-own-key-123' });
    expect(r.ok && r.profile.hasOwnKey).toBe(true);
    expect(JSON.stringify(await s.list('ws_a'))).not.toContain('sk-secret');
    const raw = (await db.query<any>(`SELECT api_key_enc FROM voice_profiles WHERE workspace_id='ws_a' AND name='Sales'`))[0].api_key_enc as string;
    expect(raw).toMatch(/^v1:/);
    expect(raw).not.toContain('sk-secret');
    expect(await s.ownKey('ws_a', 'Sales')).toBe('sk-secret-own-key-123');
    // a copied ciphertext does not decrypt in another workspace or under another profile name
    await s.upsert('ws_b', { ...base, name: 'Sales', apiKeyRef: 'own', apiKey: 'sk-b' });
    await db.query(`UPDATE voice_profiles SET api_key_enc=$1 WHERE workspace_id='ws_b' AND name='Sales'`, [raw]);
    expect(await s.ownKey('ws_b', 'Sales')).toBeNull();
    await s.upsert('ws_a', { ...base, name: 'Other', apiKeyRef: 'own', apiKey: 'sk-other' });
    await db.query(`UPDATE voice_profiles SET api_key_enc=$1 WHERE workspace_id='ws_a' AND name='Other'`, [raw]);
    expect(await s.ownKey('ws_a', 'Other')).toBeNull();
    expect(await new VoiceProfiles(db, 'cd'.repeat(32)).ownKey('ws_a', 'Sales')).toBeNull();
    // leaving the key out of an update keeps it; switching to the platform key drops it
    await s.upsert('ws_a', { ...base, name: 'Sales', apiKeyRef: 'own', appVersion: 9 });
    expect(await s.ownKey('ws_a', 'Sales')).toBe('sk-secret-own-key-123');
    await s.upsert('ws_a', { ...base, name: 'Sales', apiKeyRef: 'platform' });
    expect(await s.ownKey('ws_a', 'Sales')).toBeNull();
    expect((await s.get('ws_a', 'Sales'))!.hasOwnKey).toBe(false);
  });

  it('refuses to store an own key without an encryption key, and an own-key profile without a key', async () => {
    await expect(new VoiceProfiles(db, undefined).upsert('ws_a', { ...base, name: 'Sales', apiKeyRef: 'own', apiKey: 'k' })).rejects.toBeInstanceOf(SecretsLocked);
    expect(await new VoiceProfiles(db, KEY).upsert('ws_a', { ...base, name: 'Sales', apiKeyRef: 'own' })).toMatchObject({ ok: false });
  });
});

describe('workspace isolation of profiles', () => {
  it('A cannot list, get, resolve or count B\'s profiles or calls', async () => {
    const s = new VoiceProfiles(db, KEY);
    await s.upsert('ws_a', { ...base, name: 'A voice' });
    await s.upsert('ws_b', { ...base, name: 'B voice', appId: 'app_b' });
    expect((await s.list('ws_a')).map((p) => p.name)).toEqual(['A voice']);
    expect(await s.get('ws_a', 'B voice')).toBeNull();
    expect(await s.resolve('ws_a', 'B voice')).toBeNull();
    const env = { SARVAM_API_KEY: 'k', SARVAM_ORG_ID: 'o', SARVAM_WORKSPACE_ID: 'w', SARVAM_WEBHOOK_SECRET: 's', PUBLIC_URL: 'https://x.test', SETTINGS_ENCRYPTION_KEY: KEY };
    const sa = await voiceStatus(db, env, 'ws_a', new Date(Date.now() - 86_400_000));
    expect(sa.profiles.map((p) => p.name)).toEqual(['A voice']);
    expect(await db.query(`SELECT 1 FROM voice_profiles WHERE workspace_id='ws_a' AND name='B voice'`)).toHaveLength(0);
  });
});

describe('readiness and status', () => {
  const full = { SARVAM_API_KEY: 'k', SARVAM_ORG_ID: 'o', SARVAM_WORKSPACE_ID: 'w', SARVAM_WEBHOOK_SECRET: 's', PUBLIC_URL: 'https://x.test', SETTINGS_ENCRYPTION_KEY: KEY };

  it('says exactly what is missing for the operator', async () => {
    const s = new VoiceProfiles(db, KEY);
    const p = (await s.upsert('ws_a', { ...base, name: 'V' }) as any).profile;
    expect(profileReadiness(p, full)).toEqual({ ready: true, problems: [] });
    const r = profileReadiness(p, {});
    expect(r.ready).toBe(false);
    expect(r.problems.join('|')).toMatch(/SARVAM_API_KEY[\s\S]*org id[\s\S]*workspace id[\s\S]*SARVAM_WEBHOOK_SECRET[\s\S]*PUBLIC_URL/);
    // a profile with its own ids does not need the platform ids
    const own = (await s.upsert('ws_a', { ...base, name: 'W', orgId: 'org', sarvamWorkspaceId: 'sw', apiKeyRef: 'own', apiKey: 'k' }) as any).profile;
    expect(profileReadiness(own, { SARVAM_WEBHOOK_SECRET: 's', PUBLIC_URL: 'https://x.test', SETTINGS_ENCRYPTION_KEY: KEY }).ready).toBe(true);
    expect(profileReadiness(own, { SARVAM_WEBHOOK_SECRET: 's', PUBLIC_URL: 'https://x.test' }).problems.join()).toMatch(/SETTINGS_ENCRYPTION_KEY/);
  });

  it('none / incomplete / ready, with calls today, last call and last failure in plain words', async () => {
    const s = new VoiceProfiles(db, KEY);
    const dayStart = new Date('2026-11-02T00:00:00Z');
    expect(await voiceStatus(db, full, 'ws_a', dayStart)).toMatchObject({ state: 'none', primary: null, callsToday: 0 });
    await s.upsert('ws_a', { ...base, name: 'Hindi reminder' });
    expect(await voiceStatus(db, { ...full, SARVAM_API_KEY: undefined }, 'ws_a', dayStart)).toMatchObject({ state: 'incomplete', problems: [expect.stringMatching(/SARVAM_API_KEY/)] });
    await db.query(`INSERT INTO leads (workspace_id, id, name) VALUES ('ws_a','l1','L')`);
    const ev = (kind: string, ts: string, p: object) => db.query(`INSERT INTO events (workspace_id, lead_id, ts, kind, channel, direction, payload) VALUES ('ws_a','l1',$1::timestamptz,$2,'voice','out',$3::jsonb)`, [ts, kind, JSON.stringify(p)]);
    await ev('call_queued', '2026-11-02T05:00:00Z', {}); await ev('call_queued', '2026-11-02T05:01:00Z', {}); await ev('call_placed', '2026-11-02T05:02:00Z', {});
    await ev('call_queued', '2026-11-01T05:00:00Z', {}); // yesterday
    await ev('call_ended', '2026-11-02T06:00:00Z', { outcome: 'failed' });
    await ev('call_ended', '2026-11-02T06:05:00Z', { outcome: 'busy' }); // busy is not a failure
    const st = await voiceStatus(db, full, 'ws_a', dayStart);
    expect(st).toMatchObject({ state: 'ready', callsToday: 3, queuedToday: 2, failuresToday: 1, primary: { name: 'Hindi reminder', numberMasked: '+91••••5678' }, lastCallAt: '2026-11-02T06:05:00.000Z', lastFailure: { reason: 'A call could not connect' } });
    expect(JSON.stringify(st)).not.toMatch(/app_1|conn_1/); // no provider ids
  });
});

describe('the webhook URL', () => {
  it('is the workspace key path plus the platform secret, hidden unless asked', () => {
    const env = { PUBLIC_URL: 'https://app.example.com/', SARVAM_WEBHOOK_SECRET: 'a b&c' };
    expect(workspaceSarvamWebhookUrl(env, 'keyK', true)).toBe('https://app.example.com/webhooks/w/keyK/sarvam?secret=a%20b%26c');
    const hidden = workspaceSarvamWebhookUrl(env, 'keyK');
    expect(hidden).toContain('/webhooks/w/keyK/sarvam?secret=');
    expect(hidden).not.toContain('a%20b');
    expect(workspaceSarvamWebhookUrl({}, 'keyK', true)).toMatch(/^<PUBLIC_URL>\/webhooks\/w\/keyK\/sarvam\?secret=<set SARVAM_WEBHOOK_SECRET/);
  });
});

// ------------------------------------------------------------------------------------------------------------------------ CLI
describe('operator CLI: npm run voice', () => {
  const ENV = { SETTINGS_ENCRYPTION_KEY: KEY, PUBLIC_URL: 'https://app.example.com', SARVAM_WEBHOOK_SECRET: 'whsec-cli-secret', SARVAM_API_KEY: 'sk-platform-cli', SARVAM_ORG_ID: 'org1', SARVAM_WORKSPACE_ID: 'sw1', MY_SARVAM_KEY: 'sk-own-from-env-777' } as Record<string, string | undefined>;
  async function cli(args: string, o: { env?: Record<string, string | undefined>; stdin?: string } = {}) {
    const lines: string[] = [];
    const code = await runVoiceCli((args.match(/"[^"]*"|\S+/g) ?? []).map((a) => a.replace(/^"|"$/g, '')), { db, env: o.env ?? ENV, out: (s) => lines.push(s), ...(o.stdin !== undefined ? { stdin: async () => o.stdin! } : {}), now: () => new Date('2026-11-26T10:00:00Z') });
    return { code, out: lines.join('\n') };
  }
  const SET = 'set --workspace ws_a --name "Hindi reminder" --app-id app_hi --app-version 3 --connection-id conn_9 --number +918012345678';
  const profiles = () => db.query<any>(`SELECT * FROM voice_profiles`);
  const audits = () => db.query<any>(`SELECT * FROM audit_log WHERE action LIKE 'voice.%' ORDER BY id`);

  it('set is a dry run until --yes; then it writes one profile and one audit row (names and booleans only)', async () => {
    const dry = await cli(`${SET} --purpose reminders,hindi`);
    expect(dry.code).toBe(0);
    expect(dry.out).toMatch(/CREATE profile "Hindi reminder" in ws_a/);
    expect(dry.out).toMatch(/DRY RUN: nothing was written/);
    expect(await profiles()).toHaveLength(0);
    expect(await audits()).toHaveLength(0);
    const done = await cli(`${SET} --purpose reminders,hindi --platform-key --yes`);
    expect(done.code).toBe(0);
    expect(done.out).toMatch(/Saved profile "Hindi reminder" in ws_a \(default\)/);
    expect(done.out).toMatch(/webhook-url --workspace ws_a --reveal/);
    const rows = await profiles();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ workspace_id: 'ws_a', name: 'Hindi reminder', app_id: 'app_hi', app_version: 3, connection_id: 'conn_9', api_key_ref: 'platform', is_default: true });
    const a = await audits();
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ action: 'voice.profile_set', workspace_id: 'ws_a', target_type: 'voice_profile', target_id: 'Hindi reminder', actor_type: 'system', actor_id: 'voice-cli' });
    expect(a[0].meta).toMatchObject({ created: true, apiKeyRef: 'platform', keyChanged: false, isDefault: true });
    // a second run updates, it does not duplicate
    expect((await cli(`${SET} --app-version 4 --yes`)).out).toMatch(/UPDATE profile/);
    expect((await profiles())).toHaveLength(1);
    expect((await profiles())[0].app_version).toBe(4);
  });

  it('a secret comes only from the named environment variable or stdin, is stored encrypted, and never appears in any output, audit row or table', async () => {
    const r = await cli(`${SET} --api-key-env MY_SARVAM_KEY --yes`);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/own key \(read from \$MY_SARVAM_KEY, stored encrypted, never shown\)/);
    expect(r.out).not.toContain('sk-own-from-env-777');
    const row = (await profiles())[0];
    expect(row).toMatchObject({ api_key_ref: 'own' });
    expect(row.api_key_enc).toMatch(/^v1:/);
    expect(JSON.stringify(row)).not.toContain('sk-own-from-env');
    expect(JSON.stringify(await audits())).not.toContain('sk-own-from-env');
    expect(await new VoiceProfiles(db, KEY).ownKey('ws_a', 'Hindi reminder')).toBe('sk-own-from-env-777');
    // list never prints it either
    expect((await cli('list')).out).not.toContain('sk-own');
    expect((await cli('list')).out).toMatch(/ws_a \(ws_a\)  Hindi reminder  app app_hi v3  \+918012345678  key:own \(stored\)  DEFAULT/);
    // stdin
    const s = await cli(`${SET.replace('Hindi reminder', 'Sales')} --api-key-stdin --yes`, { stdin: 'sk-from-stdin-555\n' });
    expect(s.code).toBe(0);
    expect(s.out).toContain('read from stdin');
    expect(s.out).not.toContain('sk-from-stdin-555');
    expect(await new VoiceProfiles(db, KEY).ownKey('ws_a', 'Sales')).toBe('sk-from-stdin-555');
    // an unset variable, two sources, or no encryption key are refused with nothing written
    const n = (await profiles()).length;
    expect((await cli(`${SET} --api-key-env NOT_SET_ANYWHERE --yes`)).code).toBe(2);
    expect((await cli(`${SET} --api-key-env MY_SARVAM_KEY --platform-key --yes`)).code).toBe(2);
    const locked = await cli(`${SET} --api-key-env MY_SARVAM_KEY --yes`, { env: { ...ENV, SETTINGS_ENCRYPTION_KEY: undefined } });
    expect(locked.code).toBe(1);
    expect(locked.out).toMatch(/SETTINGS_ENCRYPTION_KEY/);
    expect((await profiles())).toHaveLength(n);
  });

  it('a secret on the command line is refused and never echoed', async () => {
    for (const flag of ['--api-key sk-argv-secret-1', '--secret=sk-argv-secret-1', '--key sk-argv-secret-1', '--token sk-argv-secret-1']) {
      const r = await cli(`${SET} ${flag} --yes`);
      expect(r.code, flag).toBe(2);
      expect(r.out).toMatch(/never pass a secret on the command line/);
      expect(r.out).not.toContain('sk-argv-secret-1');
    }
    expect(await profiles()).toHaveLength(0);
    expect(parseVoiceArgs(['set', '--api-key', 'x']).errors).toHaveLength(1);
  });

  it('refuses the default workspace unless --allow-default, an unknown workspace, bad input and unknown options', async () => {
    const d = await cli(`set --workspace default --name X --app-id a --connection-id c --number +918012345678 --platform-key --yes`);
    expect(d.code).toBe(1);
    expect(d.out).toMatch(/legacy default workspace/);
    expect(await profiles()).toHaveLength(0);
    expect((await cli(`set --workspace default --name X --app-id a --connection-id c --number +918012345678 --platform-key --yes --allow-default`)).code).toBe(0);
    expect((await profiles())[0].workspace_id).toBe('default');
    expect((await cli('list --workspace default')).code).toBe(1);
    expect((await cli('test --workspace default')).code).toBe(1);
    expect((await cli('webhook-url --workspace default')).code).toBe(1);
    expect((await cli(`${SET.replace('ws_a', 'nope')} --yes`)).out).toMatch(/no workspace "nope"/);
    expect((await cli('set --name X --yes')).out).toMatch(/--workspace/);
    const bad = await cli(`${SET.replace('+918012345678', '12345')} --yes`);
    expect(bad.code).toBe(2);
    expect(bad.out).toMatch(/E\.164/);
    expect((await cli(`${SET} --frobnicate 1`)).out).toMatch(/unknown option --frobnicate/);
    expect((await cli('')).code).toBe(2);
    // workspaces resolve by slug too
    expect((await cli(`${SET.replace('ws_b', 'x').replace('--workspace ws_a', '--workspace WS_B')} --platform-key --yes`)).code).toBe(0);
    expect((await profiles()).find((r: any) => r.workspace_id === 'ws_b')).toBeTruthy();
  });

  it('list shows every workspace\'s profiles, never the default one unless asked; remove and default are dry runs until --yes and audited', async () => {
    await cli(`${SET} --platform-key --yes`);
    await cli(`${SET.replace('Hindi reminder', 'Sales')} --platform-key --yes`);
    await cli(`${SET.replace('ws_a', 'ws_b')} --platform-key --yes`);
    const all = (await cli('list')).out.split('\n');
    expect(all).toHaveLength(3);
    expect(all.filter((l) => l.startsWith('ws_a'))).toHaveLength(2);
    expect((await cli('list --workspace ws_b')).out.split('\n')).toHaveLength(1);
    expect((await cli('default --workspace ws_a --name Sales')).out).toMatch(/DRY RUN/);
    expect((await profiles()).find((r: any) => r.name === 'Sales' && r.workspace_id === 'ws_a').is_default).toBe(false);
    expect((await cli('default --workspace ws_a --name Sales --yes')).out).toMatch(/now the default/);
    expect((await profiles()).find((r: any) => r.name === 'Sales' && r.workspace_id === 'ws_a').is_default).toBe(true);
    expect((await cli('remove --workspace ws_a --name Sales')).out).toMatch(/DRY RUN/);
    expect(await profiles()).toHaveLength(3);
    expect((await cli('remove --workspace ws_a --name Sales --yes')).code).toBe(0);
    expect((await profiles()).filter((r: any) => r.workspace_id === 'ws_a').map((r: any) => [r.name, r.is_default])).toEqual([['Hindi reminder', true]]);
    expect((await cli('remove --workspace ws_a --name Ghost --yes')).code).toBe(1);
    expect((await audits()).map((a: any) => a.action)).toEqual(['voice.profile_set', 'voice.profile_set', 'voice.profile_set', 'voice.profile_default', 'voice.profile_remove']);
    // workspace B is untouched by operations on A
    expect((await profiles()).filter((r: any) => r.workspace_id === 'ws_b')).toHaveLength(1);
  });

  it('test validates the profile and prints the exact payload it WOULD send, with no network and no secret', async () => {
    await cli(`${SET} --api-key-env MY_SARVAM_KEY --yes`);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const t = await cli('test --workspace ws_a');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(t.code).toBe(0);
    expect(t.out).toMatch(/Ready: calls can go out\./);
    expect(t.out).toContain('/v1/orgs/org1/workspaces/sw1/campaigns');
    expect(t.out).toContain('/cohorts/stream');
    expect(t.out).toContain('"app_id": "app_hi"');
    expect(t.out).toContain('"app_version": 3');
    expect(t.out).toContain('"agent_phone_number": "+918012345678"');
    expect(t.out).toContain('"allowed_start_time": "10:00"');
    expect(t.out).toContain('"user_identifier": "va_0123456789abcdef"');
    expect(t.out).toContain('"user_name": "Asha');
    expect(t.out).toContain('/webhooks/w/'); // the workspace's webhook is in the payload...
    for (const secret of ['sk-own-from-env-777', 'sk-platform-cli', 'whsec-cli-secret']) expect(t.out, secret).not.toContain(secret); // ...without the secret
    // an unfinished setup is reported and exits non-zero
    const bad = await cli('test --workspace ws_a', { env: { SETTINGS_ENCRYPTION_KEY: KEY } });
    expect(bad.code).toBe(1);
    expect(bad.out).toMatch(/NOT ready:[\s\S]*SARVAM_WEBHOOK_SECRET[\s\S]*PUBLIC_URL/);
    expect((await cli('test --workspace ws_b')).out).toMatch(/has no default voice profile/);
    expect((await cli('test --workspace ws_a --profile Ghost')).out).toMatch(/no profile named "Ghost"/);
    fetchSpy.mockRestore();
  });

  it('webhook-url prints the URL to paste into Sarvam, secret redacted unless --reveal', async () => {
    const hidden = await cli('webhook-url --workspace ws_a');
    expect(hidden.out).toContain('https://app.example.com/webhooks/w/keyA_aaaaaaaaaaaaaaaaaaaaaa/sarvam?secret=<secret hidden');
    expect(hidden.out).not.toContain('whsec-cli-secret');
    const shown = await cli('webhook-url --workspace ws_a --reveal');
    expect(shown.out).toContain('https://app.example.com/webhooks/w/keyA_aaaaaaaaaaaaaaaaaaaaaa/sarvam?secret=whsec-cli-secret');
    expect((await cli('webhook-url --workspace ws_a', { env: {} })).out).toMatch(/SARVAM_WEBHOOK_SECRET is not set/);
  });
});

// ------------------------------------------------------------------------------------------------------------------------ HTTP
describe('the per-workspace Sarvam webhook route fails closed', () => {
  let app: App;
  afterEach(async () => { await app?.close(); });
  async function boot(env: Record<string, string>) {
    const ldb = await openDb();
    app = await buildApp({ DATABASE_PATH: 'memory', SETTINGS_ENCRYPTION_KEY: KEY, ...env }, { db: ldb });
    let port = 0;
    for (let p = 18510; p < 18560 && !port; p++) { try { port = await app.listen(p, '127.0.0.1'); } catch { /* port busy */ } }
    await ldb.query(`INSERT INTO workspaces (id, name, slug, webhook_key) VALUES ('ws_h','ws_h','ws_h','keyH_hhhhhhhhhhhhhhhhhhhhhh')`);
    return { ldb, post: (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }) };
  }
  const P = '/webhooks/w/keyH_hhhhhhhhhhhhhhhhhhhhhh/sarvam';

  it('503 with no platform secret (whatever is sent), 401 with a wrong one, 404 for an unknown key; the secret may ride in the query, a header or a bearer', async () => {
    let s = await boot({});
    expect((await s.post(P, callWebhook({ ref: 'va_0123456789abcdef' }), { 'x-webhook-secret': 'anything' })).status).toBe(503);
    expect((await s.post(`${P}?secret=anything`, {})).status).toBe(503);
    await app.close();
    s = await boot({ SARVAM_WEBHOOK_SECRET: 'whsec-http' });
    expect((await s.post(P, {})).status).toBe(401);
    expect((await s.post(`${P}?secret=nope`, {})).status).toBe(401);
    expect((await s.post(`${P}?secret=whsec-http`, {})).status).toBe(200);
    expect((await s.post(P, {}, { 'x-webhook-secret': 'whsec-http' })).status).toBe(200);
    expect((await s.post(P, {}, { authorization: 'Bearer whsec-http' })).status).toBe(200);
    expect((await s.post('/webhooks/w/not-a-key/sarvam?secret=whsec-http', {})).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${(app.server.address() as any).port}${P}?secret=whsec-http`)).status).toBe(404); // GET is not a hook
    // the workspace's OWN settings can never supply the secret
    const { ldb } = s;
    await ldb.query(`INSERT INTO settings (workspace_id, key, value, is_secret) VALUES ('ws_h','SARVAM_WEBHOOK_SECRET','ws-own-secret',false)`);
    expect((await s.post(`${P}?secret=ws-own-secret`, {})).status).toBe(401);
  });
});
