import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db.js';
import type { AuthMailer, AuthUser } from '../auth/types.js';
import { normEmail, validEmail } from '../auth/service.js';
import { ROLE_RANK, type Role } from '../tenancy/scope.js';
import { canAssign } from './permissions.js';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const rand = (n = 32) => randomBytes(n).toString('base64url');
const iso = (d: Date) => d.toISOString();

export const INVITE_TTL_MS = 7 * 86_400_000;
export const API_KEY_ROLES = ['admin', 'member', 'viewer'] as const;
export const INVITE_ROLES = ['admin', 'member', 'viewer'] as const;

export type Actor = { type: 'user' | 'api_key' | 'system'; id: string | null; ip?: string | null };
export type Fail = { ok: false; status: number; error: string };
export type Ok<T> = { ok: true } & T;
const fail = (status: number, error: string): Fail => ({ ok: false, status, error });

export function slugify(s: string): string {
  return s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'workspace';
}

export interface WorkspaceServiceDeps { db: Db; mailer: AuthMailer; now?: () => Date; publicUrl?: () => string | null; /** Same switch as sign-in (AUTH_REQUIRE_VERIFIED_EMAIL). Default true. When false, an unverified user may create a workspace. */ requireVerifiedEmail?: () => boolean }

export function createWorkspaceService(deps: WorkspaceServiceDeps) {
  const { db, mailer } = deps;
  const now = deps.now ?? (() => new Date());
  const base = () => (deps.publicUrl?.() ?? 'http://localhost:8080').replace(/\/+$/, '');

  /** Audit rows never carry secrets: callers pass ids, roles and names only. */
  async function audit(workspaceId: string | null, actor: Actor, action: string, target?: { type: string; id: string }, meta: Record<string, unknown> = {}) {
    try {
      await db.query(
        `INSERT INTO audit_log (ts, workspace_id, actor_type, actor_id, action, target_type, target_id, ip, meta) VALUES ($1::timestamptz, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
        [iso(now()), workspaceId, actor.type, actor.id, action, target?.type ?? null, target?.id ?? null, actor.ip ?? null, JSON.stringify(meta)]);
    } catch (e) { console.error('[workspaces] audit failed:', String(e)); }
  }

  const wsRow = (r: any) => ({ id: r.id, name: r.name, slug: r.slug, status: r.status, createdAt: new Date(r.created_at).toISOString() });

  return {
    audit,

    // ---------- workspaces ----------
    async create(user: AuthUser, input: { name: string; slug?: string }, actor: Actor, sessionId?: string): Promise<Ok<{ workspace: ReturnType<typeof wsRow> & { role: Role; webhookKey: string } }> | Fail> {
      if (!user.emailVerified && (deps.requireVerifiedEmail?.() ?? true)) return fail(403, 'email_not_verified');
      const name = input.name.trim().slice(0, 80);
      if (name.length < 2) return fail(400, 'invalid_name');
      const wanted = input.slug ? slugify(input.slug) : slugify(name);
      if (input.slug && input.slug.trim() && slugify(input.slug) !== input.slug.trim().toLowerCase()) return fail(400, 'invalid_slug');
      const id = 'ws_' + randomBytes(9).toString('hex');
      const webhookKey = randomBytes(18).toString('base64url');
      let slug = wanted;
      for (let i = 0; i < 6; i++) {
        const row = await db.query<any>(
          `INSERT INTO workspaces (id, name, slug, webhook_key, status, created_by, created_at) VALUES ($1, $2, $3, $4, 'active', $5, $6::timestamptz) ON CONFLICT (slug) DO NOTHING RETURNING *`,
          [id, name, slug, webhookKey, user.id, iso(now())]);
        if (row[0]) {
          await db.query(`INSERT INTO memberships (workspace_id, user_id, role, created_at) VALUES ($1, $2, 'owner', $3::timestamptz)`, [id, user.id, iso(now())]);
          if (sessionId) await db.query(`UPDATE sessions SET workspace_id = $2 WHERE id = $1 AND workspace_id IS NULL`, [sessionId, id]);
          await audit(id, actor, 'workspace.create', { type: 'workspace', id }, { name, slug });
          return { ok: true, workspace: { ...wsRow(row[0]), role: 'owner', webhookKey } };
        }
        if (input.slug) return fail(409, 'slug_taken'); // an explicit slug is never silently changed
        slug = `${wanted}-${randomBytes(2).toString('hex')}`;
      }
      return fail(409, 'slug_taken');
    },

    async listFor(userId: string) {
      const rows = await db.query<any>(
        `SELECT w.*, m.role FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = $1 AND w.status = 'active' ORDER BY m.created_at`, [userId]);
      return rows.map((r) => ({ ...wsRow(r), role: r.role as Role }));
    },

    async membership(workspaceId: string, userId: string): Promise<Role | null> {
      const r = await db.query<{ role: Role }>(
        `SELECT m.role FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.status = 'active'`, [workspaceId, userId]);
      return r[0]?.role ?? null;
    },

    async get(workspaceId: string, includeKey: boolean) {
      const r = (await db.query<any>(`SELECT * FROM workspaces WHERE id = $1`, [workspaceId]))[0];
      if (!r) return null;
      return { ...wsRow(r), ...(includeKey ? { webhookKey: r.webhook_key as string | null } : {}) };
    },

    async update(workspaceId: string, input: { name?: string }, actor: Actor): Promise<Ok<{}> | Fail> {
      const name = (input.name ?? '').trim().slice(0, 80);
      if (name.length < 2) return fail(400, 'invalid_name');
      await db.query(`UPDATE workspaces SET name = $2 WHERE id = $1`, [workspaceId, name]);
      await audit(workspaceId, actor, 'workspace.update', { type: 'workspace', id: workspaceId }, { name });
      return { ok: true };
    },

    async switchActive(sessionId: string, userId: string, workspaceId: string, actor: Actor): Promise<Ok<{}> | Fail> {
      if (!(await this.membership(workspaceId, userId))) return fail(404, 'not_found');
      await db.query(`UPDATE sessions SET workspace_id = $2 WHERE id = $1`, [sessionId, workspaceId]);
      await audit(workspaceId, actor, 'workspace.switch', { type: 'workspace', id: workspaceId });
      return { ok: true };
    },

    async rotateWebhookKey(workspaceId: string, actor: Actor) {
      const key = randomBytes(18).toString('base64url');
      await db.query(`UPDATE workspaces SET webhook_key = $2 WHERE id = $1`, [workspaceId, key]);
      await audit(workspaceId, actor, 'webhook_key.rotate', { type: 'workspace', id: workspaceId });
      return key;
    },

    // ---------- members ----------
    async members(workspaceId: string) {
      const rows = await db.query<any>(
        `SELECT m.user_id, m.role, m.created_at, u.email, u.name FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $1 ORDER BY m.created_at, m.user_id`, [workspaceId]);
      return rows.map((r) => ({ userId: r.user_id as string, email: r.email as string, name: (r.name ?? null) as string | null, role: r.role as Role, joinedAt: new Date(r.created_at).toISOString() }));
    },

    async changeRole(workspaceId: string, actorRole: Role, targetUserId: string, role: string, actor: Actor): Promise<Ok<{ role: Role }> | Fail> {
      if (!(role in ROLE_RANK)) return fail(400, 'invalid_role');
      const newRole = role as Role;
      const cur = await this.membership(workspaceId, targetUserId);
      if (!cur) return fail(404, 'not_found');
      // Admins may only touch members/viewers and only grant member/viewer; owners may do anything.
      if (actorRole !== 'owner' && (!canAssign(actorRole, newRole) || !canAssign(actorRole, cur))) return fail(403, 'forbidden');
      if (cur === newRole) return { ok: true, role: newRole };
      // Atomic last-owner guard: a demotion only applies while another owner exists.
      const rows = await db.query(
        `UPDATE memberships SET role = $3 WHERE workspace_id = $1 AND user_id = $2
           AND ($3::text = 'owner' OR role <> 'owner' OR (SELECT count(*) FROM memberships o WHERE o.workspace_id = $1 AND o.role = 'owner') > 1) RETURNING user_id`,
        [workspaceId, targetUserId, newRole]);
      if (!rows.length) return fail(409, 'last_owner');
      await audit(workspaceId, actor, 'member.role_change', { type: 'user', id: targetUserId }, { from: cur, to: newRole });
      return { ok: true, role: newRole };
    },

    async removeMember(workspaceId: string, actorRole: Role, actorUserId: string | null, targetUserId: string, actor: Actor): Promise<Ok<{}> | Fail> {
      const cur = await this.membership(workspaceId, targetUserId);
      if (!cur) return fail(404, 'not_found');
      const self = actorUserId === targetUserId;
      if (!self && actorRole !== 'owner' && !canAssign(actorRole, cur)) return fail(403, 'forbidden');
      const rows = await db.query(
        `DELETE FROM memberships WHERE workspace_id = $1 AND user_id = $2
           AND (role <> 'owner' OR (SELECT count(*) FROM memberships o WHERE o.workspace_id = $1 AND o.role = 'owner') > 1) RETURNING user_id`,
        [workspaceId, targetUserId]);
      if (!rows.length) return fail(409, 'last_owner');
      await db.query(`UPDATE sessions SET workspace_id = NULL WHERE user_id = $1 AND workspace_id = $2`, [targetUserId, workspaceId]);
      await audit(workspaceId, actor, self ? 'member.leave' : 'member.remove', { type: 'user', id: targetUserId }, { role: cur });
      return { ok: true };
    },

    // ---------- invites ----------
    async createInvite(workspaceId: string, actorRole: Role, actorUserId: string, input: { email: string; role: string }, actor: Actor): Promise<Ok<{ invite: any }> | Fail> {
      const email = normEmail(input.email);
      if (!validEmail(email)) return fail(400, 'invalid_email');
      if (!(INVITE_ROLES as readonly string[]).includes(input.role)) return fail(400, 'invalid_role');
      const role = input.role as Role;
      if (!canAssign(actorRole, role)) return fail(403, 'forbidden');
      const existing = await db.query(`SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $1 AND u.email_norm = $2`, [workspaceId, email]);
      if (existing.length) return fail(409, 'already_member');
      const t = now();
      // One live invite per email and workspace: a newer one supersedes (revokes) the older link.
      await db.query(`UPDATE invitations SET revoked_at = $3::timestamptz WHERE workspace_id = $1 AND email_norm = $2 AND accepted_at IS NULL AND revoked_at IS NULL`, [workspaceId, email, iso(t)]);
      const token = rand();
      const id = 'inv_' + randomBytes(9).toString('hex');
      const expires = new Date(t.getTime() + INVITE_TTL_MS);
      await db.query(
        `INSERT INTO invitations (id, workspace_id, email_norm, role, token_hash, invited_by, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz)`,
        [id, workspaceId, email, role, sha256(token), actorUserId, iso(t), iso(expires)]);
      const ws = (await db.query<any>(`SELECT name FROM workspaces WHERE id = $1`, [workspaceId]))[0];
      const link = `${base()}/app/accept-invite?token=${encodeURIComponent(token)}`;
      let mailed = true;
      try {
        await mailer.send({ kind: 'invite', to: email, subject: `You are invited to ${ws?.name ?? 'a workspace'}`, link,
          text: `You have been invited to join ${ws?.name ?? 'a workspace'} as ${role}.\n\nSign in (or create an account with this email address), then open:\n\n${link}\n\nThis link works once and expires in 7 days.` });
      } catch (e) { mailed = false; console.error('[workspaces] invite mail failed:', String(e)); }
      await audit(workspaceId, actor, 'invite.create', { type: 'invitation', id }, { email, role });
      return { ok: true, invite: { id, email, role, expiresAt: iso(expires), emailSent: mailed } };
    },

    async listInvites(workspaceId: string) {
      const rows = await db.query<any>(
        `SELECT id, email_norm, role, created_at, expires_at, accepted_at, revoked_at FROM invitations WHERE workspace_id = $1 ORDER BY created_at DESC, id`, [workspaceId]);
      const t = now().getTime();
      return rows.map((r) => ({
        id: r.id as string, email: r.email_norm as string, role: r.role as Role,
        status: r.accepted_at ? 'accepted' : r.revoked_at ? 'revoked' : new Date(r.expires_at).getTime() <= t ? 'expired' : 'pending',
        createdAt: new Date(r.created_at).toISOString(), expiresAt: new Date(r.expires_at).toISOString(),
      }));
    },

    async revokeInvite(workspaceId: string, actorRole: Role, inviteId: string, actor: Actor): Promise<Ok<{}> | Fail> {
      const inv = (await db.query<any>(`SELECT role, accepted_at, revoked_at FROM invitations WHERE id = $1 AND workspace_id = $2`, [inviteId, workspaceId]))[0];
      if (!inv) return fail(404, 'not_found');
      if (!canAssign(actorRole, inv.role)) return fail(403, 'forbidden');
      if (inv.accepted_at) return fail(409, 'already_accepted');
      await db.query(`UPDATE invitations SET revoked_at = COALESCE(revoked_at, $3::timestamptz) WHERE id = $1 AND workspace_id = $2`, [inviteId, workspaceId, iso(now())]);
      await audit(workspaceId, actor, 'invite.revoke', { type: 'invitation', id: inviteId });
      return { ok: true };
    },

    /** The 2.2 InviteHook. The token is consumed only after the signed-in user's verified email matches the invite. */
    async acceptInvite(token: string, user: AuthUser): Promise<{ ok: true; workspaceId: string } | { ok: false; reason: string }> {
      if (typeof token !== 'string' || token.length < 20 || token.length > 200) return { ok: false, reason: 'invalid_token' };
      const hash = sha256(token);
      const t = iso(now());
      const inv = (await db.query<any>(`SELECT * FROM invitations WHERE token_hash = $1`, [hash]))[0];
      if (!inv || inv.accepted_at || inv.revoked_at || new Date(inv.expires_at).getTime() <= now().getTime()) return { ok: false, reason: 'invalid_token' };
      // The invite token was sent to the invited address, so presenting it proves the mailbox: the email must match, and an
      // unverified account (possible when AUTH_REQUIRE_VERIFIED_EMAIL=false) becomes verified by accepting.
      if (normEmail(user.email) !== inv.email_norm) return { ok: false, reason: 'email_mismatch' };
      const ws = (await db.query<any>(`SELECT status FROM workspaces WHERE id = $1`, [inv.workspace_id]))[0];
      if (!ws || ws.status !== 'active') return { ok: false, reason: 'invalid_token' };
      const used = await db.query(
        `UPDATE invitations SET accepted_at = $2::timestamptz, accepted_by = $3 WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > $2::timestamptz RETURNING id`,
        [inv.id, t, user.id]);
      if (!used.length) return { ok: false, reason: 'invalid_token' }; // lost a race with another accept or a revoke
      // An existing membership keeps its (possibly higher) role.
      await db.query(
        `INSERT INTO memberships (workspace_id, user_id, role, invited_by, created_at) VALUES ($1, $2, $3, $4, $5::timestamptz) ON CONFLICT (workspace_id, user_id) DO NOTHING`,
        [inv.workspace_id, user.id, inv.role, inv.invited_by, t]);
      if (!user.emailVerified) await db.query(`UPDATE users SET email_verified_at = COALESCE(email_verified_at, $2::timestamptz) WHERE id = $1`, [user.id, t]);
      await audit(inv.workspace_id, { type: 'user', id: user.id }, 'invite.accept', { type: 'invitation', id: inv.id }, { role: inv.role, ...(user.emailVerified ? {} : { verified_by_invite: true }) });
      return { ok: true, workspaceId: inv.workspace_id };
    },

    // ---------- API keys ----------
    async createApiKey(workspaceId: string, actorRole: Role, actorUserId: string, input: { name: string; role?: string; expiresInDays?: number }, actor: Actor): Promise<Ok<{ key: string; apiKey: any }> | Fail> {
      const name = input.name.trim().slice(0, 80);
      if (!name) return fail(400, 'invalid_name');
      const role = (input.role ?? 'member') as Role;
      if (!(API_KEY_ROLES as readonly string[]).includes(role)) return fail(400, 'invalid_role');
      if (ROLE_RANK[role] > ROLE_RANK[actorRole]) return fail(403, 'forbidden');
      let expires: Date | null = null;
      if (input.expiresInDays !== undefined) {
        if (!Number.isFinite(input.expiresInDays) || input.expiresInDays < 1 || input.expiresInDays > 3650) return fail(400, 'invalid_expiry');
        expires = new Date(now().getTime() + Math.floor(input.expiresInDays) * 86_400_000);
      }
      const id = randomBytes(6).toString('hex');
      const secret = rand(32);
      await db.query(
        `INSERT INTO api_keys (id, workspace_id, name, key_hash, role, created_by, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz)`,
        [id, workspaceId, name, sha256(secret), role, actorUserId, iso(now()), expires ? iso(expires) : null]);
      await audit(workspaceId, actor, 'apikey.create', { type: 'api_key', id }, { name, role });
      return { ok: true, key: `gtm_${id}_${secret}`, apiKey: { id, name, role, prefix: `gtm_${id}`, createdAt: iso(now()), expiresAt: expires ? iso(expires) : null } };
    },

    async listApiKeys(workspaceId: string) {
      const rows = await db.query<any>(`SELECT id, name, role, created_at, last_used_at, expires_at, revoked_at FROM api_keys WHERE workspace_id = $1 ORDER BY created_at DESC, id`, [workspaceId]);
      return rows.map((r) => ({
        id: r.id as string, name: r.name as string, role: r.role as Role, prefix: `gtm_${r.id}`,
        createdAt: new Date(r.created_at).toISOString(),
        lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
        expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
        revokedAt: r.revoked_at ? new Date(r.revoked_at).toISOString() : null,
      }));
    },

    async revokeApiKey(workspaceId: string, keyId: string, actor: Actor): Promise<Ok<{}> | Fail> {
      const r = await db.query(`UPDATE api_keys SET revoked_at = COALESCE(revoked_at, $3::timestamptz) WHERE id = $1 AND workspace_id = $2 RETURNING id`, [keyId, workspaceId, iso(now())]);
      if (!r.length) return fail(404, 'not_found');
      await audit(workspaceId, actor, 'apikey.revoke', { type: 'api_key', id: keyId });
      return { ok: true };
    },

    /** Bearer auth: resolves `gtm_<id>_<secret>` to a workspace and the key's role. Updates last_used_at at most once a minute. */
    async authenticateApiKey(raw: string): Promise<{ workspaceId: string; keyId: string; role: Role } | null> {
      const m = /^gtm_([0-9a-f]{12})_([A-Za-z0-9_-]{20,100})$/.exec(raw);
      if (!m) return null;
      const t = now();
      const r = (await db.query<any>(
        `SELECT k.*, w.status AS ws_status FROM api_keys k JOIN workspaces w ON w.id = k.workspace_id WHERE k.id = $1`, [m[1]]))[0];
      if (!r) return null;
      const a = Buffer.from(sha256(m[2]!)), b = Buffer.from(r.key_hash);
      if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
      if (r.revoked_at || r.ws_status !== 'active' || (r.expires_at && new Date(r.expires_at).getTime() <= t.getTime())) return null;
      if (!r.last_used_at || t.getTime() - new Date(r.last_used_at).getTime() > 60_000) await db.query(`UPDATE api_keys SET last_used_at = $2::timestamptz WHERE id = $1`, [r.id, iso(t)]);
      return { workspaceId: r.workspace_id, keyId: r.id, role: r.role };
    },

    // ---------- audit ----------
    async auditLog(workspaceId: string, limit = 100, beforeId?: number) {
      const rows = await db.query<any>(
        `SELECT id, ts, actor_type, actor_id, action, target_type, target_id, meta FROM audit_log WHERE workspace_id = $1 ${beforeId ? 'AND id < $3' : ''} ORDER BY id DESC LIMIT $2`,
        beforeId ? [workspaceId, Math.min(Math.max(limit, 1), 200), beforeId] : [workspaceId, Math.min(Math.max(limit, 1), 200)]);
      return rows.map((r) => ({ id: Number(r.id), ts: new Date(r.ts).toISOString(), actorType: r.actor_type, actorId: r.actor_id, action: r.action, targetType: r.target_type, targetId: r.target_id, meta: r.meta }));
    },
  };
}
export type WorkspaceService = ReturnType<typeof createWorkspaceService>;
