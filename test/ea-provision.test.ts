import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN_KEY_PERMISSIONS, ENGINE_KEY_PERMISSIONS, WEBHOOK_EVENTS, applyEnvUpdates, brandSlug, parseEnvText, runProvision } from '../src/cli/ea-provision.js';

const ADMIN = 'am_adminSECRET0123456789abcdef';
const BASE = 'https://mail.yble.in';
const NOW = new Date('2026-11-14T10:15:30.000Z');

interface Call { method: string; path: string; body: any; key: string }

// A stateful in-memory stand-in for the emailingagents API (shapes copied from https://mail.yble.in/docs/api-reference).
class FakeEA {
  pods: any[] = [];
  inboxes: any[] = [];
  keys: any[] = []; // { meta, secret }
  hooks: any[] = [];
  calls: Call[] = [];
  n = 0;
  billing: any = { plan: 'free', limits: { inboxes: 3, sends_per_month: 300, sends_per_day: 100, domains: 0, webhooks: 1 }, usage: { inboxes: 0, sends_this_month: 0, sends_today: 0, domains: 0, webhooks: 0 } };
  billingStatus = 200;
  unverified = false;
  inboxError: { status: number; body: any } | null = null;
  webhookError: { status: number; body: any } | null = null;
  adminValid = true;
  webhookNoSecret = false;
  id = (p: string) => `${p}_${String(++this.n).padStart(4, '0')}${'a'.repeat(16)}`;

  fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    const method = init?.method ?? 'GET';
    const key = String((init?.headers as Record<string, string>)?.Authorization ?? '').replace('Bearer ', '');
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.calls.push({ method, path: u.pathname + u.search, body, key });
    const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
      new Response(status === 204 ? null : JSON.stringify(data), { status, headers });
    const err = (status: number, code: string, message: string, extra: object = {}) => json(status, { name: 'Err', code, message, ...extra });

    const scoped = this.keys.find((k) => k.secret === key);
    const isAdmin = key === ADMIN && this.adminValid;
    if (!isAdmin && !scoped) return err(401, 'unauthorized', 'Missing or invalid API key');
    const p = u.pathname;
    let m: RegExpMatchArray | null;

    if (p === '/v0/billing/usage') {
      if (!isAdmin || this.billingStatus !== 200) return err(403, 'missing_permission', 'billing_read cannot be granted to this key');
      return json(200, this.billing);
    }
    if (method === 'GET' && p === '/v0/pods') return json(200, { count: this.pods.length, limit: 100, pods: this.pods });
    if (method === 'POST' && p === '/v0/pods') {
      const pod = { pod_id: this.id('pod'), name: body.name, client_id: body.client_id, created_at: 'x', updated_at: 'x' };
      this.pods.push(pod);
      return json(200, pod);
    }
    if ((m = p.match(/^\/v0\/pods\/([^/]+)\/inboxes$/))) {
      if (method === 'GET') return json(200, { count: 1, limit: 100, inboxes: this.inboxes.filter((i) => i.pod_id === m![1]) });
      if (this.inboxError) return json(this.inboxError.status, this.inboxError.body);
      const inbox = { pod_id: m[1], inbox_id: this.id('inbox'), email: `${body.username}@agents.example.com`, display_name: body.display_name, client_id: body.client_id, status: 'active' };
      this.inboxes.push(inbox);
      return json(200, inbox);
    }
    if ((m = p.match(/^\/v0\/inboxes\/([^/]+)$/)) && method === 'GET') {
      const i = this.inboxes.find((x) => x.inbox_id === m![1] || x.email === m![1]);
      if (!i || (scoped && scoped.meta.pod_id !== i.pod_id)) return err(404, 'not_found', 'Inbox not found');
      return json(200, i);
    }
    if (p === '/v0/api-keys') {
      if (method === 'GET') return json(200, { count: this.keys.length, limit: 50, api_keys: this.keys.map((k) => k.meta) });
      if (this.unverified) return err(403, 'email_unverified', 'Verify your email address before sending mail or creating API keys', { fix: 'Click the link in the verification email' });
      const id = this.id('key');
      const secret = `am_${'k'.repeat(30)}${this.n}`;
      const meta = { api_key_id: id, prefix: secret.slice(0, 11), name: body.name, pod_id: body.pod_id, permissions: body.permissions, created_at: 'x' };
      this.keys.push({ meta, secret });
      return json(200, { ...meta, api_key: secret });
    }
    if (p === '/v0/webhooks' && method === 'GET') return json(200, { count: this.hooks.length, limit: 50, webhooks: this.hooks.map(({ secret: _s, ...h }) => h) });
    if ((m = p.match(/^\/v0\/pods\/([^/]+)\/webhooks$/)) && method === 'POST') {
      if (this.webhookError) return json(this.webhookError.status, this.webhookError.body);
      const h = { webhook_id: this.id('wh'), url: body.url, enabled: true, event_types: body.event_types, secret: `whsec_${'S'.repeat(32)}${this.n}` };
      this.hooks.push(h);
      const { secret, ...pub } = h;
      return json(200, this.webhookNoSecret ? pub : { ...pub, secret });
    }
    if ((m = p.match(/^\/v0\/webhooks\/([^/]+)$/)) && method === 'DELETE') {
      this.hooks = this.hooks.filter((h) => h.webhook_id !== m![1]);
      return json(204, null);
    }
    return err(404, 'not_found', 'unknown route');
  };
  mutations = () => this.calls.filter((c) => c.method !== 'GET');
}

let dir: string;
let fake: FakeEA;
let outBuf: string[];
let errBuf: string[];

const envFile = () => path.join(dir, '.env.production');
const baseEnv = ['# production config', 'PORT=8080', 'PUBLIC_URL=https://gtm.example.com', '', 'EMAIL_PROVIDER=resend', 'EA_API_KEY=', 'EMAIL_DAILY_CAP=0', '# trailing comment', ''].join('\n');

async function run(argv: string[], env: Record<string, string | undefined> = { EA_ADMIN_KEY: ADMIN }) {
  outBuf = [];
  errBuf = [];
  const code = await runProvision(argv, {
    root: dir, env, fetch: fake.fetch as typeof fetch, now: () => NOW,
    log: (s) => outBuf.push(s), errLog: (s) => errBuf.push(s),
    randomHex: (n) => 'ab'.repeat(n),
  });
  return { code, out: outBuf.join('\n'), err: errBuf.join('\n') };
}

const allSecrets = () => [ADMIN, ...fake.keys.map((k) => k.secret), ...fake.hooks.map((h) => h.secret)];
function expectNoSecretsPrinted(extra = '') {
  const text = `${outBuf.join('\n')}\n${errBuf.join('\n')}\n${extra}`;
  for (const s of allSecrets()) expect(text).not.toContain(s);
  expect(text).not.toMatch(/\bam_[A-Za-z0-9]{12,}/);
  expect(text).not.toMatch(/whsec_[A-Za-z0-9]{6,}/);
}
const backups = () => readdirSync(dir).filter((f) => f.startsWith('.env.production.bak-'));
const mode = (f: string) => statSync(f).mode & 0o777;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'ea-prov-'));
  fake = new FakeEA();
  writeFileSync(envFile(), baseEnv, { mode: 0o644 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('ea-provision constants', () => {
  it('the scoped key gets exactly the intended minimum permissions', () => {
    expect([...ENGINE_KEY_PERMISSIONS].sort()).toEqual(['inbox_read', 'message_read', 'message_reply', 'message_send', 'webhook_read']);
    for (const bad of ['pod_create', 'inbox_create', 'api_key_create', 'webhook_create', 'webhook_delete', 'message_delete', 'billing_read', 'thread_read']) expect(ENGINE_KEY_PERMISSIONS).not.toContain(bad);
  });
  it('webhook events and admin permissions', () => {
    expect([...WEBHOOK_EVENTS]).toEqual(['message.received', 'message.bounced', 'message.complained']);
    expect(ADMIN_KEY_PERMISSIONS).toContain('api_key_create');
  });
  it('slug', () => expect(brandSlug('  Acme Corp, Inc.! ')).toBe('acme-corp-inc'));
});

describe('env file helpers', () => {
  it('replaces managed keys, drops duplicates, keeps comments and other lines, appends missing', () => {
    const text = '# c\nA=1\nEA_API_KEY=old\nB=2\nexport EA_API_KEY=dup\n# EA_INBOX_ID=commented\n';
    const next = applyEnvUpdates(text, { EA_API_KEY: 'new', EA_INBOX_ID: 'inbox_1' }, 'T');
    expect(next).toContain('# c\nA=1\nEA_API_KEY=new\nB=2\n# EA_INBOX_ID=commented\n');
    expect(next.match(/EA_API_KEY=/g)).toHaveLength(1);
    expect(parseEnvText(next).EA_INBOX_ID).toBe('inbox_1');
  });
});

describe('dry run', () => {
  it('prints the plan and changes nothing (no mutating calls, no file changes, no backup)', async () => {
    const r = await run(['--brand', 'Acme Corp']);
    expect(r.code).toBe(0);
    expect(fake.mutations()).toEqual([]);
    expect(readFileSync(envFile(), 'utf8')).toBe(baseEnv);
    expect(backups()).toEqual([]);
    expect(r.out).toContain('DRY RUN');
    expect(r.out).toContain('would create pod "Acme Corp"');
    expect(r.out).toContain('would create inbox "outreach"');
    expect(r.out).toContain(`would create key "gtm-acme-corp-engine"`);
    expect(r.out).toContain('https://gtm.example.com/webhooks/emailingagents');
    expect(r.out).toContain('Free plan limits');
    expectNoSecretsPrinted();
  });
  it('without any admin key it prints a generic plan and exits 0; with --yes it refuses', async () => {
    const r = await run(['--brand', 'Acme'], {});
    expect(r.code).toBe(0);
    expect(r.out).toContain('NOT FOUND');
    expect(fake.calls).toEqual([]);
    const r2 = await run(['--brand', 'Acme', '--yes'], {});
    expect(r2.code).toBe(2);
    expect(r2.err).toContain('.env.admin');
  });
});

describe('happy path', () => {
  it('creates everything, writes exactly the expected env lines and keeps the rest', async () => {
    const r = await run(['--brand', 'Acme Corp', '--yes']);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(fake.pods).toHaveLength(1);
    expect(fake.inboxes).toHaveLength(1);
    expect(fake.keys).toHaveLength(1);
    expect(fake.hooks).toHaveLength(1);

    const keyPost = fake.calls.find((c) => c.method === 'POST' && c.path === '/v0/api-keys')!;
    expect(keyPost.body.pod_id).toBe(fake.pods[0].pod_id);
    expect([...keyPost.body.permissions].sort()).toEqual([...ENGINE_KEY_PERMISSIONS].sort());
    const hookPost = fake.calls.find((c) => c.path.endsWith('/webhooks') && c.method === 'POST')!;
    expect(hookPost.path).toBe(`/v0/pods/${fake.pods[0].pod_id}/webhooks`);
    expect(hookPost.body.url).toBe('https://gtm.example.com/webhooks/emailingagents');
    expect(hookPost.body.event_types).toEqual(['message.received', 'message.bounced', 'message.complained']);
    // the admin key was used for provisioning, the scoped key only for the final checks
    expect(fake.calls.filter((c) => c.method !== 'GET').every((c) => c.key === ADMIN)).toBe(true);

    const text = readFileSync(envFile(), 'utf8');
    const lines = text.split('\n');
    expect(lines).toContain('# production config');
    expect(lines).toContain('PORT=8080');
    expect(lines).toContain('PUBLIC_URL=https://gtm.example.com');
    expect(lines).toContain('# trailing comment');
    expect(lines).toContain('EMAIL_PROVIDER=emailingagents');
    expect(lines).toContain('EMAIL_DAILY_CAP=90');
    expect(lines).toContain(`EA_API_KEY=${fake.keys[0].secret}`);
    expect(lines).toContain(`EA_INBOX_ID=${fake.inboxes[0].inbox_id}`);
    expect(lines).toContain(`EA_INBOX_EMAIL=${fake.inboxes[0].email}`);
    expect(lines).toContain(`EA_WEBHOOK_SECRET=${fake.hooks[0].secret}`);
    expect(lines).toContain(`EA_BASE_URL=${BASE}`);
    expect(lines).toContain(`UNSUBSCRIBE_SECRET=${'ab'.repeat(32)}`);
    expect(text).not.toContain('EA_ADMIN_KEY');
    expect(text).not.toContain(ADMIN);
    for (const k of ['EMAIL_PROVIDER', 'EA_API_KEY', 'EMAIL_DAILY_CAP']) expect(text.match(new RegExp(`^${k}=`, 'gm'))).toHaveLength(1);
    expect(mode(envFile())).toBe(0o600);

    expect(r.out).toContain('[OK] scoped key stored');
    expect(r.out).toContain('ea-check passed');
    expect(r.out).toContain('Still needs a human');
    expectNoSecretsPrinted();
  });

  it('keeps an existing UNSUBSCRIBE_SECRET and creates a mode-600 timestamped backup of the old file', async () => {
    writeFileSync(envFile(), `${baseEnv}UNSUBSCRIBE_SECRET=keepme\n`, { mode: 0o644 });
    await run(['--brand', 'Acme Corp', '--yes']);
    expect(parseEnvText(readFileSync(envFile(), 'utf8')).UNSUBSCRIBE_SECRET).toBe('keepme');
    const b = backups();
    expect(b).toEqual(['.env.production.bak-20261114T101530Z']);
    expect(mode(path.join(dir, b[0]!))).toBe(0o600);
    expect(readFileSync(path.join(dir, b[0]!), 'utf8')).toBe(`${baseEnv}UNSUBSCRIBE_SECRET=keepme\n`);
    // the backup holds no new secret
    expect(readFileSync(path.join(dir, b[0]!), 'utf8')).not.toContain(fake.keys[0]!.secret);
  });

  it('creates the env file when it does not exist only if PUBLIC_URL is available elsewhere', async () => {
    rmSync(envFile());
    const r = await run(['--brand', 'Acme', '--yes']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('PUBLIC_URL');
    expect(fake.mutations()).toEqual([]);
    const r2 = await run(['--brand', 'Acme', '--yes'], { EA_ADMIN_KEY: ADMIN, PUBLIC_URL: 'https://gtm.example.com' });
    expect(r2.code).toBe(0);
    expect(existsSync(envFile())).toBe(true);
    expect(mode(envFile())).toBe(0o600);
    expect(backups()).toEqual([]); // nothing to back up
  });

  it('reads the admin key from .env.admin', async () => {
    writeFileSync(path.join(dir, '.env.admin'), `EA_ADMIN_KEY=${ADMIN}\n`, { mode: 0o600 });
    const r = await run(['--brand', 'Acme Corp', '--yes'], {});
    expect(r.code).toBe(0);
    expect(readFileSync(envFile(), 'utf8')).not.toContain(ADMIN);
    expectNoSecretsPrinted();
  });
});

describe('idempotency', () => {
  it('a second run creates and deletes nothing and leaves the env file alone', async () => {
    await run(['--brand', 'Acme Corp', '--yes']);
    const before = readFileSync(envFile(), 'utf8');
    const nBackups = backups().length;
    fake.calls = [];
    const r = await run(['--brand', 'Acme Corp', '--yes']);
    expect(r.code).toBe(0);
    expect(fake.mutations()).toEqual([]);
    expect(fake.pods).toHaveLength(1);
    expect(fake.inboxes).toHaveLength(1);
    expect(fake.keys).toHaveLength(1);
    expect(fake.hooks).toHaveLength(1);
    expect(readFileSync(envFile(), 'utf8')).toBe(before);
    expect(backups()).toHaveLength(nBackups);
    expect(r.out).toContain('reuse   pod');
    expectNoSecretsPrinted();
  });
});

describe('refusals', () => {
  it('refuses to run when EA_ADMIN_KEY is inside the deployable env file, telling how to move it', async () => {
    writeFileSync(envFile(), `${baseEnv}EA_ADMIN_KEY=${ADMIN}\n`);
    const r = await run(['--brand', 'Acme', '--yes']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('refusing to run');
    expect(r.err).toContain('.env.admin');
    expect(r.err).toContain('deploy.sh');
    expect(fake.calls).toEqual([]);
    expect(readFileSync(envFile(), 'utf8')).toContain(ADMIN); // untouched
    expect(r.err).not.toContain(ADMIN);
    expect(r.out).not.toContain(ADMIN);
    // also in dry-run and status
    expect((await run(['--brand', 'Acme'])).code).toBe(2);
    expect((await run(['--status'])).code).toBe(2);
  });
  it('rejects http base URLs except localhost, and bad PUBLIC_URL', async () => {
    expect((await run(['--brand', 'A'], { EA_ADMIN_KEY: ADMIN, EA_BASE_URL: 'http://mail.yble.in' })).code).toBe(2);
    writeFileSync(envFile(), 'PUBLIC_URL=http://gtm.example.com\n');
    expect((await run(['--brand', 'A'])).code).toBe(2);
    writeFileSync(envFile(), 'PUBLIC_URL=https://localhost:8080\n');
    expect((await run(['--brand', 'A'])).code).toBe(2);
  });
  it('requires --brand and rejects unknown flags', async () => {
    expect((await run([])).code).toBe(2);
    expect((await run(['--brand', 'A', '--wat'])).code).toBe(2);
  });
});

describe('error cases', () => {
  it('401 bad admin key', async () => {
    fake.adminValid = false;
    const r = await run(['--brand', 'Acme', '--yes']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('401');
    expect(r.err).toContain('.env.admin');
    expect(fake.mutations()).toEqual([]);
    expectNoSecretsPrinted();
  });

  it('403 email_unverified at key creation prints the exact fix; a re-run reuses pod and inbox', async () => {
    fake.unverified = true;
    const r = await run(['--brand', 'Acme', '--yes']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('email_unverified');
    expect(r.err).toContain('verification email from emailingagents and click the link');
    expect(fake.pods).toHaveLength(1);
    expect(fake.keys).toHaveLength(0);
    fake.unverified = false;
    const r2 = await run(['--brand', 'Acme', '--yes']);
    expect(r2.code).toBe(0);
    expect(fake.pods).toHaveLength(1);
    expect(fake.inboxes).toHaveLength(1);
    expect(fake.keys).toHaveLength(1);
  });

  it('402 plan_limit_exceeded on the inbox explains the limit and deletes nothing', async () => {
    fake.inboxError = { status: 402, body: { code: 'plan_limit_exceeded', message: 'Free plan limit reached: inboxes (3/3)', fix: 'Upgrade to the Pro plan', errors: [{ limit: 'inboxes', current: 3, max: 3, plan: 'free', upgrade_to: 'pro' }] } };
    const r = await run(['--brand', 'Acme', '--yes']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('plan_limit_exceeded');
    expect(r.err).toContain('inboxes 3/3');
    expect(fake.calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('warns in the dry run when the plan is already full', async () => {
    fake.billing.usage.inboxes = 3;
    fake.billing.usage.webhooks = 1;
    const r = await run(['--brand', 'Acme']);
    expect(r.out).toContain('creating one will fail with 402');
    expect(r.out).toContain('creating will fail with 402');
  });

  it.each([
    ['403 already_exists', 403, 'already_exists'],
    ['409 conflict', 409, 'conflict'],
  ])('inbox name taken (%s) gives a clear message', async (_n, status, c) => {
    fake.inboxError = { status, body: { code: c, message: 'taken' } };
    const r = await run(['--brand', 'Acme', '--username', 'sales', '--yes']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('already taken');
    expect(r.err).toContain('--username');
  });
  it('422 reserved_username', async () => {
    fake.inboxError = { status: 422, body: { code: 'reserved_username', message: 'reserved' } };
    const r = await run(['--brand', 'Acme', '--username', 'admin', '--yes']);
    expect(r.err).toContain('reserved');
  });

  it('billing 403 is tolerated (plan check skipped)', async () => {
    fake.billingStatus = 403;
    const r = await run(['--brand', 'Acme']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Skipping the plan check');
  });

  it('webhook already exists without a retrievable secret: blocked, explains --recreate-webhook, still writes the rest', async () => {
    fake.pods.push({ pod_id: 'pod_x', name: 'Acme', client_id: 'gtm-acme' });
    fake.hooks.push({ webhook_id: 'wh_old', url: 'https://gtm.example.com/webhooks/emailingagents', enabled: true, event_types: [...WEBHOOK_EVENTS], secret: 'whsec_old' });
    const r = await run(['--brand', 'Acme', '--yes']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('--recreate-webhook');
    expect(r.out).toContain('only when it is created');
    expect(fake.hooks).toHaveLength(1); // nothing deleted or created
    const env = parseEnvText(readFileSync(envFile(), 'utf8'));
    expect(env.EA_API_KEY).toBe(fake.keys[0]!.secret);
    expect(env.EA_WEBHOOK_SECRET).toBeUndefined();
    // --recreate-webhook deletes only our webhook and stores the new secret
    const r2 = await run(['--brand', 'Acme', '--yes', '--recreate-webhook']);
    expect(r2.code).toBe(0);
    expect(fake.calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/v0/webhooks/wh_old']);
    expect(fake.hooks).toHaveLength(1);
    expect(parseEnvText(readFileSync(envFile(), 'utf8')).EA_WEBHOOK_SECRET).toBe(fake.hooks[0]!.secret);
    expectNoSecretsPrinted();
  });

  it('webhook response without secret tells the user what to do', async () => {
    fake.webhookNoSecret = true;
    const r = await run(['--brand', 'Acme', '--yes']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('--recreate-webhook');
  });

  it('webhook 402 (free plan allows one) is explained', async () => {
    fake.webhookError = { status: 402, body: { code: 'plan_limit_exceeded', message: 'x', errors: [{ limit: 'webhooks', current: 1, max: 1, plan: 'free' }] } };
    const r = await run(['--brand', 'Acme', '--yes']);
    expect(r.err).toContain('webhooks 1/1');
    expect(fake.keys).toHaveLength(1); // the key secret was already saved
    expect(parseEnvText(readFileSync(envFile(), 'utf8')).EA_API_KEY).toBe(fake.keys[0]!.secret);
  });

  it('key exists but its secret is not retrievable: refuses to create a second one; --rotate-key does', async () => {
    await run(['--brand', 'Acme', '--yes']);
    const lost = fake.keys[0]!.secret;
    writeFileSync(envFile(), readFileSync(envFile(), 'utf8').replace(/^EA_API_KEY=.*$/m, 'EA_API_KEY='));
    fake.calls = [];
    const r = await run(['--brand', 'Acme', '--yes']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('--rotate-key');
    expect(r.out).toContain('delete that key in the dashboard');
    expect(fake.keys).toHaveLength(1);
    expect(fake.mutations()).toEqual([]);
    const r2 = await run(['--brand', 'Acme', '--yes', '--rotate-key']);
    expect(r2.code).toBe(0);
    expect(fake.keys).toHaveLength(2);
    expect(fake.calls.some((c) => c.method === 'DELETE')).toBe(false);
    const env = parseEnvText(readFileSync(envFile(), 'utf8'));
    expect(env.EA_API_KEY).toBe(fake.keys[1]!.secret);
    expect(env.EA_API_KEY).not.toBe(lost);
    expectNoSecretsPrinted();
  });

  it('flags a new key that lacks permissions because the admin key could not grant them', async () => {
    const orig = fake.fetch;
    fake.fetch = async (url, init) => {
      const res = await orig(url, init);
      if (String(url).endsWith('/v0/api-keys') && init?.method === 'POST') {
        const d = await res.json();
        d.permissions = ['message_send'];
        fake.keys[fake.keys.length - 1]!.meta.permissions = ['message_send'];
        return new Response(JSON.stringify(d), { status: 200 });
      }
      return res;
    };
    const r = await run(['--brand', 'Acme', '--yes']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('missing permissions');
    expect(r.out).toContain('--rotate-key');
  });

  it('network errors never leak keys', async () => {
    const r0 = await runProvision(['--brand', 'Acme', '--yes'], {
      root: dir, env: { EA_ADMIN_KEY: ADMIN }, now: () => NOW,
      fetch: (async () => { throw new Error(`connect failed using Bearer ${ADMIN}`); }) as typeof fetch,
      log: (s) => outBuf.push(s), errLog: (s) => errBuf.push(s),
    });
    expect(r0).toBe(1);
    expect(errBuf.join('\n')).not.toContain(ADMIN);
  });
});

describe('status', () => {
  it('is read-only and reports what exists', async () => {
    await run(['--brand', 'Acme Corp', '--yes']);
    const before = readFileSync(envFile(), 'utf8');
    fake.calls = [];
    const r = await run(['--status', '--brand', 'Acme Corp']);
    expect(r.code).toBe(0);
    expect(fake.mutations()).toEqual([]);
    expect(readFileSync(envFile(), 'utf8')).toBe(before);
    expect(r.out).toContain('pod: pod_');
    expect(r.out).toContain(fake.inboxes[0]!.email);
    expect(r.out).toContain('API key in env file: yes (ends with ...');
    expect(r.out).toContain('webhook registered for https://gtm.example.com/webhooks/emailingagents: yes');
    expect(r.out).toContain('plan: free');
    expectNoSecretsPrinted();
  });
  it('without a pod or key it says so', async () => {
    const r = await run(['--status', '--brand', 'Nobody']);
    expect(r.out).toContain('API key in env file: no');
    expect(r.out).toContain('pod: not found');
  });
  it('works with only the scoped key from the env file when there is no admin key', async () => {
    await run(['--brand', 'Acme Corp', '--yes']);
    const r = await run(['--status'], {});
    expect(r.code).toBe(0);
    expect(r.out).toContain('admin key: not found');
    expect(r.out).toContain('webhook registered: yes');
    expectNoSecretsPrinted();
  });
});
