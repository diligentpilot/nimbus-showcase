import type http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { checkRate, RateLimiter, type RateAction } from './rate-limit.js';
import { normEmail } from './service.js';
import type { AuthProvider, AuthSession, InviteHook } from './types.js';

type Env = Record<string, string | undefined>;
const MAX_JSON = 32 * 1024;
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const safeEq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) { try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* ignore malformed */ } }
  }
  return out;
}

export interface AuthRoutesOpts {
  auth: AuthProvider & { audit?: (a: string, o?: any) => Promise<void> };
  env: () => Env;
  limiter?: RateLimiter;
  invites?: () => InviteHook | null;
}

export function cookieSettings(env: Env) {
  const secure = env.AUTH_COOKIE_SECURE ? env.AUTH_COOKIE_SECURE === 'true' : /^https:/i.test(env.PUBLIC_URL ?? '');
  return { secure, name: secure ? '__Host-gtm_session' : 'gtm_session' };
}

export function clientIp(req: http.IncomingMessage, env: Env): string {
  if (env.TRUST_PROXY === 'true') {
    const xf = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (xf.length) return xf[xf.length - 1]!; // the entry our own proxy appended
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/** Origin allowed: same host as the request, PUBLIC_URL, or AUTH_ALLOWED_ORIGINS (comma list). A missing Origin is allowed here (the CSRF header covers it). */
export function originAllowed(req: http.IncomingMessage, env: Env): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  let o: URL;
  try { o = new URL(origin); } catch { return false; }
  const allowed = new Set<string>();
  if (env.PUBLIC_URL) { try { allowed.add(new URL(env.PUBLIC_URL).origin); } catch { /* ignore */ } }
  for (const x of (env.AUTH_ALLOWED_ORIGINS ?? '').split(',')) { const t = x.trim(); if (t) { try { allowed.add(new URL(t).origin); } catch { /* ignore */ } } }
  if (allowed.has(o.origin)) return true;
  const host = String((env.TRUST_PROXY === 'true' && req.headers['x-forwarded-host']) || req.headers.host || '');
  return !!host && o.host === host;
}

/** CSRF for cookie-authenticated mutating requests: Origin check plus X-CSRF-Token equal to the session's token. Exported for later route groups (2.3). */
export function csrfOk(req: http.IncomingMessage, session: AuthSession, env: Env): boolean {
  if (!originAllowed(req, env)) return false;
  const given = req.headers['x-csrf-token'];
  return typeof given === 'string' && safeEq(given, session.csrfToken);
}

export function readJson(req: http.IncomingMessage): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  return new Promise((resolve) => {
    const ct = String(req.headers['content-type'] ?? '');
    if (!/^application\/json\b/i.test(ct)) { req.resume(); return resolve({ ok: false, status: 415, error: 'unsupported_media_type' }); }
    const chunks: Buffer[] = [];
    let size = 0, over = false;
    req.on('data', (c: Buffer) => { size += c.length; if (size > MAX_JSON) over = true; else chunks.push(c); });
    req.on('error', () => resolve({ ok: false, status: 400, error: 'invalid_json' }));
    req.on('end', () => {
      if (over) return resolve({ ok: false, status: 413, error: 'body_too_large' });
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!v || typeof v !== 'object' || Array.isArray(v)) return resolve({ ok: false, status: 400, error: 'invalid_json' });
        resolve({ ok: true, body: v as Record<string, unknown> });
      } catch { resolve({ ok: false, status: 400, error: 'invalid_json' }); }
    });
  });
}

const str = (v: unknown, max = 500) => (typeof v === 'string' ? v.slice(0, max) : '');

export function createAuthRoutes(o: AuthRoutesOpts) {
  const { auth } = o;
  const limiter = o.limiter ?? new RateLimiter();

  const send = (res: http.ServerResponse, status: number, body: unknown, extra: Record<string, string | string[]> = {}) => {
    const s = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra });
    res.end(s);
  };

  const cookieHeader = (env: Env, value: string, maxAgeSec: number) => {
    const c = cookieSettings(env);
    return `${c.name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${c.secure ? '; Secure' : ''}`;
  };

  async function sessionFrom(req: http.IncomingMessage) {
    const env = o.env();
    const token = parseCookies(req.headers.cookie)[cookieSettings(env).name];
    const session = token ? await auth.authenticate(token) : null;
    return { token, session };
  }

  async function sessionPayload(s: AuthSession) {
    const workspaces = await auth.workspacesFor(s.user.id);
    return { user: s.user, workspaces, activeWorkspaceId: s.workspaceId ?? workspaces[0]?.id ?? null, csrfToken: s.csrfToken };
  }

  /** Returns true when the request was an auth route (and has been answered). */
  async function handle(req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
    if (path !== '/api/v1/auth' && !path.startsWith('/api/v1/auth/')) return false;
    const env = o.env();
    const method = req.method ?? 'GET';
    const action = path.slice('/api/v1/auth/'.length);
    const ip = clientIp(req, env);

    if (action === 'me') {
      if (method !== 'GET') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET' }), true;
      const { session } = await sessionFrom(req);
      if (!session) return send(res, 401, { error: 'unauthenticated' }), true;
      return send(res, 200, await sessionPayload(session)), true;
    }

    const known = ['signup', 'signin', 'signout', 'signout-all', 'forgot', 'reset', 'verify-email', 'accept-invite'];
    if (!known.includes(action)) return send(res, 404, { error: 'not_found' }), true;
    if (method !== 'POST') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' }), true;
    // Any browser-originated mutation must come from our own origin (cheap login-CSRF / cross-site form protection).
    if (MUTATING.has(method) && !originAllowed(req, env)) return send(res, 403, { error: 'bad_origin' }), true;

    const parsed = await readJson(req);
    if (!parsed.ok) return send(res, parsed.status, { error: parsed.error }), true;
    const b = parsed.body;

    const limited = (a: RateAction, email: string) => {
      const r = checkRate(limiter, a, ip, email);
      if (r.ok) return false;
      send(res, 429, { error: 'rate_limited', retryAfterSec: r.retryAfterSec }, { 'retry-after': String(r.retryAfterSec) });
      return true;
    };

    switch (action) {
      case 'signup': {
        const email = normEmail(str(b.email, 320));
        if (limited('signup', email)) return true;
        const r = await auth.signUp({ email: str(b.email, 320), password: str(b.password, 1000), name: str(b.name, 200), ip });
        if (!r.ok) return send(res, 400, { error: r.reason, message: r.message }), true;
        return send(res, 202, { ok: true }), true; // identical whether or not the email already has an account
      }
      case 'signin': {
        const email = normEmail(str(b.email, 320));
        if (limited('signin', email)) return true;
        const r = await auth.signIn({ email, password: str(b.password, 1000), ip, userAgent: String(req.headers['user-agent'] ?? '') });
        if (!r.ok) return send(res, r.reason === 'email_not_verified' ? 403 : 401, { error: r.reason }), true;
        const maxAge = Math.max(1, Math.floor((r.session.expiresAt.getTime() - Date.now()) / 1000));
        return send(res, 200, await sessionPayload(r.session), { 'set-cookie': cookieHeader(env, r.token, Math.min(maxAge, 30 * 86400)) }), true;
      }
      case 'signout':
      case 'signout-all': {
        const { token, session } = await sessionFrom(req);
        const clear = { 'set-cookie': cookieHeader(env, '', 0) };
        if (!token || !session) return send(res, 200, { ok: true }, clear), true; // nothing to revoke; idempotent
        if (!csrfOk(req, session, env)) return send(res, 403, { error: 'csrf' }), true;
        if (action === 'signout') await auth.signOut(token); else await auth.signOutAll(session.user.id);
        return send(res, 200, { ok: true }, clear), true;
      }
      case 'forgot': {
        const email = normEmail(str(b.email, 320));
        if (limited('forgot', email)) return true;
        await auth.requestPasswordReset(email, ip);
        return send(res, 202, { ok: true }), true; // always the same answer
      }
      case 'reset': {
        if (limited('reset', '')) return true;
        const r = await auth.resetPassword(str(b.token, 300), str(b.password, 1000), ip);
        if (!r.ok) return send(res, 400, { error: r.reason, ...(r.message ? { message: r.message } : {}) }), true;
        return send(res, 200, { ok: true }, { 'set-cookie': cookieHeader(env, '', 0) }), true;
      }
      case 'verify-email': {
        if (limited('reset', '')) return true;
        const r = await auth.verifyEmail(str(b.token, 300));
        return r.ok ? send(res, 200, { ok: true }) : send(res, 400, { error: r.reason }), true;
      }
      case 'accept-invite': {
        const { session } = await sessionFrom(req);
        if (!session) return send(res, 401, { error: 'unauthenticated' }), true;
        if (!csrfOk(req, session, env)) return send(res, 403, { error: 'csrf' }), true;
        const hook = o.invites?.();
        if (!hook) return send(res, 501, { error: 'not_implemented' }), true; // lands with unit 2.3
        const r = await hook.accept({ token: str(b.token, 300), user: session.user });
        return r.ok ? send(res, 200, { ok: true, workspaceId: r.workspaceId }) : send(res, 400, { error: r.reason }), true;
      }
    }
    return false;
  }

  return { handle, sessionFrom, limiter };
}
