// Connecting a business's Instagram or Facebook (unit 18): /api/v1/workspaces/:id/channels/{instagram,facebook}[/connect]. The platform holds the one service key;
// a business only signs in to its own account and never sees a key. Mounted by workspaces/channels.ts.
import type { Db } from '../db.js';
import type { SocialChannel } from '../types.js';
import { scoped } from '../tenancy/scope.js';
import type { DataRequest, DataResult } from '../workspaces/data.js';
import type { Actor } from '../workspaces/service.js';
import { createSocialService, NOT_AVAILABLE, SocialError } from './service.js';
import { removeConnection, saveConnection } from './store.js';

type Env = Record<string, string | undefined>;
const LIMIT = { max: 20, windowMs: 60 * 60_000 };
const ok = (body: unknown, status = 200): DataResult => ({ status, body });
const fail = (status: number, error: string, message: string): DataResult => ({ status, body: { error, message } });

export function createSocialConnect(d: {
  db: Db; env: () => Env; fetch?: typeof fetch; now: () => number;
  /** Rebuild this business's channels after it connects or disconnects. */
  changed: (workspaceId: string) => void;
  audit: (workspaceId: string | null, actor: Actor, action: string, target?: { type: string; id: string }, meta?: Record<string, unknown>) => Promise<void>;
}) {
  const service = createSocialService({ db: d.db, env: d.env, ...(d.fetch ? { fetch: d.fetch } : {}) });
  const tries = new Map<string, number[]>();

  async function show(ws: string, platform: SocialChannel): Promise<DataResult> {
    const available = service.available();
    if (!(await service.saved(ws))) return ok({ available, connected: false, accounts: [] });
    try {
      const accounts = (await service.accounts(ws)).filter((a) => a.platform === platform);
      return ok({ available, connected: accounts.length > 0, accounts });
    } catch (e) {
      if (!(e instanceof SocialError)) throw e;
      return ok({ available, connected: false, accounts: [], problem: e.message });
    }
  }

  /** One click: this business's profile, the platform's webhook, then the platform's sign-in page. */
  async function signIn(req: DataRequest, platform: SocialChannel): Promise<DataResult> {
    if (!service.available()) return fail(503, 'not_available', NOT_AVAILABLE);
    const t = d.now();
    const recent = (tries.get(req.wid) ?? []).filter((x) => t - x < LIMIT.windowMs);
    if (recent.length >= LIMIT.max) return fail(429, 'rate_limited', 'Too many connection attempts. Try again in a little while.');
    tries.set(req.wid, [...recent, t]);
    await service.ensureWebhook();
    const profileId = await service.profileFor(req.wid);
    await saveConnection(scoped(d.db, req.wid), profileId, new Date(t));
    d.changed(req.wid);
    const url = await service.signInUrl(profileId, platform);
    await d.audit(req.wid, req.actor, 'channel.social.signin', { type: 'workspace', id: req.wid }, { platform });
    return ok({ url });
  }

  async function disconnect(req: DataRequest, platform: SocialChannel): Promise<DataResult> {
    let others = 0;
    if (await service.saved(req.wid)) {
      const all = await service.accounts(req.wid);
      const mine = all.filter((a) => a.platform === platform);
      const kept = new Set(all.filter((a) => a.platform !== platform).map((a) => a.id));
      others = kept.size;
      const left: string[] = [];
      // Automations send by themselves and connected accounts are billed to the platform: both must really be gone before we say so.
      for (const a of (await service.automations(req.wid)).filter((x) => x.active && !kept.has(x.accountId))) {
        try { await service.stopAutomation(req.wid, a.id); } catch { left.push(`the automation "${a.name}"`); }
      }
      for (const a of mine) {
        try { await service.removeAccount(req.wid, a.id); } catch { left.push(`@${a.username}`); }
      }
      if (left.length) return fail(502, 'not_disconnected', `Could not disconnect ${left.join(' and ')}. Nothing was lost. Try again in a minute.`);
    }
    if (!others) await removeConnection(scoped(d.db, req.wid));
    d.changed(req.wid);
    await d.audit(req.wid, req.actor, 'channel.social.disconnect', { type: 'workspace', id: req.wid }, { platform });
    return await show(req.wid, platform);
  }

  async function handle(req: DataRequest, platform: SocialChannel, sub: string | undefined): Promise<DataResult> {
    try {
      if (!sub) {
        if (req.method === 'GET') return await show(req.wid, platform);
        if (req.method === 'DELETE') return await disconnect(req, platform);
        return fail(405, 'method_not_allowed', 'Not allowed.');
      }
      if (sub !== 'connect') return fail(404, 'not_found', 'Not found.');
      if (req.method !== 'POST') return fail(405, 'method_not_allowed', 'Not allowed.');
      return await signIn(req, platform);
    } catch (e) {
      if (e instanceof SocialError) return fail(e.status, 'social_error', e.message);
      throw e;
    }
  }
  return { handle };
}
