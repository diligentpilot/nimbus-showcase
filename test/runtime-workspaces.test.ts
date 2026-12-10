import { describe, it, expect, afterEach, vi } from 'vitest';
import { openDb } from '../src/db.js';
import { buildApp, type App } from '../src/server.js';
import { SettingsStore } from '../src/settings/store.js';
import type { FakeAdapter } from '../src/channels/fake.js';

vi.setConfig({ testTimeout: 30_000 });

const KEY_HEX = 'cd'.repeat(32);
const DAYTIME = Date.parse('2026-11-02T05:00:00Z'); // Mon 10:30 IST, inside contact hours
const warn = () => undefined;

let app: App | undefined;
afterEach(async () => { await app?.close(); app = undefined; vi.restoreAllMocks(); });

async function setup(env: Record<string, string> = {}) {
  const db = await openDb();
  app = await buildApp({ DATABASE_PATH: 'memory', SETTINGS_ENCRYPTION_KEY: KEY_HEX, ...env }, { db, now: () => new Date(DAYTIME) });
  const port = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const mk = async (id: string, key: string, s: Record<string, string> = {}, paused = false) => {
    await db.query(`INSERT INTO workspaces (id, name, slug, webhook_key, paused) VALUES ($1,$1,$1,$2,$3)`, [id, key, paused]);
    const st = new SettingsStore(db, KEY_HEX, warn, id);
    for (const [k, v] of Object.entries(s)) await st.set(k, v);
  };
  const eng = async (ws: string) => (await app!.runtime.get(ws)).engine;
  const sentEmails = async (ws: string) => ((await app!.runtime.get(ws)).channels.adapters.email as FakeAdapter).sent.length;
  const mkLead = async (ws: string, email: string) => (await eng(ws)).createLead({ name: 'Lead ' + email, email, company: 'Co' });
  const count = async (table: string, ws: string) => Number((await db.query<any>(`SELECT count(*)::int AS n FROM ${table} WHERE workspace_id=$1`, [ws]))[0].n);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { db, base, mk, eng, sentEmails, mkLead, count, post };
}

describe('per-workspace engine runtime (2.6)', () => {
  it('two workspaces with different approval modes run independently through the scheduler', async () => {
    const s = await setup();
    await s.mk('ws_a', 'keyA_aaaaaaaaaaaaaaaaaaaaaa', { APPROVAL_MODE: 'off' });
    await s.mk('ws_b', 'keyB_bbbbbbbbbbbbbbbbbbbbbb', { APPROVAL_MODE: 'all' });
    await s.mkLead('ws_a', 'a@example.com');
    await s.mkLead('ws_b', 'b@example.com');
    expect((await app!.runtime.tick()).ran.sort()).toEqual(['ws_a', 'ws_b']);
    expect(await s.sentEmails('ws_a')).toBe(1);
    expect(await s.sentEmails('ws_b')).toBe(0); // queued for approval instead
    expect(await s.count('approvals', 'ws_b')).toBe(1);
    expect(await s.count('approvals', 'ws_a')).toBe(0);
    // the two engines are distinct and bound to their own workspace
    expect((await s.eng('ws_a')).workspaceId).toBe('ws_a');
    expect(await s.eng('ws_a')).not.toBe(await s.eng('ws_b'));
    expect(await s.eng('ws_a')).toBe(await s.eng('ws_a')); // cached
    // the default engine is untouched
    await expect(app!.runtime.get('default')).resolves.toMatchObject({ engine: app!.engine });
    expect(await s.count('leads', 'default')).toBe(0);
  });

  it('unit 6.6: a new workspace has no approval queue unless it saved one; the legacy default keeps the environment default (all)', async () => {
    const s = await setup(); // APPROVAL_MODE is not set anywhere
    await s.mk('ws_new', 'keyN_nnnnnnnnnnnnnnnnnnnnnn'); // nothing saved
    await s.mk('ws_ask', 'keyK_kkkkkkkkkkkkkkkkkkkkkk', { APPROVAL_MODE: 'all' }); // the owner chose to approve everything
    expect((await app!.runtime.get('ws_new')).approval).toBe('off');
    expect((await app!.runtime.get('ws_ask')).approval).toBe('all');
    expect((await app!.runtime.get('default')).approval).toBe('all'); // legacy default: approvalFromEnv, unchanged
    await s.mkLead('ws_new', 'new@example.com');
    await app!.runtime.tick();
    expect(await s.count('approvals', 'ws_new')).toBe(0); // nothing waits in a queue
  });

  it('a paused workspace is skipped and sends nothing; resuming lets it run', async () => {
    const s = await setup();
    await s.mk('ws_p', 'keyP_pppppppppppppppppppppp', { APPROVAL_MODE: 'off' }, true);
    await s.mk('ws_q', 'keyQ_qqqqqqqqqqqqqqqqqqqqqq', { APPROVAL_MODE: 'off' });
    await s.mkLead('ws_p', 'p@example.com');
    await s.mkLead('ws_q', 'q@example.com');
    expect((await app!.runtime.tick()).ran).toEqual(['ws_q']);
    expect(await s.sentEmails('ws_p')).toBe(0);
    expect(await s.sentEmails('ws_q')).toBe(1);
    expect(Number((await s.db.query<any>(`SELECT count(*)::int AS n FROM wakeups WHERE workspace_id='ws_p' AND status='pending'`))[0].n)).toBe(1);
    await app!.runtime.setPaused('ws_p', false);
    await app!.runtime.tick();
    expect(await s.sentEmails('ws_p')).toBe(1);
  });

  it('a failing workspace does not block another', async () => {
    const s = await setup();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await s.mk('ws_a', 'keyA_aaaaaaaaaaaaaaaaaaaaaa', { APPROVAL_MODE: 'off' });
    await s.mk('ws_b', 'keyB_bbbbbbbbbbbbbbbbbbbbbb', { APPROVAL_MODE: 'off' });
    await s.mkLead('ws_a', 'a@example.com');
    await s.mkLead('ws_b', 'b@example.com');
    (await s.eng('ws_a')).runDueWakeups = async () => { throw new Error('boom'); };
    await app!.runtime.tick();
    expect(await s.sentEmails('ws_a')).toBe(0);
    expect(await s.sentEmails('ws_b')).toBe(1);
  });

  it('a settings change rebuilds that workspace engine (new approval mode) and leaves others alone', async () => {
    const s = await setup();
    await s.mk('ws_a', 'keyA_aaaaaaaaaaaaaaaaaaaaaa', { APPROVAL_MODE: 'all' });
    await s.mk('ws_b', 'keyB_bbbbbbbbbbbbbbbbbbbbbb', { APPROVAL_MODE: 'all' });
    const a1 = await s.eng('ws_a'), b1 = await s.eng('ws_b');
    await new SettingsStore(s.db, KEY_HEX, warn, 'ws_a').set('APPROVAL_MODE', 'off');
    app!.channels.invalidate('ws_a'); // what the settings PUT does
    const a2 = await s.eng('ws_a');
    expect(a2).not.toBe(a1);
    expect((await app!.runtime.get('ws_a')).approval).toBe('off');
    expect(await s.eng('ws_b')).toBe(b1);
  });
});

describe('workspace webhooks (2.6)', () => {
  it('a lead posted to workspace A key creates the lead only in A, using A secret', async () => {
    const s = await setup({ LEADS_WEBHOOK_SECRET: 'legacy-secret' });
    await s.mk('ws_a', 'keyA_aaaaaaaaaaaaaaaaaaaaaa', { LEADS_WEBHOOK_SECRET: 'secret-a', APPROVAL_MODE: 'all' });
    await s.mk('ws_b', 'keyB_bbbbbbbbbbbbbbbbbbbbbb', { LEADS_WEBHOOK_SECRET: 'secret-b' });
    const url = '/webhooks/w/keyA_aaaaaaaaaaaaaaaaaaaaaa/leads';
    expect((await s.post(url, { name: 'Ann', email: 'ann@example.com' })).status).toBe(401);
    expect((await s.post(url, { name: 'Ann', email: 'ann@example.com' }, { 'x-webhook-secret': 'secret-b' })).status).toBe(401); // B's secret does not open A
    expect((await s.post(url, { name: 'Ann', email: 'ann@example.com' }, { 'x-webhook-secret': 'legacy-secret' })).status).toBe(401); // nor does the server's
    const r = await s.post(url, { name: 'Ann', email: 'ann@example.com' }, { 'x-webhook-secret': 'secret-a' });
    expect(r.status).toBe(200);
    await app!.settled();
    expect(await s.count('leads', 'ws_a')).toBe(1);
    expect(await s.count('leads', 'ws_b')).toBe(0);
    expect(await s.count('leads', 'default')).toBe(0);
    // first touch ran with A's own approval mode ('all'): queued, not sent
    expect(await s.count('approvals', 'ws_a')).toBe(1);
    expect(await s.sentEmails('ws_a')).toBe(0);
  });

  it('unknown key answers 404; so does an unknown hook; an unset secret answers 503', async () => {
    const s = await setup({ LEADS_WEBHOOK_SECRET: 'legacy-secret' });
    await s.mk('ws_n', 'keyN_nnnnnnnnnnnnnnnnnnnnnn'); // no secrets of its own
    const a = await s.post('/webhooks/w/not-a-key/leads', { email: 'x@example.com' }, { 'x-webhook-secret': 'legacy-secret' });
    expect(a.status).toBe(404);
    const unknownBody = await a.text();
    const b = await s.post('/webhooks/w/keyN_nnnnnnnnnnnnnnnnnnnnnn/nope', {});
    expect(b.status).toBe(404);
    expect(await b.text()).toBe(unknownBody); // same answer, nothing leaked
    expect((await s.post('/webhooks/w//leads', {})).status).toBe(404);
    // the server env secret is NOT a fallback for a workspace
    expect((await s.post('/webhooks/w/keyN_nnnnnnnnnnnnnnnnnnnnnn/leads', { email: 'x@example.com' }, { 'x-webhook-secret': 'legacy-secret' })).status).toBe(503);
    for (const hook of ['whatsapp', 'email', 'emailingagents', 'voice', 'calcom']) {
      expect((await s.post(`/webhooks/w/keyN_nnnnnnnnnnnnnnnnnnnnnn/${hook}`, {})).status).toBe(503);
    }
    // a rotated-away key stops working at once
    await s.db.query(`UPDATE workspaces SET webhook_key='rotated_rrrrrrrrrrrrrrrrrrrr' WHERE id='ws_n'`);
    expect((await s.post('/webhooks/w/keyN_nnnnnnnnnnnnnnnnnnnnnn/leads', {})).status).toBe(404);
  });

  it('the legacy /webhooks/leads path still maps to default and is unaffected', async () => {
    const s = await setup({ LEADS_WEBHOOK_SECRET: 'legacy-secret' });
    await s.mk('ws_a', 'keyA_aaaaaaaaaaaaaaaaaaaaaa', { LEADS_WEBHOOK_SECRET: 'secret-a' });
    expect((await s.post('/webhooks/leads', { email: 'd@example.com' })).status).toBe(401);
    const r = await s.post('/webhooks/leads', { name: 'Dee', email: 'd@example.com' }, { 'x-webhook-secret': 'legacy-secret' });
    expect(r.status).toBe(200);
    await app!.settled();
    expect(await s.count('leads', 'default')).toBe(1);
    expect(await s.count('leads', 'ws_a')).toBe(0);
  });

  it('a paused workspace takes the lead but sends nothing and starts no first touch', async () => {
    const s = await setup();
    await s.mk('ws_a', 'keyA_aaaaaaaaaaaaaaaaaaaaaa', { LEADS_WEBHOOK_SECRET: 'secret-a', APPROVAL_MODE: 'off' }, true);
    const r = await s.post('/webhooks/w/keyA_aaaaaaaaaaaaaaaaaaaaaa/leads', { name: 'Ann', email: 'ann@example.com' }, { 'x-webhook-secret': 'secret-a' });
    expect(r.status).toBe(200);
    await app!.settled();
    expect(await s.count('leads', 'ws_a')).toBe(1);
    expect(await s.sentEmails('ws_a')).toBe(0);
    await app!.runtime.tick();
    expect(await s.sentEmails('ws_a')).toBe(0);
    // while paused the engine is forced to queue everything for approval
    expect((await app!.runtime.get('ws_a')).approval).toBe('off'); // the configured mode is kept
    expect(await s.count('approvals', 'ws_a')).toBe(0);
  });
});
