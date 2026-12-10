import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db.js';
import { DEFAULT_SCRYPT, hashPassword, passwordProblem, verifyPassword, type ScryptParams } from './password.js';
import type { AuthMailer, AuthProvider, AuthSession, AuthUser, ResetResult, SignInResult, SignUpResult, VerifyResult } from './types.js';

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const rand = (bytes = 32) => randomBytes(bytes).toString('base64url');
const iso = (d: Date) => d.toISOString();

export interface AuthConfig {
  idleMs: number;           // sliding idle expiry
  absoluteMs: number;       // hard cap from creation
  refreshAfterMs: number;   // only touch the row when last_seen is older than this
  verifyTtlMs: number;
  resetTtlMs: number;
  requireVerifiedEmail: boolean;
  maxFailedLogins: number;
  lockMs: number;
  publicUrl: string | null;
  scrypt: ScryptParams;
}

export const DEFAULT_AUTH_CONFIG: AuthConfig = {
  idleMs: 7 * 86_400_000,
  absoluteMs: 30 * 86_400_000,
  refreshAfterMs: 60_000,
  verifyTtlMs: 24 * 3_600_000,
  resetTtlMs: 3_600_000,
  requireVerifiedEmail: true,
  maxFailedLogins: 10,
  lockMs: 15 * 60_000,
  publicUrl: null,
  scrypt: DEFAULT_SCRYPT,
};

export const normEmail = (e: string) => e.trim().toLowerCase();
export const validEmail = (e: string) => e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

type TokenKind = 'verify_email' | 'reset_password';

export function createAuthService(deps: { db: Db; mailer: AuthMailer; now?: () => Date; config?: Partial<AuthConfig> }): AuthProvider & {
  settled(): Promise<void>;
  config: AuthConfig;
  audit(action: string, o?: { userId?: string | null; ip?: string; meta?: Record<string, unknown> }): Promise<void>;
} {
  const { db, mailer } = deps;
  const now = deps.now ?? (() => new Date());
  const cfg: AuthConfig = { ...DEFAULT_AUTH_CONFIG, ...deps.config };
  const pending = new Set<Promise<unknown>>();
  // Mail is sent in the background so response time does not reveal whether an account exists.
  const background = (p: Promise<unknown>) => {
    const q = p.catch((e) => console.error('[auth] background task failed:', String(e))).finally(() => pending.delete(q));
    pending.add(q);
  };

  async function audit(action: string, o: { userId?: string | null; ip?: string; meta?: Record<string, unknown> } = {}) {
    try {
      await db.query(`INSERT INTO audit_log (ts, workspace_id, actor_type, actor_id, action, ip, meta) VALUES ($1::timestamptz, NULL, $2, $3, $4, $5, $6::jsonb)`,
        [iso(now()), o.userId ? 'user' : 'system', o.userId ?? null, action, o.ip ?? null, JSON.stringify(o.meta ?? {})]);
    } catch (e) { console.error('[auth] audit failed:', String(e)); }
  }

  const link = (path: string, token: string) => `${(cfg.publicUrl ?? 'http://localhost:8080').replace(/\/+$/, '')}${path}?token=${encodeURIComponent(token)}`;

  async function issueToken(userId: string, kind: TokenKind, ttlMs: number): Promise<string> {
    const token = rand();
    // One live token per user and kind: a newer request supersedes the older link.
    await db.query(`UPDATE auth_tokens SET used_at = $3::timestamptz WHERE user_id = $1 AND kind = $2 AND used_at IS NULL`, [userId, kind, iso(now())]);
    await db.query(`INSERT INTO auth_tokens (id, user_id, kind, expires_at, created_at) VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz)`,
      [sha256(token), userId, kind, iso(new Date(now().getTime() + ttlMs)), iso(now())]);
    return token;
  }

  /** Atomic single-use: only one caller can flip used_at, and only before expiry. */
  async function consumeToken(token: string, kind: TokenKind): Promise<string | null> {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
    const rows = await db.query<{ user_id: string }>(
      `UPDATE auth_tokens SET used_at = $3::timestamptz WHERE id = $1 AND kind = $2 AND used_at IS NULL AND expires_at > $3::timestamptz RETURNING user_id`,
      [sha256(token), kind, iso(now())],
    );
    return rows[0]?.user_id ?? null;
  }

  const sendVerify = async (userId: string, email: string) => {
    const token = await issueToken(userId, 'verify_email', cfg.verifyTtlMs);
    const l = link('/app/verify-email', token);
    await mailer.send({ kind: 'verify_email', to: email, subject: 'Confirm your email', link: l, text: `Confirm your email address to finish setting up your account:\n\n${l}\n\nThis link works once and expires in 24 hours. If you did not sign up, ignore this message.` });
  };

  const toUser = (r: any): AuthUser => ({ id: r.id, email: r.email, name: r.name ?? null, emailVerified: !!r.email_verified_at });

  // A real hash to compare against when the account does not exist, so response time does not leak existence.
  let dummy: Promise<{ algo: string; hash: string }> | undefined;
  const dummyHash = () => (dummy ??= hashPassword(rand(8), cfg.scrypt));

  async function revokeAll(userId: string, reason: string): Promise<number> {
    const r = await db.query(`UPDATE sessions SET revoked_at = $2::timestamptz, revoked_reason = $3 WHERE user_id = $1 AND revoked_at IS NULL RETURNING id`, [userId, iso(now()), reason]);
    return r.length;
  }

  return {
    config: cfg,
    audit,
    settled: async () => { while (pending.size) await Promise.all([...pending]); },

    async signUp({ email, password, name, ip }): Promise<SignUpResult> {
      const norm = normEmail(email);
      if (!validEmail(norm)) return { ok: false, reason: 'invalid_email', message: 'Enter a valid email address.' };
      const problem = passwordProblem(password, norm);
      if (problem) return { ok: false, reason: 'weak_password', message: problem };
      const pw = await hashPassword(password, cfg.scrypt); // always hash: constant work whether or not the email exists
      const id = 'usr_' + rand(12);
      const cleanName = (name ?? '').trim().slice(0, 120) || null;
      const inserted = await db.query<{ id: string }>(
        `INSERT INTO users (id, email, email_norm, name, created_at) VALUES ($1, $2, $3, $4, $5::timestamptz) ON CONFLICT (email_norm) DO NOTHING RETURNING id`,
        [id, email.trim(), norm, cleanName, iso(now())],
      );
      if (inserted.length) {
        await db.query(`INSERT INTO password_credentials (user_id, algo, hash, updated_at) VALUES ($1, $2, $3, $4::timestamptz)`, [id, pw.algo, pw.hash, iso(now())]);
        await audit('auth.signup', { userId: id, ip });
        background(sendVerify(id, norm));
      } else {
        const ex = (await db.query<any>(`SELECT id, email_verified_at, status FROM users WHERE email_norm = $1`, [norm]))[0];
        if (ex && ex.status === 'active') {
          if (!ex.email_verified_at) background(sendVerify(ex.id, norm));
          else background(mailer.send({ kind: 'account_exists', to: norm, subject: 'You already have an account', text: `Someone tried to sign up with this email address, but an account already exists. You can sign in, or reset your password if you forgot it:\n\n${(cfg.publicUrl ?? 'http://localhost:8080').replace(/\/+$/, '')}/app/forgot-password\n\nIf this was not you, ignore this message.` }));
        }
      }
      return { ok: true };
    },

    async signIn({ email, password, ip, userAgent }): Promise<SignInResult> {
      const norm = normEmail(email);
      const u = (await db.query<any>(
        `SELECT u.*, c.algo, c.hash FROM users u LEFT JOIN password_credentials c ON c.user_id = u.id WHERE u.email_norm = $1`, [norm]))[0];
      const locked = u?.locked_until && new Date(u.locked_until).getTime() > now().getTime();
      const cred = u?.hash && u.status === 'active' ? { algo: u.algo, hash: u.hash } : await dummyHash();
      const good = await verifyPassword(typeof password === 'string' ? password : '', cred);
      if (!u || u.status !== 'active' || !u.hash || locked || !good) {
        if (u && !locked) {
          const failed = (u.failed_logins ?? 0) + 1;
          const lockNow = failed >= cfg.maxFailedLogins;
          await db.query(`UPDATE users SET failed_logins = $2, locked_until = $3::timestamptz WHERE id = $1`, [u.id, lockNow ? 0 : failed, lockNow ? iso(new Date(now().getTime() + cfg.lockMs)) : null]);
          if (lockNow) await audit('auth.locked', { userId: u.id, ip });
        }
        await audit('auth.signin_failed', { userId: u?.id ?? null, ip });
        return { ok: false, reason: 'invalid_credentials' };
      }
      if (cfg.requireVerifiedEmail && !u.email_verified_at) return { ok: false, reason: 'email_not_verified' };
      await db.query(`UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = $2::timestamptz WHERE id = $1`, [u.id, iso(now())]);
      const token = rand();
      const csrf = rand(24);
      const t = now();
      const expires = new Date(t.getTime() + cfg.idleMs);
      const abs = new Date(t.getTime() + cfg.absoluteMs);
      const ws = (await db.query<{ workspace_id: string }>(`SELECT workspace_id FROM memberships WHERE user_id = $1 ORDER BY created_at LIMIT 1`, [u.id]))[0]?.workspace_id ?? null;
      await db.query(
        `INSERT INTO sessions (id, user_id, workspace_id, csrf_token, created_at, last_seen_at, rotated_at, expires_at, absolute_expires_at, ip, user_agent)
         VALUES ($1, $2, $3, $4, $5::timestamptz, $5::timestamptz, $5::timestamptz, $6::timestamptz, $7::timestamptz, $8, $9)`,
        [sha256(token), u.id, ws, csrf, iso(t), iso(expires), iso(abs), ip ?? null, (userAgent ?? '').slice(0, 300) || null],
      );
      await audit('auth.signin', { userId: u.id, ip });
      return { ok: true, token, session: { id: sha256(token), user: toUser(u), workspaceId: ws, csrfToken: csrf, expiresAt: expires } };
    },

    async authenticate(token): Promise<AuthSession | null> {
      if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
      const id = sha256(token);
      const t = now();
      const r = (await db.query<any>(
        `SELECT s.*, u.id AS uid, u.email, u.name, u.email_verified_at, u.status FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.id = $1 AND s.revoked_at IS NULL AND s.expires_at > $2::timestamptz AND s.absolute_expires_at > $2::timestamptz`,
        [id, iso(t)],
      ))[0];
      if (!r || r.status !== 'active') return null;
      let expires = new Date(r.expires_at);
      if (t.getTime() - new Date(r.last_seen_at).getTime() > cfg.refreshAfterMs) {
        // Sliding refresh, capped by the absolute lifetime.
        expires = new Date(Math.min(t.getTime() + cfg.idleMs, new Date(r.absolute_expires_at).getTime()));
        await db.query(`UPDATE sessions SET last_seen_at = $2::timestamptz, expires_at = $3::timestamptz WHERE id = $1`, [id, iso(t), iso(expires)]);
      }
      return { id, user: toUser({ id: r.uid, email: r.email, name: r.name, email_verified_at: r.email_verified_at }), workspaceId: r.workspace_id ?? null, csrfToken: r.csrf_token, expiresAt: expires };
    },

    async signOut(token) {
      if (typeof token !== 'string' || !token) return;
      await db.query(`UPDATE sessions SET revoked_at = $2::timestamptz, revoked_reason = 'signout' WHERE id = $1 AND revoked_at IS NULL`, [sha256(token), iso(now())]);
    },

    signOutAll: (userId, reason = 'signout_all') => revokeAll(userId, reason),

    async requestPasswordReset(email, ip) {
      const norm = normEmail(email);
      if (!validEmail(norm)) return;
      const u = (await db.query<any>(`SELECT id FROM users WHERE email_norm = $1 AND status = 'active'`, [norm]))[0];
      if (!u) return;
      background((async () => {
        const token = await issueToken(u.id, 'reset_password', cfg.resetTtlMs);
        const l = link('/app/reset-password', token);
        await audit('auth.reset_requested', { userId: u.id, ip });
        await mailer.send({ kind: 'reset_password', to: norm, subject: 'Reset your password', link: l, text: `Use this link to choose a new password:\n\n${l}\n\nThis link works once and expires in 1 hour. If you did not ask for this, ignore this message; your password has not changed.` });
      })());
    },

    async resetPassword(token, newPassword, ip): Promise<ResetResult> {
      // Check the password first so a weak choice does not burn the single-use token.
      const problem = passwordProblem(newPassword);
      if (problem) return { ok: false, reason: 'weak_password', message: problem };
      const userId = await consumeToken(token, 'reset_password');
      if (!userId) return { ok: false, reason: 'invalid_token' };
      const pw = await hashPassword(newPassword, cfg.scrypt);
      await db.query(
        `INSERT INTO password_credentials (user_id, algo, hash, updated_at) VALUES ($1, $2, $3, $4::timestamptz)
         ON CONFLICT (user_id) DO UPDATE SET algo = EXCLUDED.algo, hash = EXCLUDED.hash, updated_at = EXCLUDED.updated_at`,
        [userId, pw.algo, pw.hash, iso(now())],
      );
      // Possession of the mailbox is proven by the link, so the address counts as verified; failed-login state is cleared.
      await db.query(`UPDATE users SET failed_logins = 0, locked_until = NULL, email_verified_at = COALESCE(email_verified_at, $2::timestamptz) WHERE id = $1`, [userId, iso(now())]);
      const n = await revokeAll(userId, 'password_reset');
      await audit('auth.password_reset', { userId, ip, meta: { sessions_revoked: n } });
      return { ok: true };
    },

    async verifyEmail(token): Promise<VerifyResult> {
      const userId = await consumeToken(token, 'verify_email');
      if (!userId) return { ok: false, reason: 'invalid_token' };
      await db.query(`UPDATE users SET email_verified_at = COALESCE(email_verified_at, $2::timestamptz) WHERE id = $1`, [userId, iso(now())]);
      await audit('auth.email_verified', { userId });
      return { ok: true };
    },

    async workspacesFor(userId) {
      return db.query<{ id: string; name: string; role: string }>(
        `SELECT w.id, w.name, m.role FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = $1 AND w.status = 'active' ORDER BY m.created_at`, [userId]);
    },
  };
}
