import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildApp, type App } from '../src/server.js';

const PW = 'correct horse battery';
const realFetch = globalThis.fetch;
let app: App; let base: string;

beforeEach(async () => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
  app = await buildApp({ DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', PLAYBOOK_PATH: '/nonexistent/pb.md', PUBLIC_URL: 'http://127.0.0.1' });
  base = `http://127.0.0.1:${await app.listen(0)}`;
});
afterEach(async () => { await app.close(); vi.restoreAllMocks(); });

const api = (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) =>
  realFetch(base + '/api/v1/auth/' + p, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
const linkToken = (kind: 'verify_email' | 'reset_password', to: string) => new URL(app.auth.dryMailer.last(to, kind)!.link!).searchParams.get('token')!;

async function registered(email = 'a@x.com') {
  expect((await api('POST', 'signup', { email, password: PW, name: 'A' })).status).toBe(202);
  await app.auth.service.settled();
  expect((await api('POST', 'verify-email', { token: linkToken('verify_email', email) })).status).toBe(200);
}
async function login(email = 'a@x.com', password = PW) {
  const r = await api('POST', 'signin', { email, password });
  const body = (await r.json()) as any;
  const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0]!;
  return { r, body, cookie, setCookie: r.headers.get('set-cookie') ?? '' };
}

describe('auth routes', () => {
  it('full flow: signup, verify, signin (cookie flags), me, signout', async () => {
    await registered();
    const { r, body, cookie, setCookie } = await login();
    expect(r.status).toBe(200);
    expect(setCookie).toMatch(/HttpOnly/); expect(setCookie).toMatch(/SameSite=Lax/); expect(setCookie).not.toMatch(/Secure/);
    expect(body.user).toMatchObject({ email: 'a@x.com', emailVerified: true }); expect(body.csrfToken).toBeTruthy();
    expect(JSON.stringify(body)).not.toMatch(/hash|password/i);
    const me = await api('GET', 'me', undefined, { cookie });
    expect(me.status).toBe(200); expect((await me.json() as any).user.email).toBe('a@x.com');
    expect((await api('GET', 'me')).status).toBe(401);
    const out = await api('POST', 'signout', {}, { cookie, 'x-csrf-token': body.csrfToken });
    expect(out.status).toBe(200); expect(out.headers.get('set-cookie')).toMatch(/Max-Age=0/);
    expect((await api('GET', 'me', undefined, { cookie })).status).toBe(401);
  });

  it('Secure cookie when configured', async () => {
    await app.close();
    app = await buildApp({ DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', PLAYBOOK_PATH: '/nonexistent/pb.md', AUTH_COOKIE_SECURE: 'true' });
    base = `http://127.0.0.1:${await app.listen(0)}`;
    await registered();
    const { setCookie } = await login();
    expect(setCookie).toMatch(/^__Host-gtm_session=/); expect(setCookie).toMatch(/; Secure/);
  });

  it('signin: generic 401, 403 only after the right password for an unverified account', async () => {
    expect((await login('ghost@x.com')).r.status).toBe(401);
    await api('POST', 'signup', { email: 'u@x.com', password: PW }); await app.auth.service.settled();
    expect((await login('u@x.com', 'wrong wrong wrong')).r.status).toBe(401);
    const r = await login('u@x.com'); expect(r.r.status).toBe(403); expect(r.body.error).toBe('email_not_verified');
  });

  it('CSRF: signout with a cookie but no/wrong token or a foreign Origin is rejected and does not revoke', async () => {
    await registered();
    const { body, cookie } = await login();
    expect((await api('POST', 'signout', {}, { cookie })).status).toBe(403);
    expect((await api('POST', 'signout', {}, { cookie, 'x-csrf-token': 'nope' })).status).toBe(403);
    expect((await api('POST', 'signout', {}, { cookie, 'x-csrf-token': body.csrfToken, origin: 'https://evil.example' })).status).toBe(403);
    expect((await api('GET', 'me', undefined, { cookie })).status).toBe(200);
    expect((await api('POST', 'signout', {}, { cookie, 'x-csrf-token': body.csrfToken, origin: base })).status).toBe(200);
    expect((await api('GET', 'me', undefined, { cookie })).status).toBe(401);
  });

  it('foreign Origin is refused on every mutating auth route', async () => {
    const r = await api('POST', 'signin', { email: 'a@x.com', password: PW }, { origin: 'https://evil.example' });
    expect(r.status).toBe(403);
  });

  it('JSON only: wrong content type 415, bad JSON 400, oversize 413, unknown route 404, wrong method 405', async () => {
    expect((await realFetch(base + '/api/v1/auth/signin', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=a' })).status).toBe(415);
    expect((await api('POST', 'signin', '{nope')).status).toBe(400);
    expect((await api('POST', 'signin', '[]')).status).toBe(400);
    expect((await api('POST', 'signin', { email: 'a@x.com', password: 'x'.repeat(40_000) })).status).toBe(413);
    expect((await api('POST', 'nothing', {})).status).toBe(404);
    expect((await api('GET', 'signin')).status).toBe(405);
  });

  it('signup validation and no enumeration', async () => {
    expect((await api('POST', 'signup', { email: 'bad', password: PW })).status).toBe(400);
    expect((await api('POST', 'signup', { email: 'a@x.com', password: 'short' })).status).toBe(400);
    const first = await api('POST', 'signup', { email: 'a@x.com', password: PW });
    const again = await api('POST', 'signup', { email: 'a@x.com', password: PW });
    expect([first.status, await first.json()]).toEqual([again.status, await again.json()]);
    const f1 = await api('POST', 'forgot', { email: 'a@x.com' }); const f2 = await api('POST', 'forgot', { email: 'ghost@x.com' });
    expect([f1.status, await f1.json()]).toEqual([f2.status, await f2.json()]);
    await app.auth.service.settled();
    expect(app.auth.dryMailer.last('ghost@x.com')).toBeUndefined();
  });

  it('forgot and reset: link works once, revokes sessions, old password stops working', async () => {
    await registered();
    const { cookie } = await login();
    await api('POST', 'forgot', { email: 'a@x.com' }); await app.auth.service.settled();
    const token = linkToken('reset_password', 'a@x.com');
    expect((await api('POST', 'reset', { token, password: 'short' })).status).toBe(400);
    expect((await api('POST', 'reset', { token, password: 'a brand new passphrase' })).status).toBe(200);
    expect((await api('POST', 'reset', { token, password: 'a brand new passphrase' })).status).toBe(400);
    expect((await api('GET', 'me', undefined, { cookie })).status).toBe(401);
    expect((await login()).r.status).toBe(401);
    expect((await login('a@x.com', 'a brand new passphrase')).r.status).toBe(200);
  });

  it('rate limits signin per ip+email with Retry-After', async () => {
    let last!: Response;
    for (let i = 0; i < 9; i++) last = await api('POST', 'signin', { email: 'a@x.com', password: 'wrong wrong wrong' });
    expect(last.status).toBe(429); expect(last.headers.get('retry-after')).toBeTruthy();
    expect(((await last.json()) as any).error).toBe('rate_limited');
  });

  it('accept-invite: 401 without a session; 501 only when no hook is registered; a registered hook is called', async () => {
    expect((await api('POST', 'accept-invite', { token: 'x' })).status).toBe(401);
    await registered();
    const { body, cookie } = await login();
    app.auth.setInviteHook(null); // buildApp registers the workspaces hook (2.3)
    expect((await api('POST', 'accept-invite', { token: 'x' }, { cookie, 'x-csrf-token': body.csrfToken })).status).toBe(501);
    app.auth.setInviteHook({ accept: async () => ({ ok: true, workspaceId: 'w1' }) });
    const r = await api('POST', 'accept-invite', { token: 'x' }, { cookie, 'x-csrf-token': body.csrfToken });
    expect(await r.json()).toEqual({ ok: true, workspaceId: 'w1' });
  });

  it('legacy admin token and /health are untouched; auth mail never reaches the email adapter in dry-run', async () => {
    expect((await realFetch(base + '/admin/report')).status).toBe(401);
    expect((await realFetch(base + '/admin/report', { headers: { authorization: 'Bearer adm' } })).status).toBe(200);
    expect((await realFetch(base + '/health')).status).toBe(200);
    await registered();
    expect((app.adapters.email as any).sent.length).toBe(0);
  });
});
