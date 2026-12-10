import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openDb, type Db } from '../src/db.js';
import { hashPassword, verifyPassword, passwordProblem } from '../src/auth/password.js';
import { createAuthService, sha256 } from '../src/auth/service.js';
import { DryRunMailer, createChannelMailer } from '../src/auth/mailer.js';
import { RateLimiter, checkRate } from '../src/auth/rate-limit.js';
import { FakeAdapter } from '../src/channels/fake.js';

const FAST = { N: 1024, r: 8, p: 1 };
const PW = 'correct horse battery';
let db: Db; let clock: number; let mailer: DryRunMailer;
const now = () => new Date(clock);
const mk = (cfg = {}) => createAuthService({ db, mailer, now, config: { scrypt: FAST, publicUrl: 'https://app.test', ...cfg } });
const tokenOf = (kind: 'verify_email' | 'reset_password', to = 'a@x.com') => new URL(mailer.last(to, kind)!.link!).searchParams.get('token')!;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  db = await openDb(); clock = Date.parse('2026-01-01T00:00:00Z'); mailer = new DryRunMailer();
});
afterEach(async () => { vi.restoreAllMocks(); await db.close(); });

describe('password hashing', () => {
  it('uses per-user salt, verifies, rejects wrong, params travel with the hash', async () => {
    const a = await hashPassword(PW, FAST), b = await hashPassword(PW, FAST);
    expect(a.hash).not.toBe(b.hash);
    expect(a.algo).toBe('scrypt$1024$8$1');
    expect(await verifyPassword(PW, a)).toBe(true);
    expect(await verifyPassword(PW + 'x', a)).toBe(false);
    expect(await verifyPassword(PW, { algo: 'bcrypt', hash: 'x' })).toBe(false);
    expect(await verifyPassword(PW, { algo: 'scrypt$1024$8$1', hash: 'garbage' })).toBe(false);
  });
  it('enforces the policy', () => {
    expect(passwordProblem('short')).toMatch(/at least 10/);
    expect(passwordProblem('a'.repeat(129))).toMatch(/at most/);
    expect(passwordProblem('aaaaaaaaaaaa')).toBeTruthy();
    expect(passwordProblem('someone@example.com', 'Someone@Example.com')).toMatch(/email/);
    expect(passwordProblem(PW)).toBeNull();
  });
});

describe('signup, verification, signin', () => {
  it('requires verified email, then signs in', async () => {
    const s = mk();
    expect((await s.signUp({ email: 'A@x.com', password: PW })).ok).toBe(true);
    await s.settled();
    expect(mailer.last('a@x.com', 'verify_email')).toBeTruthy();
    expect(await s.signIn({ email: 'a@x.com', password: PW })).toEqual({ ok: false, reason: 'email_not_verified' });
    expect((await s.verifyEmail(tokenOf('verify_email'))).ok).toBe(true);
    const r = await s.signIn({ email: ' a@X.com ', password: PW });
    expect(r.ok).toBe(true);
  });
  it('rejects bad email and weak password', async () => {
    const s = mk();
    expect(await s.signUp({ email: 'nope', password: PW })).toMatchObject({ ok: false, reason: 'invalid_email' });
    expect(await s.signUp({ email: 'a@x.com', password: 'short' })).toMatchObject({ ok: false, reason: 'weak_password' });
  });
  it('stores only hashes: password and session token are not in the database', async () => {
    const s = mk({ requireVerifiedEmail: false });
    await s.signUp({ email: 'a@x.com', password: PW }); await s.settled();
    const r = await s.signIn({ email: 'a@x.com', password: PW });
    if (!r.ok) throw new Error('signin');
    const dump = JSON.stringify([await db.query('SELECT * FROM sessions'), await db.query('SELECT * FROM password_credentials'), await db.query('SELECT * FROM auth_tokens')]);
    expect(dump).not.toContain(PW);
    expect(dump).not.toContain(r.token);
    expect(dump).not.toContain(tokenOf('verify_email'));
    expect((await db.query('SELECT id FROM sessions'))[0].id).toBe(sha256(r.token));
  });
  it('locks the account after repeated failures', async () => {
    const s = mk({ requireVerifiedEmail: false, maxFailedLogins: 3 });
    await s.signUp({ email: 'a@x.com', password: PW });
    for (let i = 0; i < 3; i++) expect((await s.signIn({ email: 'a@x.com', password: 'wrong wrong wrong' })).ok).toBe(false);
    expect((await s.signIn({ email: 'a@x.com', password: PW })).ok).toBe(false); // locked, generic answer
    clock += 16 * 60_000;
    expect((await s.signIn({ email: 'a@x.com', password: PW })).ok).toBe(true);
  });
});

describe('sessions', () => {
  async function signedIn(s = mk({ requireVerifiedEmail: false })) {
    await s.signUp({ email: 'a@x.com', password: PW });
    const r = await s.signIn({ email: 'a@x.com', password: PW });
    if (!r.ok) throw new Error('signin');
    return { s, token: r.token, userId: r.session.user.id };
  }
  it('authenticates, slides the idle expiry, and caps at the absolute lifetime', async () => {
    const { s, token } = await signedIn();
    const day = 86_400_000;
    clock += 6 * day;
    const a = await s.authenticate(token);
    expect(a).toBeTruthy();
    expect(a!.expiresAt.getTime()).toBe(clock + 7 * day); // refreshed
    clock += 6 * day; expect(await s.authenticate(token)).toBeTruthy();
    clock += 6 * day; expect(await s.authenticate(token)).toBeTruthy();
    clock += 6 * day; expect(await s.authenticate(token)).toBeTruthy(); // day 24
    clock += 5 * day; const last = await s.authenticate(token); // day 29: capped to day 30
    expect(last!.expiresAt.getTime()).toBe(Date.parse('2026-01-01T00:00:00Z') + 30 * day);
    clock += 2 * day;
    expect(await s.authenticate(token)).toBeNull(); // absolute expiry
  });
  it('expires when idle for longer than 7 days', async () => {
    const { s, token } = await signedIn();
    clock += 7 * 86_400_000 + 1000;
    expect(await s.authenticate(token)).toBeNull();
  });
  it('rejects unknown tokens and revokes on signout and signout-all', async () => {
    const { s, token, userId } = await signedIn();
    expect(await s.authenticate('x'.repeat(43))).toBeNull();
    expect(await s.authenticate(token)).toBeTruthy();
    await s.signOut(token);
    expect(await s.authenticate(token)).toBeNull();
    const r2 = await s.signIn({ email: 'a@x.com', password: PW }); const r3 = await s.signIn({ email: 'a@x.com', password: PW });
    if (!r2.ok || !r3.ok) throw new Error();
    expect(await s.signOutAll(userId)).toBe(2);
    expect(await s.authenticate(r2.token)).toBeNull(); expect(await s.authenticate(r3.token)).toBeNull();
  });
  it('disabled users lose their sessions', async () => {
    const { s, token, userId } = await signedIn();
    await db.query(`UPDATE users SET status='disabled' WHERE id=$1`, [userId]);
    expect(await s.authenticate(token)).toBeNull();
  });
});

describe('verification and reset tokens', () => {
  it('reset token is single use, expires, revokes all sessions, replaces the password', async () => {
    const s = mk();
    await s.signUp({ email: 'a@x.com', password: PW }); await s.settled();
    await s.verifyEmail(tokenOf('verify_email'));
    const si = await s.signIn({ email: 'a@x.com', password: PW }); if (!si.ok) throw new Error();
    await s.requestPasswordReset('a@x.com'); await s.settled();
    const t = tokenOf('reset_password');
    expect(await s.resetPassword(t, 'short')).toMatchObject({ ok: false, reason: 'weak_password' }); // does not burn the token
    expect((await s.resetPassword(t, 'a brand new passphrase')).ok).toBe(true);
    expect(await s.resetPassword(t, 'another new passphrase')).toMatchObject({ ok: false, reason: 'invalid_token' }); // single use
    expect(await s.authenticate(si.token)).toBeNull(); // sessions revoked
    expect((await s.signIn({ email: 'a@x.com', password: PW })).ok).toBe(false);
    expect((await s.signIn({ email: 'a@x.com', password: 'a brand new passphrase' })).ok).toBe(true);
  });
  it('tokens expire and are stored hashed; a newer request supersedes the older link', async () => {
    const s = mk();
    await s.signUp({ email: 'a@x.com', password: PW }); await s.settled();
    await s.verifyEmail(tokenOf('verify_email'));
    await s.requestPasswordReset('a@x.com'); await s.settled();
    const t1 = tokenOf('reset_password');
    expect(JSON.stringify(await db.query('SELECT id FROM auth_tokens'))).not.toContain(t1);
    clock += 30_000;
    await s.requestPasswordReset('a@x.com'); await s.settled();
    const t2 = tokenOf('reset_password');
    expect(t2).not.toBe(t1);
    expect(await s.resetPassword(t1, 'a brand new passphrase')).toMatchObject({ ok: false, reason: 'invalid_token' });
    clock += 61 * 60_000;
    expect(await s.resetPassword(t2, 'a brand new passphrase')).toMatchObject({ ok: false, reason: 'invalid_token' }); // expired
  });
  it('verify token is single use and expires; wrong kind is rejected', async () => {
    const s = mk();
    await s.signUp({ email: 'a@x.com', password: PW }); await s.settled();
    const t = tokenOf('verify_email');
    expect(await s.resetPassword(t, 'a brand new passphrase')).toMatchObject({ ok: false, reason: 'invalid_token' });
    expect((await s.verifyEmail(t)).ok).toBe(true);
    expect((await s.verifyEmail(t)).ok).toBe(false);
    await s.signUp({ email: 'b@x.com', password: PW }); await s.settled();
    const tb = tokenOf('verify_email', 'b@x.com');
    clock += 25 * 3_600_000;
    expect((await s.verifyEmail(tb)).ok).toBe(false);
  });
  it('concurrent use of one token succeeds exactly once', async () => {
    const s = mk();
    await s.signUp({ email: 'a@x.com', password: PW }); await s.settled();
    const t = tokenOf('verify_email');
    const rs = await Promise.all([s.verifyEmail(t), s.verifyEmail(t), s.verifyEmail(t)]);
    expect(rs.filter((r) => r.ok).length).toBe(1);
  });
});

describe('no account enumeration', () => {
  it('signup and forgot answer the same for existing and unknown emails; signin is generic', async () => {
    const s = mk();
    await s.signUp({ email: 'a@x.com', password: PW }); await s.settled();
    await s.verifyEmail(tokenOf('verify_email'));
    expect(await s.signUp({ email: 'a@x.com', password: PW })).toEqual(await s.signUp({ email: 'new@x.com', password: PW }));
    await s.settled();
    expect(mailer.last('a@x.com', 'account_exists')).toBeTruthy();
    expect(await s.requestPasswordReset('a@x.com')).toBe(await s.requestPasswordReset('ghost@x.com'));
    await s.settled();
    expect(mailer.last('ghost@x.com')).toBeUndefined();
    const bad = await s.signIn({ email: 'a@x.com', password: 'wrong wrong wrong' });
    const ghost = await s.signIn({ email: 'ghost@x.com', password: 'wrong wrong wrong' });
    expect(bad).toEqual(ghost);
  });
});

describe('rate limiter', () => {
  it('limits per ip+email and per ip, and the window resets', () => {
    let t = 0; const rl = new RateLimiter(() => t);
    for (let i = 0; i < 3; i++) expect(checkRate(rl, 'forgot', '1.1.1.1', 'a@x.com').ok).toBe(true);
    const r = checkRate(rl, 'forgot', '1.1.1.1', 'a@x.com');
    expect(r).toMatchObject({ ok: false }); expect((r as any).retryAfterSec).toBeGreaterThan(0);
    expect(checkRate(rl, 'forgot', '1.1.1.1', 'b@x.com').ok).toBe(true); // other email still has budget
    expect(checkRate(rl, 'forgot', '2.2.2.2', 'a@x.com').ok).toBe(true); // other ip too
    t += 61 * 60_000;
    expect(checkRate(rl, 'forgot', '1.1.1.1', 'a@x.com').ok).toBe(true);
  });
});

describe('mailer', () => {
  it('never sends through a dry-run adapter; uses a live adapter otherwise', async () => {
    const dry = new DryRunMailer(); const fake = new FakeAdapter('email');
    await createChannelMailer(() => ({ adapter: fake, dryRun: true }), dry).send({ kind: 'verify_email', to: 'a@x.com', subject: 's', text: 't' });
    expect(fake.sent.length).toBe(0); expect(dry.outbox.length).toBe(1);
    const live = Object.assign(new FakeAdapter('email'), { dryRun: false as any });
    await createChannelMailer(() => ({ adapter: live, dryRun: false }), dry).send({ kind: 'verify_email', to: 'a@x.com', subject: 's', text: 't' });
    expect(live.sent[0]!.lead.email).toBe('a@x.com');
  });
});
