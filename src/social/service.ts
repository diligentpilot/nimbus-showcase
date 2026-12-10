// Instagram and other social accounts (unit 18). The platform holds one Zernio key; each business has its own profile under it and only ever
// signs in to its own accounts. Also its comment-to-DM automations, and the platform's one webhook.
import { createHash } from 'node:crypto';
import { describeZernio, zernioClient, zernioWebhookSecret, ZERNIO_EVENTS, type ZernioAnswer } from '../channels/zernio.js';
import type { Db } from '../db.js';
import { publicUrlProblem } from '../settings/ea-connect.js';
import { DEFAULT_WORKSPACE, scoped } from '../tenancy/scope.js';
import { addAutomation, getConnection, listAutomations, setAutomationActive, type Automation } from './store.js';

type Env = Record<string, string | undefined>;
export interface SocialAccount { id: string; platform: string; username: string; active: boolean }
/** A failure in words the owner can read. Never carries the key, never names the service in between. */
export class SocialError extends Error {
  constructor(message: string, readonly status = 502) { super(message); this.name = 'SocialError'; }
}
export const NOT_CONNECTED = 'Instagram or Facebook is not connected yet. Connect it on the Integrations page.';
export const NOT_AVAILABLE = 'Instagram and Facebook connections are not switched on yet.';

export function createSocialService(o: { db: Db; env: () => Env; fetch?: typeof fetch }) {
  const opts = o.fetch ? { fetch: o.fetch } : {};
  const key = () => o.env().ZERNIO_API_KEY?.trim() ?? '';
  const available = () => !!key();
  function platform() {
    if (!key()) throw new SocialError(NOT_AVAILABLE, 503);
    return zernioClient(key(), opts);
  }

  async function saved(ws: string): Promise<{ profileId: string } | null> {
    if (ws === DEFAULT_WORKSPACE || !key()) return null;
    const profileId = await getConnection(scoped(o.db, ws));
    return profileId ? { profileId } : null;
  }
  async function need(ws: string) {
    const c = await saved(ws);
    if (!c) throw new SocialError(NOT_CONNECTED, 409);
    return { ...c, client: platform() };
  }
  /** The 2xx answer's data, or a SocialError saying what happened. */
  function good(r: ZernioAnswer, redact: (s: string) => string, doing: string): any {
    if ('netError' in r) throw new SocialError(`We could not reach Instagram while ${doing}. Try again in a minute.`);
    if (r.status >= 200 && r.status < 300) return r.data;
    if (r.status === 401) { console.error('[social] the platform key was not accepted'); throw new SocialError('Instagram connections are not working right now. Please contact support.', 503); }
    throw new SocialError(`That was refused while ${doing} (${redact(describeZernio(r.status, r.data))}).`, r.status === 409 ? 409 : 502);
  }

  /**
   * One webhook for the whole platform (Zernio allows few per account, so not one per business). Made if missing; put right if it was
   * switched off or was signed with an earlier key.
   */
  async function ensureWebhook(): Promise<void> {
    const client = platform();
    const base = o.env().PUBLIC_URL?.trim().replace(/\/+$/, '') ?? '';
    if (publicUrlProblem(base || undefined)) throw new SocialError('Instagram cannot be connected yet: this server has no public web address.', 503);
    const url = `${base}/webhooks/zernio`;
    const secret = zernioWebhookSecret(key());
    const want = { name: `Nimbus ${createHash('sha256').update(secret).digest('hex').slice(0, 8)}`, url, secret, events: [...ZERNIO_EVENTS], isActive: true };
    const list = good(await client.request('GET', '/webhooks/settings'), client.redact, 'setting up message delivery');
    const [first, ...extra] = (Array.isArray(list?.webhooks) ? list.webhooks : []).filter((h: any) => h?.url === url && typeof h?._id === 'string');
    for (const h of extra) good(await client.request('DELETE', `/webhooks/settings?webhookId=${encodeURIComponent(h._id)}`), client.redact, 'setting up message delivery');
    if (!first) good(await client.request('POST', '/webhooks/settings', want), client.redact, 'setting up message delivery');
    else if (first.name !== want.name || first.isActive === false) good(await client.request('PUT', '/webhooks/settings', { webhookId: first._id, ...want }), client.redact, 'setting up message delivery');
  }

  /** This business's own profile, found by its id so one business never sees another's accounts or messages. */
  async function profileFor(ws: string): Promise<string> {
    const client = platform();
    const found = good(await client.request('GET', `/profiles?externalId=${encodeURIComponent(ws)}`), client.redact, 'preparing your connection');
    const old = (Array.isArray(found?.profiles) ? found.profiles : []).find((p: any) => p?.externalId === ws)?._id;
    if (typeof old === 'string') return old;
    const name = (await o.db.query<{ name: string }>(`SELECT name FROM workspaces WHERE id=$1`, [ws]))[0]?.name ?? 'Business';
    const made = await client.request('POST', '/profiles', { name: `${name.slice(0, 30)} ${ws.slice(-8)}`, externalId: ws });
    const id = !('netError' in made) && made.status === 409 && made.data?.code === 'profile_external_id_conflict'
      ? made.data?.details?.existingProfileId
      : ((d: any) => d?.profile?._id ?? d?._id)(good(made, client.redact, 'preparing your connection'));
    if (typeof id !== 'string') throw new SocialError('Your connection could not be prepared. Try again.');
    return id;
  }

  async function signInUrl(profileId: string, name: string): Promise<string> {
    const client = platform();
    const back = o.env().PUBLIC_URL?.trim().replace(/\/+$/, '') ?? '';
    const data = good(await client.request('GET', `/connect/${name}?profileId=${encodeURIComponent(profileId)}${back ? `&redirect_url=${encodeURIComponent(`${back}/app/integrations`)}` : ''}`), client.redact, 'getting the sign-in page');
    const url = data?.authUrl;
    if (typeof url !== 'string' || !url.startsWith('https://')) throw new SocialError('The sign-in page could not be opened. Try again.');
    return url;
  }

  async function accounts(ws: string): Promise<SocialAccount[]> {
    const c = await need(ws);
    const data = good(await c.client.request('GET', `/accounts?profileId=${encodeURIComponent(c.profileId)}`), c.client.redact, 'listing your accounts');
    const list: any[] = Array.isArray(data?.accounts) ? data.accounts : [];
    return list.filter((a) => typeof a?._id === 'string' && (!a.profileId || (a.profileId?._id ?? a.profileId) === c.profileId))
      .map((a) => ({ id: a._id, platform: String(a.platform ?? ''), username: String(a.username ?? a.displayName ?? ''), active: a.isActive !== false }));
  }

  /** Removes one of this business's accounts: the platform stops being billed for it. Only ids from `accounts(ws)`. */
  async function removeAccount(ws: string, accountId: string): Promise<void> {
    const c = await need(ws);
    const r = await c.client.request('DELETE', `/accounts/${encodeURIComponent(accountId)}`);
    if ('netError' in r || r.status !== 404) good(r, c.client.redact, 'disconnecting the account'); // 404: already gone
  }

  /** The account a comment-to-DM automation would run on. Direct messages from comments work on Instagram and Facebook only. */
  async function dmAccount(ws: string, accountId?: string): Promise<SocialAccount> {
    const all = await accounts(ws);
    const able = all.filter((a) => a.platform === 'instagram' || a.platform === 'facebook');
    const hit = accountId ? able.find((a) => a.id === accountId) : able.length === 1 ? able[0] : undefined;
    if (hit) return hit;
    if (!able.length) throw new SocialError('No Instagram or Facebook account is connected. Connect one on the Integrations page.', 409);
    throw new SocialError(`Say which account: ${able.map((a) => `${a.platform} @${a.username} (${a.id})`).join(', ')}.`, 400);
  }

  async function createAutomation(ws: string, a: Omit<Automation, 'id' | 'active' | 'zernioId'>, now: Date): Promise<string> {
    const c = await need(ws);
    const account = await dmAccount(ws, a.accountId);
    const r = await c.client.request('POST', '/comment-automations', {
      profileId: c.profileId, accountId: account.id, name: a.name, keywords: a.keywords, matchMode: a.matchMode, dmMessage: a.message, isActive: true,
      ...(a.publicReply ? { commentReply: a.publicReply } : {}), ...(a.platformPostId ? { platformPostId: a.platformPostId } : {}),
    });
    if (!('netError' in r) && r.status === 409) throw new SocialError('An automation is already running for that post. Stop it first.', 409);
    const data = good(r, c.client.redact, 'setting up the automation');
    const zernioId = data?.automation?.id ?? data?.automation?._id;
    if (typeof zernioId !== 'string') throw new SocialError('Zernio did not say which automation it made. Please contact support before trying again.');
    return addAutomation(scoped(o.db, ws), { ...a, accountId: account.id, zernioId }, now);
  }

  async function stopAutomation(ws: string, id: string): Promise<Automation> {
    const db = scoped(o.db, ws);
    const a = (await listAutomations(db)).find((x) => x.id === id);
    if (!a) throw new SocialError('That automation was not found.', 404);
    const c = await need(ws);
    const r = await c.client.request('PATCH', `/comment-automations/${encodeURIComponent(a.zernioId)}`, { isActive: false });
    if ('netError' in r || r.status !== 404) good(r, c.client.redact, 'stopping the automation'); // 404: already gone there
    await setAutomationActive(db, id, false);
    return a;
  }

  return { available, saved, ensureWebhook, profileFor, signInUrl, accounts, removeAccount, dmAccount, createAutomation, stopAutomation, automations: (ws: string) => listAutomations(scoped(o.db, ws)) };
}
export type SocialService = ReturnType<typeof createSocialService>;
