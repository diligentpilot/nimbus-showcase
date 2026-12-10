import type http from 'node:http';
import { clientIp, csrfOk, readJson } from '../auth/routes.js';
import type { AuthProvider, AuthSession } from '../auth/types.js';
import type { Role } from '../tenancy/scope.js';
import { can, type Action } from './permissions.js';
import type { Actor, WorkspaceService } from './service.js';
import type { WorkspaceSettings } from './settings.js';
import type { WorkspaceData } from './data.js';
import type { WorkspaceChannelsApi } from './channels.js';
import type { AssistantStreamApi } from '../assistant/wire/route.js';

type Env = Record<string, string | undefined>;
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** Raw UTF-8 text body (CSV import). Drains the request even when it is over the cap so the connection stays usable. */
function readRaw(req: http.IncomingMessage, max: number): Promise<{ ok: true; contentType: string; text: string } | { ok: false; status: number; error: string }> {
  return new Promise((resolve) => {
    const contentType = String(req.headers['content-type'] ?? '');
    const chunks: Buffer[] = [];
    let size = 0, over = false;
    req.on('data', (c: Buffer) => { size += c.length; if (size > max) over = true; else chunks.push(c); });
    req.on('error', () => resolve({ ok: false, status: 400, error: 'invalid_body' }));
    req.on('end', () => (over ? resolve({ ok: false, status: 413, error: 'body_too_large' }) : resolve({ ok: true, contentType, text: Buffer.concat(chunks).toString('utf8') })));
  });
}

const str = (v: unknown, max = 500) => (typeof v === 'string' ? v.slice(0, max) : '');

type Caller =
  | { kind: 'session'; session: AuthSession; actor: Actor }
  | { kind: 'api_key'; keyId: string; workspaceId: string; role: Role; actor: Actor };

export function createWorkspaceRoutes(o: {
  svc: WorkspaceService;
  auth: AuthProvider;
  sessionFrom: (req: http.IncomingMessage) => Promise<{ session: AuthSession | null }>;
  env: () => Env;
  settings?: WorkspaceSettings;
  /** Workspace data endpoints (people, threads, ...); attached after the runtime exists. */
  data?: () => WorkspaceData | undefined;
  /** Channel connection endpoints (unit 3.3); attached with the data routes. */
  channels?: () => WorkspaceChannelsApi | undefined;
  /** Nimbus streaming endpoint (unit 4.1); attached with the data routes. */
  assistant?: () => AssistantStreamApi | undefined;
}) {
  const { svc } = o;
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    const s = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(s);
    return true;
  };
  const err = (res: http.ServerResponse, status: number, error: string) => send(res, status, { error });

  /** Handles /api/v1/workspaces[/...]. Returns true when the request was answered. */
  async function handle(req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
    if (path !== '/api/v1/workspaces' && !path.startsWith('/api/v1/workspaces/')) return false;
    const env = o.env();
    const method = req.method ?? 'GET';
    const seg = path.slice('/api/v1/workspaces'.length).split('/').filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
    const ip = clientIp(req, env);

    // ---- authenticate: bearer API key first (no ambient credential, so no CSRF), else the session cookie ----
    let caller: Caller | null = null;
    const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1];
    if (bearer) {
      const k = await svc.authenticateApiKey(bearer.trim());
      if (!k) return err(res, 401, 'unauthenticated');
      caller = { kind: 'api_key', ...k, actor: { type: 'api_key', id: k.keyId, ip } };
    } else {
      const { session } = await o.sessionFrom(req);
      if (!session) return err(res, 401, 'unauthenticated');
      if (MUTATING.has(method) && !csrfOk(req, session, env)) return err(res, 403, 'csrf');
      caller = { kind: 'session', session, actor: { type: 'user', id: session.user.id, ip } };
    }
    const c = caller;
    const sessionOnly = () => c.kind === 'session' ? c : null;

    const needBody = async () => {
      const p = await readJson(req);
      if (!p.ok) { err(res, p.status, p.error); return null; }
      return p.body;
    };

    // ---- collection: POST/GET /workspaces ----
    if (seg.length === 0) {
      if (method === 'GET') {
        if (c.kind === 'api_key') {
          const w = await svc.get(c.workspaceId, false);
          return send(res, 200, { workspaces: w ? [{ ...w, role: c.role }] : [], activeWorkspaceId: c.workspaceId });
        }
        const list = await svc.listFor(c.session.user.id);
        return send(res, 200, { workspaces: list, activeWorkspaceId: c.session.workspaceId ?? list[0]?.id ?? null });
      }
      if (method === 'POST') {
        const s = sessionOnly();
        if (!s) return err(res, 403, 'session_required');
        const b = await needBody(); if (!b) return true;
        const r = await svc.create(s.session.user, { name: str(b.name, 200), ...(b.slug !== undefined ? { slug: str(b.slug, 80) } : {}) }, s.actor, s.session.id);
        return r.ok ? send(res, 201, { workspace: r.workspace }) : err(res, r.status, r.error);
      }
      return send(res, 405, { error: 'method_not_allowed' });
    }

    // ---- /workspaces/:id/... : membership is checked on every route; non-members get 404 (no existence leak) ----
    const wid = seg[0]!;
    let role: Role | null;
    if (c.kind === 'api_key') role = c.workspaceId === wid ? c.role : null;
    else role = await svc.membership(wid, c.session.user.id);
    if (!role) return err(res, 404, 'not_found');
    const allow = (action: Action) => can(role, action) || (err(res, 403, 'forbidden'), false);
    const actorUserId = c.kind === 'session' ? c.session.user.id : null;
    const sub = seg[1];
    const rest = seg.slice(2);

    if (!sub) {
      if (method === 'GET') {
        if (!allow('workspace.read')) return true;
        return send(res, 200, { workspace: { ...(await svc.get(wid, can(role, 'webhookkey.rotate'))), role } });
      }
      if (method === 'PATCH') {
        if (!allow('workspace.update')) return true;
        const b = await needBody(); if (!b) return true;
        const r = await svc.update(wid, { name: str(b.name, 200) }, c.actor);
        return r.ok ? send(res, 200, { workspace: await svc.get(wid, true) }) : err(res, r.status, r.error);
      }
      return send(res, 405, { error: 'method_not_allowed' });
    }

    if (sub === 'switch') {
      if (method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
      const s = sessionOnly();
      if (!s) return err(res, 403, 'session_required');
      const r = await svc.switchActive(s.session.id, s.session.user.id, wid, s.actor);
      return r.ok ? send(res, 200, { ok: true, activeWorkspaceId: wid, role }) : err(res, r.status, r.error);
    }

    if (sub === 'webhook-key' && rest[0] === 'rotate') {
      if (method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
      if (!allow('webhookkey.rotate')) return true;
      return send(res, 200, { webhookKey: await svc.rotateWebhookKey(wid, c.actor) });
    }

    if (sub === 'members') {
      if (rest.length === 0) {
        if (method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
        if (!allow('members.read')) return true;
        return send(res, 200, { members: await svc.members(wid) });
      }
      const target = rest[0]!;
      if (method === 'PATCH') {
        if (!allow('members.manage')) return true;
        const b = await needBody(); if (!b) return true;
        const r = await svc.changeRole(wid, role, target, str(b.role, 20), c.actor);
        return r.ok ? send(res, 200, { ok: true, role: r.role }) : err(res, r.status, r.error);
      }
      if (method === 'DELETE') {
        const self = actorUserId !== null && actorUserId === target;
        if (!self && !allow('members.manage')) return true; // anyone may leave; removing others needs admin
        const r = await svc.removeMember(wid, role, actorUserId, target, c.actor);
        return r.ok ? send(res, 200, { ok: true }) : err(res, r.status, r.error);
      }
      return send(res, 405, { error: 'method_not_allowed' });
    }

    if (sub === 'invitations') {
      if (!allow('invites.manage')) return true;
      if (rest.length === 0) {
        if (method === 'GET') return send(res, 200, { invitations: await svc.listInvites(wid) });
        if (method === 'POST') {
          const b = await needBody(); if (!b) return true;
          const r = await svc.createInvite(wid, role, actorUserId ?? `key:${(c as any).keyId}`, { email: str(b.email, 320), role: str(b.role, 20) }, c.actor);
          return r.ok ? send(res, 201, { invitation: r.invite }) : err(res, r.status, r.error);
        }
        return send(res, 405, { error: 'method_not_allowed' });
      }
      if (method === 'DELETE') {
        const r = await svc.revokeInvite(wid, role, rest[0]!, c.actor);
        return r.ok ? send(res, 200, { ok: true }) : err(res, r.status, r.error);
      }
      return send(res, 405, { error: 'method_not_allowed' });
    }

    if (sub === 'api-keys') {
      // Keys are managed from a signed-in session only: a leaked key can never mint or revoke keys.
      if (!allow('apikeys.manage')) return true;
      const s = sessionOnly();
      if (!s) return err(res, 403, 'session_required');
      if (rest.length === 0) {
        if (method === 'GET') return send(res, 200, { apiKeys: await svc.listApiKeys(wid) });
        if (method === 'POST') {
          const b = await needBody(); if (!b) return true;
          const days = b.expiresInDays === undefined || b.expiresInDays === null ? undefined : Number(b.expiresInDays);
          const r = await svc.createApiKey(wid, role, s.session.user.id,
            { name: str(b.name, 200), ...(b.role !== undefined ? { role: str(b.role, 20) } : {}), ...(days !== undefined ? { expiresInDays: days } : {}) }, s.actor);
          return r.ok ? send(res, 201, { apiKey: r.apiKey, key: r.key }) : err(res, r.status, r.error);
        }
        return send(res, 405, { error: 'method_not_allowed' });
      }
      if (method === 'DELETE') {
        const r = await svc.revokeApiKey(wid, rest[0]!, s.actor);
        return r.ok ? send(res, 200, { ok: true }) : err(res, r.status, r.error);
      }
      return send(res, 405, { error: 'method_not_allowed' });
    }

    if (sub === 'settings' && o.settings && rest.length === 0) {
      if (method === 'GET') {
        if (!allow('workspace.read')) return true;
        const r = await o.settings.view(wid, role);
        return send(res, r.status, r.body);
      }
      if (method === 'PUT' || method === 'PATCH') {
        if (!allow('settings.write')) return true;
        const b = await needBody(); if (!b) return true;
        const r = await o.settings.update(wid, c.actor, b);
        return send(res, r.status, r.body);
      }
      return send(res, 405, { error: 'method_not_allowed' });
    }

    if (sub === 'audit-log') {
      if (method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
      if (!allow('audit.read')) return true;
      const u = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const before = Number(u.get('before'));
      return send(res, 200, { entries: await svc.auditLog(wid, Number(u.get('limit')) || 100, Number.isFinite(before) && before > 0 ? before : undefined) });
    }

    // Workspace data (unit 3.1). Role gates, audit and shapes live in data.ts; each sub-resource is listed here so the isolation
    // suite's completeness check sees it.
    if (sub === 'channels') {
      const ch = o.channels?.();
      if (!ch) return err(res, 404, 'not_found');
      const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const r = await ch.handle({ wid, role, actor: c.actor, method, sub, rest, query, json: () => readJson(req) });
      return send(res, r.status, r.body);
    }
    // Nimbus (units 4.1, 4.3): POST assistant/stream (SSE), GET assistant/thread, GET assistant/approvals, POST assistant/approvals/:id/decision.
    // Member or above for all of them (viewers cannot use Nimbus or decide anything); CSRF for cookie sessions was already checked above.
    if (sub === 'assistant') {
      const a = o.assistant?.();
      const who = { req, res, wid, role, userId: c.kind === 'session' ? c.session.user.id : `key:${c.keyId}`, json: () => readJson(req), query: new URL(req.url ?? '/', 'http://localhost').searchParams };
      const [what, id, action] = rest;
      if (what === 'stream' && rest.length === 1) {
        if (method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
        if (!allow('data.write')) return true;
        if (!a) return err(res, 404, 'not_found');
        await a.stream(who);
        return true;
      }
      if (what === 'thread' && rest.length === 1) {
        if (method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
        if (!allow('data.write')) return true;
        if (!a) return err(res, 404, 'not_found');
        await a.thread(who);
        return true;
      }
      if (what === 'opening' && rest.length === 1) {
        if (method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
        if (!allow('data.write')) return true;
        if (!a) return err(res, 404, 'not_found');
        await a.opening(who);
        return true;
      }
      if (what === 'seen' && rest.length === 1) {
        if (method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
        if (!allow('data.write')) return true;
        if (!a) return err(res, 404, 'not_found');
        await a.seen(who);
        return true;
      }
      if (what === 'jobs' && rest.length === 1) {
        if (method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
        if (!allow('data.write')) return true;
        if (!a) return err(res, 404, 'not_found');
        await a.jobsList(who);
        return true;
      }
      // Incidents (unit 6.7): what went wrong in Nimbus turns. Owner and admin only; members and viewers get 403, other workspaces 404.
      if (what === 'incidents' && (rest.length === 1 || rest.length === 2)) {
        if (method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
        if (!allow('audit.read')) return true;
        if (!a) return err(res, 404, 'not_found');
        await a.incidentsList(who, id);
        return true;
      }
      if (what === 'approvals' && rest.length === 1) {
        if (method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
        if (!allow('data.write')) return true;
        if (!a) return err(res, 404, 'not_found');
        await a.listApprovals(who);
        return true;
      }
      if (what === 'approvals' && rest.length === 3 && action === 'decision') {
        if (method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
        if (!allow('data.write')) return true;
        if (!a) return err(res, 404, 'not_found');
        await a.decide(who, id!);
        return true;
      }
      if (what === 'plans' && rest.length === 3 && action === 'autonomy') {
        if (method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
        if (!allow('data.write')) return true;
        if (!a) return err(res, 404, 'not_found');
        await a.setPlanAutonomy(who, id!);
        return true;
      }
      return err(res, 404, 'not_found');
    }
    if (sub === 'people' || sub === 'threads' || sub === 'activity' || sub === 'memory' || sub === 'home' || sub === 'pause' || sub === 'sending' || sub === 'agents' || sub === 'agent-templates' || sub === 'enrichment' || sub === 'calls' || sub === 'credits' || sub === 'missions') {
      const data = o.data?.();
      if (!data) return err(res, 404, 'not_found');
      const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const r = await data.handle({ wid, role, actor: c.actor, method, sub, rest, query, json: () => readJson(req), raw: (max) => readRaw(req, max) });
      if (sub === 'calls' && rest[0] === 'export.csv' && r.status === 200 && typeof r.body === 'string') {
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="calls.csv"', 'cache-control': 'no-store' });
        res.end(r.body);
        return true;
      }
      return send(res, r.status, r.body);
    }

    return err(res, 404, 'not_found');
  }

  return { handle };
}
