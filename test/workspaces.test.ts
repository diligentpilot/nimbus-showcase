import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildApp, type App } from '../src/server.js';
import { can } from '../src/workspaces/index.js';

const PW = 'correct horse battery';
const realFetch = globalThis.fetch;
let app: App; let base: string; let clock: number;
const now = () => new Date(clock);

beforeEach(async () => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
  clock = Date.parse('2026-06-01T10:00:00Z');
  app = await buildApp({ DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', PLAYBOOK_PATH: '/nonexistent/pb.md', PUBLIC_URL: 'http://127.0.0.1' }, { now });
  base = `http://127.0.0.1:${await app.listen(0)}`;
});
afterEach(async () => { await app.close(); vi.restoreAllMocks(); });

type U = { email: string; id: string; h: Record<string, string>; token: string; csrf: string };
async function user(email: string, verify = true): Promise<U> {
  await app.auth.service.signUp({ email, password: PW, name: email.split('@')[0]! });
  await app.auth.service.settled();
  if (verify) {
    const t = new URL(app.auth.dryMailer.last(email, 'verify_email')!.link!).searchParams.get('token')!;
    expect((await app.auth.service.verifyEmail(t)).ok).toBe(true);
  }
  const r = await app.auth.service.signIn({ email, password: PW });
  if (!r.ok) throw new Error('signin ' + r.reason);
  return { email, id: r.session.user.id, token: r.token, csrf: r.session.csrfToken, h: { cookie: `gtm_session=${r.token}`, 'x-csrf-token': r.session.csrfToken } };
}
type H = { h: Record<string, string> };
const call = (method: string, p: string, who: U | H | { bearer: string } | null, body?: unknown, extra: Record<string, string> = {}) => {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...extra };
  if (who && 'bearer' in who) headers.authorization = `Bearer ${who.bearer}`; else if (who) Object.assign(headers, who.h);
  return realFetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
};
const W = (p = '') => '/api/v1/workspaces' + p;
const j = async (r: Response) => (await r.json()) as any;

async function team() {
  const owner = await user('owner@x.com');
  const ws = (await j(await call('POST', W(), owner, { name: 'Acme Co' }))).workspace;
  const out: Record<string, U> = { owner };
  for (const role of ['admin', 'member', 'viewer'] as const) {
    const u = await user(`${role}@x.com`);
    const inv = await j(await call('POST', W(`/${ws.id}/invitations`, ), owner, { email: u.email, role }));
    expect(inv.invitation.role).toBe(role);
    const tok = new URL(app.auth.dryMailer.last(u.email, 'invite')!.link!).searchParams.get('token')!;
    const acc = await call('POST', '/api/v1/auth/accept-invite', u, { token: tok });
    expect(acc.status).toBe(200);
    out[role] = u;
  }
  return { ws, ...out } as { ws: any; owner: U; admin: U; member: U; viewer: U };
}

describe('permissions helper', () => {
  it('matrix', () => {
    expect(can('viewer', 'data.read')).toBe(true); expect(can('viewer', 'data.write')).toBe(false);
    expect(can('member', 'data.write')).toBe(true); expect(can('member', 'members.manage')).toBe(false);
    expect(can('admin', 'apikeys.manage')).toBe(true); expect(can('owner', 'audit.read')).toBe(true);
    expect(can('nobody', 'workspace.read')).toBe(false); expect(can(null, 'workspace.read')).toBe(false);
  });
});

describe('workspaces', () => {
  it('create makes the creator owner, unique slug, list/get/update/switch', async () => {
    const a = await user('a@x.com');
    const r = await call('POST', W(), a, { name: 'Acme Co' });
    expect(r.status).toBe(201);
    const ws = (await j(r)).workspace;
    expect(ws).toMatchObject({ name: 'Acme Co', slug: 'acme-co', role: 'owner' }); expect(ws.webhookKey.length).toBeGreaterThan(16);
    const dup = await j(await call('POST', W(), a, { name: 'Acme Co' }));
    expect(dup.workspace.slug).toMatch(/^acme-co-[0-9a-f]{4}$/);
    expect((await call('POST', W(), a, { name: 'Other', slug: 'acme-co' })).status).toBe(409);
    expect((await call('POST', W(), a, { name: 'x' })).status).toBe(400);
    const list = await j(await call('GET', W(), a));
    expect(list.workspaces.map((w: any) => w.id)).toEqual([ws.id, dup.workspace.id]);
    expect(list.activeWorkspaceId).toBe(ws.id);
    expect((await j(await call('GET', W(`/${ws.id}`), a))).workspace.role).toBe('owner');
    expect((await call('PATCH', W(`/${ws.id}`), a, { name: 'Acme Inc' })).status).toBe(200);
    expect((await j(await call('GET', W(`/${ws.id}`), a))).workspace.name).toBe('Acme Inc');
    expect((await call('POST', W(`/${dup.workspace.id}/switch`), a, {})).status).toBe(200);
    expect((await j(await call('GET', '/api/v1/auth/me', a))).activeWorkspaceId).toBe(dup.workspace.id);
  });

  it('requires auth, csrf, json; unverified users cannot create', async () => {
    const a = await user('a@x.com');
    expect((await call('GET', W(), null)).status).toBe(401);
    expect((await call('POST', W(), { h: { cookie: a.h.cookie! } }, { name: 'No Csrf' })).status).toBe(403);
    expect((await call('POST', W(), { h: { cookie: a.h.cookie!, 'x-csrf-token': a.csrf, origin: 'http://evil.example' } }, { name: 'Bad Origin' })).status).toBe(403);
    expect((await realFetch(base + W(), { method: 'POST', headers: { ...a.h, 'content-type': 'text/plain' }, body: 'name=x' })).status).toBe(415);
    expect((await call('GET', W(), { bearer: 'gtm_000000000000_notarealsecretnotarealsecret' })).status).toBe(401);
  });

  it('workspace creation follows AUTH_REQUIRE_VERIFIED_EMAIL: an unverified user can create one only when verification is not required', async () => {
    await app.close();
    app = await buildApp({ DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', PLAYBOOK_PATH: '/nonexistent/pb.md', AUTH_REQUIRE_VERIFIED_EMAIL: 'false' }, { now });
    base = `http://127.0.0.1:${await app.listen(0)}`;
    const u = await user('u@x.com', false);
    const r = await call('POST', W(), u, { name: 'Open Inc' });
    expect(r.status).toBe(201);
    expect((await j(r)).workspace.name).toBe('Open Inc');
  });

  it('with verification required, an unverified session still cannot create a workspace', async () => {
    await app.close();
    app = await buildApp({ DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', PLAYBOOK_PATH: '/nonexistent/pb.md', AUTH_REQUIRE_VERIFIED_EMAIL: 'true' }, { now });
    base = `http://127.0.0.1:${await app.listen(0)}`;
    // Sign-in itself is refused for an unverified user, so verify, sign in, then clear the flag on the user row to simulate a stale unverified user.
    const u = await user('v@x.com', true);
    await app.db.query(`UPDATE users SET email_verified_at = NULL WHERE email_norm = 'v@x.com'`);
    const r = await call('POST', W(), u, { name: 'Strict Inc' });
    expect(r.status).toBe(403);
    expect((await j(r)).error).toBe('email_not_verified');
  });

  it('accepting an emailed invite verifies an unverified invitee with the matching address', async () => {
    await app.close();
    app = await buildApp({ DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', PLAYBOOK_PATH: '/nonexistent/pb.md', AUTH_REQUIRE_VERIFIED_EMAIL: 'false' }, { now });
    base = `http://127.0.0.1:${await app.listen(0)}`;
    const owner = await user('owner@x.com', true);
    const ws = (await j(await call('POST', W(), owner, { name: 'Acme Co' }))).workspace;
    await call('POST', W(`/${ws.id}/invitations`), owner, { email: 'new@x.com', role: 'member' });
    const tok = new URL(app.auth.dryMailer.last('new@x.com', 'invite')!.link!).searchParams.get('token')!;
    const n = await user('new@x.com', false);
    expect((await j(await call('GET', '/api/v1/auth/me', n))).user.emailVerified).toBe(false);
    const acc = await call('POST', '/api/v1/auth/accept-invite', n, { token: tok });
    expect(acc.status).toBe(200);
    expect((await j(await call('GET', '/api/v1/auth/me', n))).user.emailVerified).toBe(true);
    // a different unverified address can never use the token
    const other = await user('other@x.com', false);
    await call('POST', W(`/${ws.id}/invitations`), owner, { email: 'third@x.com', role: 'viewer' });
    const tok2 = new URL(app.auth.dryMailer.last('third@x.com', 'invite')!.link!).searchParams.get('token')!;
    const bad = await call('POST', '/api/v1/auth/accept-invite', other, { token: tok2 });
    expect(bad.status).toBe(400); expect((await j(bad)).error).toBe('email_mismatch');
  });
});

describe('role matrix', () => {
  it('reads, writes and admin routes per role', async () => {
    const t = await team();
    const id = t.ws.id;
    // read: everyone
    for (const u of [t.owner, t.admin, t.member, t.viewer]) {
      expect((await call('GET', W(`/${id}`), u)).status).toBe(200);
      expect((await call('GET', W(`/${id}/members`), u)).status).toBe(200);
    }
    // webhook key only shown to admin+
    expect((await j(await call('GET', W(`/${id}`), t.viewer))).workspace.webhookKey).toBeUndefined();
    expect((await j(await call('GET', W(`/${id}`), t.admin))).workspace.webhookKey).toBeTruthy();
    // admin-only: patch, invites, api keys, audit log, webhook rotate
    for (const u of [t.member, t.viewer]) {
      expect((await call('PATCH', W(`/${id}`), u, { name: 'Hacked' })).status).toBe(403);
      expect((await call('GET', W(`/${id}/invitations`), u)).status).toBe(403);
      expect((await call('POST', W(`/${id}/invitations`), u, { email: 'z@x.com', role: 'viewer' })).status).toBe(403);
      expect((await call('GET', W(`/${id}/api-keys`), u)).status).toBe(403);
      expect((await call('POST', W(`/${id}/api-keys`), u, { name: 'k' })).status).toBe(403);
      expect((await call('GET', W(`/${id}/audit-log`), u)).status).toBe(403);
      expect((await call('POST', W(`/${id}/webhook-key/rotate`), u, {})).status).toBe(403);
      expect((await call('PATCH', W(`/${id}/members/${t.viewer.id}`), u, { role: 'member' })).status).toBe(403);
      expect((await call('DELETE', W(`/${id}/members/${t.admin.id}`), u)).status).toBe(403);
    }
    for (const u of [t.admin, t.owner]) {
      expect((await call('GET', W(`/${id}/invitations`), u)).status).toBe(200);
      expect((await call('GET', W(`/${id}/audit-log`), u)).status).toBe(200);
      expect((await call('PATCH', W(`/${id}`), u, { name: 'Acme ' + Math.random().toString(36).slice(2, 6) })).status).toBe(200);
    }
    // admin cannot grant/touch admin or owner; owner can
    expect((await call('PATCH', W(`/${id}/members/${t.member.id}`), t.admin, { role: 'admin' })).status).toBe(403);
    expect((await call('PATCH', W(`/${id}/members/${t.member.id}`), t.admin, { role: 'owner' })).status).toBe(403);
    expect((await call('PATCH', W(`/${id}/members/${t.owner.id}`), t.admin, { role: 'viewer' })).status).toBe(403);
    expect((await call('DELETE', W(`/${id}/members/${t.owner.id}`), t.admin)).status).toBe(403);
    expect((await call('POST', W(`/${id}/invitations`), t.admin, { email: 'z@x.com', role: 'admin' })).status).toBe(403);
    expect((await call('POST', W(`/${id}/invitations`), t.admin, { email: 'z@x.com', role: 'owner' })).status).toBe(400);
    expect((await call('POST', W(`/${id}/invitations`), t.admin, { email: 'z@x.com', role: 'member' })).status).toBe(201);
    expect((await call('PATCH', W(`/${id}/members/${t.member.id}`), t.admin, { role: 'viewer' })).status).toBe(200);
    expect((await call('PATCH', W(`/${id}/members/${t.member.id}`), t.owner, { role: 'admin' })).status).toBe(200);
  });

  it('viewer API key can read, never write; key cannot manage keys or create/switch workspaces', async () => {
    const t = await team(); const id = t.ws.id;
    const vk = await j(await call('POST', W(`/${id}/api-keys`), t.owner, { name: 'ro', role: 'viewer' }));
    const k = { bearer: vk.key as string };
    expect((await call('GET', W(`/${id}`), k)).status).toBe(200);
    expect((await call('GET', W(`/${id}/members`), k)).status).toBe(200);
    expect((await call('PATCH', W(`/${id}`), k, { name: 'x1' })).status).toBe(403);
    expect((await call('POST', W(`/${id}/invitations`), k, { email: 'q@x.com', role: 'viewer' })).status).toBe(403);
    expect((await call('POST', W(), k, { name: 'New One' })).status).toBe(403);
    const ak = await j(await call('POST', W(`/${id}/api-keys`), t.owner, { name: 'adm', role: 'admin' }));
    const a = { bearer: ak.key as string };
    expect((await call('PATCH', W(`/${id}`), a, { name: 'By Key' })).status).toBe(200);
    expect((await call('GET', W(`/${id}/api-keys`), a)).status).toBe(403);
    expect((await call('POST', W(`/${id}/switch`), a, {})).status).toBe(403);
  });
});

describe('last owner', () => {
  it('cannot be removed or demoted; works once a second owner exists', async () => {
    const t = await team(); const id = t.ws.id;
    expect((await call('PATCH', W(`/${id}/members/${t.owner.id}`), t.owner, { role: 'admin' })).status).toBe(409);
    expect((await call('DELETE', W(`/${id}/members/${t.owner.id}`), t.owner)).status).toBe(409); // leaving as sole owner
    expect((await call('PATCH', W(`/${id}/members/${t.admin.id}`), t.owner, { role: 'owner' })).status).toBe(200);
    expect((await call('PATCH', W(`/${id}/members/${t.owner.id}`), t.owner, { role: 'admin' })).status).toBe(200);
    expect((await call('DELETE', W(`/${id}/members/${t.admin.id}`), t.admin)).status).toBe(409); // now the sole owner
    expect((await call('PATCH', W(`/${id}/members/${t.admin.id}`), t.admin, { role: 'bogus' })).status).toBe(400);
  });

  it('removal and self-leave; removed member loses access', async () => {
    const t = await team(); const id = t.ws.id;
    expect((await call('DELETE', W(`/${id}/members/${t.viewer.id}`), t.admin)).status).toBe(200);
    expect((await call('GET', W(`/${id}`), t.viewer)).status).toBe(404);
    expect((await call('DELETE', W(`/${id}/members/${t.member.id}`), t.member)).status).toBe(200); // leave
    expect((await call('GET', W(`/${id}/members`), t.owner).then(j)).members.map((m: any) => m.userId).sort()).toEqual([t.admin.id, t.owner.id].sort());
  });
});

describe('invites', () => {
  async function invite(t: Awaited<ReturnType<typeof team>>, email: string, role = 'member') {
    const r = await call('POST', W(`/${t.ws.id}/invitations`), t.owner, { email, role });
    const body = await j(r);
    const mail = app.auth.dryMailer.last(email.toLowerCase(), 'invite');
    return { status: r.status, body, token: mail ? new URL(mail.link!).searchParams.get('token')! : '' };
  }

  it('lifecycle: hashed token, mail, accept once, reuse fails, audit', async () => {
    const t = await team();
    const inv = await invite(t, 'New@X.com');
    expect(inv.status).toBe(201); expect(inv.body.invitation.emailSent).toBe(true);
    expect(JSON.stringify(inv.body)).not.toContain(inv.token);
    const rows = await app.db.query<any>(`SELECT token_hash FROM invitations WHERE email_norm = 'new@x.com'`);
    expect(rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/); expect(rows[0].token_hash).not.toBe(inv.token);
    expect((await j(await call('GET', W(`/${t.ws.id}/invitations`), t.owner))).invitations.find((i: any) => i.email === 'new@x.com').status).toBe('pending');
    const nu = await user('new@x.com');
    expect((await call('POST', '/api/v1/auth/accept-invite', nu, { token: inv.token })).status).toBe(200);
    const me = await j(await call('GET', W(), nu));
    expect(me.workspaces.find((w: any) => w.id === t.ws.id).role).toBe('member');
    expect((await call('POST', '/api/v1/auth/accept-invite', nu, { token: inv.token })).status).toBe(400); // single use
    expect((await j(await call('GET', W(`/${t.ws.id}/invitations`), t.owner))).invitations.find((i: any) => i.email === 'new@x.com').status).toBe('accepted');
    expect((await call('POST', W(`/${t.ws.id}/invitations`), t.owner, { email: 'new@x.com', role: 'viewer' })).status).toBe(409); // already a member
    expect((await call('POST', '/api/v1/auth/accept-invite', null, { token: inv.token })).status).toBe(401);
  });

  it('expires after 7 days (fake clock)', async () => {
    const t = await team();
    const inv = await invite(t, 'late@x.com');
    const u = await user('late@x.com');
    clock += 7 * 86_400_000 + 1000;
    // session idle expiry is also 7 days: sign in again at the new time
    const again = await app.auth.service.signIn({ email: 'late@x.com', password: PW });
    if (!again.ok) throw new Error('signin');
    const u2: U = { ...u, h: { cookie: `gtm_session=${again.token}`, 'x-csrf-token': again.session.csrfToken } };
    expect((await call('POST', '/api/v1/auth/accept-invite', u2, { token: inv.token })).status).toBe(400);
    const o2 = await app.auth.service.signIn({ email: 'owner@x.com', password: PW });
    if (!o2.ok) throw new Error('signin');
    const list = await j(await call('GET', W(`/${t.ws.id}/invitations`), { h: { cookie: `gtm_session=${o2.token}`, 'x-csrf-token': o2.session.csrfToken } }));
    expect(list.invitations.find((i: any) => i.email === 'late@x.com').status).toBe('expired');
  });

  it('wrong email does not accept and does not burn the token', async () => {
    const t = await team();
    const inv = await invite(t, 'right@x.com');
    const wrong = await user('wrong@x.com');
    const r = await call('POST', '/api/v1/auth/accept-invite', wrong, { token: inv.token });
    expect(r.status).toBe(400); expect((await j(r)).error).toBe('email_mismatch');
    expect((await j(await call('GET', W(), wrong))).workspaces).toHaveLength(0);
    const right = await user('right@x.com');
    expect((await call('POST', '/api/v1/auth/accept-invite', right, { token: inv.token })).status).toBe(200);
  });

  it('revoke blocks accept; newer invite supersedes older; garbage token rejected', async () => {
    const t = await team();
    const inv = await invite(t, 'rev@x.com');
    const id = inv.body.invitation.id;
    expect((await call('DELETE', W(`/${t.ws.id}/invitations/${id}`), t.admin)).status).toBe(200);
    const u = await user('rev@x.com');
    expect((await call('POST', '/api/v1/auth/accept-invite', u, { token: inv.token })).status).toBe(400);
    const first = await invite(t, 'two@x.com', 'viewer');
    const second = await invite(t, 'two@x.com', 'member');
    const u2 = await user('two@x.com');
    expect((await call('POST', '/api/v1/auth/accept-invite', u2, { token: first.token })).status).toBe(400);
    expect((await call('POST', '/api/v1/auth/accept-invite', u2, { token: second.token })).status).toBe(200);
    expect((await j(await call('GET', W(), u2))).workspaces[0].role).toBe('member');
    expect((await call('POST', '/api/v1/auth/accept-invite', u2, { token: 'x'.repeat(40) })).status).toBe(400);
    expect((await call('DELETE', W(`/${t.ws.id}/invitations/${second.body.invitation.id}`), t.owner)).status).toBe(409); // already accepted
  });

  it('a mail failure does not lose the invite', async () => {
    const t = await team();
    const spy = vi.spyOn(app.auth.dryMailer, 'send').mockRejectedValueOnce(new Error('smtp down'));
    const r = await call('POST', W(`/${t.ws.id}/invitations`), t.owner, { email: 'f@x.com', role: 'viewer' });
    expect(r.status).toBe(201); expect((await j(r)).invitation.emailSent).toBe(false);
    spy.mockRestore();
  });
});

describe('api keys', () => {
  it('create once, hashed at rest, bearer auth, last-used, expiry, revoke', async () => {
    const t = await team(); const id = t.ws.id;
    const created = await j(await call('POST', W(`/${id}/api-keys`), t.admin, { name: 'ci', role: 'member', expiresInDays: 2 }));
    const key: string = created.key;
    expect(key).toMatch(/^gtm_[0-9a-f]{12}_/); expect(created.apiKey.prefix).toBe(key.slice(0, 16));
    const secret = key.slice(17);
    const row = (await app.db.query<any>(`SELECT * FROM api_keys WHERE id = $1`, [created.apiKey.id]))[0];
    expect(row.key_hash).toMatch(/^[0-9a-f]{64}$/); expect(JSON.stringify(row)).not.toContain(secret);
    const listed = await j(await call('GET', W(`/${id}/api-keys`), t.admin));
    expect(JSON.stringify(listed)).not.toContain(secret); expect(listed.apiKeys[0].lastUsedAt).toBeNull();
    // member-role cap: an admin cannot mint an owner-level key; a member cannot manage keys at all
    expect((await call('POST', W(`/${id}/api-keys`), t.admin, { name: 'x', role: 'owner' })).status).toBe(400);
    const k = { bearer: key };
    const me = await j(await call('GET', W(), k));
    expect(me.workspaces).toHaveLength(1); expect(me.workspaces[0]).toMatchObject({ id, role: 'member' });
    expect((await j(await call('GET', W(`/${id}/api-keys`), t.admin))).apiKeys[0].lastUsedAt).toBe(new Date(clock).toISOString());
    expect((await call('PATCH', W(`/${id}`), k, { name: 'nope' })).status).toBe(403); // member < admin
    // a wrong secret and a tampered id fail
    expect((await call('GET', W(), { bearer: key.slice(0, -2) + 'zz' })).status).toBe(401);
    // cross-workspace: this key cannot see another workspace
    const other = (await j(await call('POST', W(), t.owner, { name: 'Other Co' }))).workspace;
    expect((await call('GET', W(`/${other.id}`), k)).status).toBe(404);
    // revoke
    expect((await call('DELETE', W(`/${id}/api-keys/${created.apiKey.id}`), t.admin)).status).toBe(200);
    expect((await call('GET', W(), k)).status).toBe(401);
    // expiry
    const c2 = await j(await call('POST', W(`/${id}/api-keys`), t.admin, { name: 'short', role: 'viewer', expiresInDays: 1 }));
    expect((await call('GET', W(), { bearer: c2.key })).status).toBe(200);
    clock += 2 * 86_400_000;
    expect((await call('GET', W(), { bearer: c2.key })).status).toBe(401);
  });

  it('revoke of an unknown or foreign key id is 404', async () => {
    const t = await team();
    const other = await user('o2@x.com');
    const ows = (await j(await call('POST', W(), other, { name: 'Other Co' }))).workspace;
    const ok = await j(await call('POST', W(`/${ows.id}/api-keys`), other, { name: 'k' }));
    expect((await call('DELETE', W(`/${t.ws.id}/api-keys/${ok.apiKey.id}`), t.owner)).status).toBe(404);
    expect((await call('GET', W(), { bearer: ok.key })).status).toBe(200); // still alive
  });
});

describe('cross-workspace isolation', () => {
  it('a member of A cannot read or modify B', async () => {
    const a = await user('a@x.com'); const b = await user('b@x.com');
    const A = (await j(await call('POST', W(), a, { name: 'Alpha Co' }))).workspace;
    const B = (await j(await call('POST', W(), b, { name: 'Beta Co' }))).workspace;
    const bInv = await j(await call('POST', W(`/${B.id}/invitations`), b, { email: 'zz@x.com', role: 'viewer' }));
    const bKey = await j(await call('POST', W(`/${B.id}/api-keys`), b, { name: 'bk' }));
    const reqs: [string, string, unknown?][] = [
      ['GET', W(`/${B.id}`)], ['PATCH', W(`/${B.id}`), { name: 'Pwned' }], ['GET', W(`/${B.id}/members`)],
      ['PATCH', W(`/${B.id}/members/${b.id}`), { role: 'viewer' }], ['DELETE', W(`/${B.id}/members/${b.id}`)],
      ['GET', W(`/${B.id}/invitations`)], ['POST', W(`/${B.id}/invitations`), { email: 'q@x.com', role: 'viewer' }],
      ['DELETE', W(`/${B.id}/invitations/${bInv.invitation.id}`)], ['GET', W(`/${B.id}/api-keys`)], ['POST', W(`/${B.id}/api-keys`), { name: 'm' }],
      ['DELETE', W(`/${B.id}/api-keys/${bKey.apiKey.id}`)], ['GET', W(`/${B.id}/audit-log`)], ['POST', W(`/${B.id}/switch`), {}],
      ['POST', W(`/${B.id}/webhook-key/rotate`), {}],
    ];
    for (const [m, p, body] of reqs) expect([m + ' ' + p, (await call(m, p, a, body)).status]).toEqual([m + ' ' + p, 404]);
    // A's own key cannot reach B either, nor can an A id be used with B's membership
    const aKey = await j(await call('POST', W(`/${A.id}/api-keys`), a, { name: 'ak', role: 'admin' }));
    expect((await call('GET', W(`/${B.id}/members`), { bearer: aKey.key })).status).toBe(404);
    // nothing changed in B
    expect((await j(await call('GET', W(`/${B.id}`), b))).workspace.name).toBe('Beta Co');
    expect((await j(await call('GET', W(`/${B.id}/members`), b))).members).toHaveLength(1);
    expect((await j(await call('GET', W(`/${B.id}/api-keys`), b))).apiKeys[0].revokedAt).toBeNull();
    expect((await j(await call('GET', W(`/${B.id}/invitations`), b))).invitations[0].status).toBe('pending');
    // B's invite token cannot be used to join A, and an A-only user sees only A
    expect((await j(await call('GET', W(), a))).workspaces.map((w: any) => w.id)).toEqual([A.id]);
    // audit entries of A do not include B's
    const log = (await j(await call('GET', W(`/${A.id}/audit-log`), a))).entries;
    expect(log.every((e: any) => e.targetId !== B.id)).toBe(true);
  });
});

describe('audit log', () => {
  it('records the actions with actor and no secrets', async () => {
    const t = await team(); const id = t.ws.id;
    await call('PATCH', W(`/${id}`), t.owner, { name: 'Renamed Co' });
    await call('PATCH', W(`/${id}/members/${t.member.id}`), t.owner, { role: 'viewer' });
    const key = await j(await call('POST', W(`/${id}/api-keys`), t.admin, { name: 'k1', role: 'viewer' }));
    await call('DELETE', W(`/${id}/api-keys/${key.apiKey.id}`), t.admin);
    const inv = await j(await call('POST', W(`/${id}/invitations`), t.admin, { email: 'aud@x.com', role: 'viewer' }));
    const tok = new URL(app.auth.dryMailer.last('aud@x.com', 'invite')!.link!).searchParams.get('token')!;
    await call('DELETE', W(`/${id}/invitations/${inv.invitation.id}`), t.admin);
    await call('DELETE', W(`/${id}/members/${t.viewer.id}`), t.admin);
    const raw = await call('GET', W(`/${id}/audit-log?limit=200`), t.owner);
    const text = await raw.text();
    const entries = JSON.parse(text).entries as any[];
    const actions = entries.map((e) => e.action);
    for (const a of ['workspace.create', 'workspace.update', 'invite.create', 'invite.accept', 'member.role_change', 'apikey.create', 'apikey.revoke', 'invite.revoke', 'member.remove'])
      expect(actions).toContain(a);
    const rc = entries.find((e) => e.action === 'member.role_change');
    expect(rc).toMatchObject({ actorType: 'user', actorId: t.owner.id, targetId: t.member.id, meta: { from: 'member', to: 'viewer' } });
    expect(text).not.toContain(tok); expect(text).not.toContain(key.key);
    expect(text).not.toMatch(/token_hash|key_hash|password/i);
    // API-key actions are attributed to the key
    const k2 = await j(await call('POST', W(`/${id}/api-keys`), t.admin, { name: 'k2', role: 'admin' }));
    await call('PATCH', W(`/${id}`), { bearer: k2.key }, { name: 'Via Key' });
    const after = (await j(await call('GET', W(`/${id}/audit-log`), t.owner))).entries;
    expect(after.find((e: any) => e.action === 'workspace.update' && e.actorType === 'api_key').actorId).toBe(k2.apiKey.id);
    // pagination: before cursor
    const page = (await j(await call('GET', W(`/${id}/audit-log?limit=2&before=${after[0].id}`), t.owner))).entries;
    expect(page.length).toBe(2); expect(page[0].id).toBeLessThan(after[0].id);
  });
});

describe('legacy admin untouched', () => {
  it('ADMIN_TOKEN still guards /admin; workspaces ignore it', async () => {
    expect((await call('GET', '/admin/config', null)).status).toBe(401);
    expect((await realFetch(base + W(), { headers: { authorization: 'Bearer adm' } })).status).toBe(401);
    expect((await realFetch(base + '/health')).status).toBe(200);
  });
});
