// Zernio (https://docs.zernio.com): Instagram and other social platforms. Calls to its API, sending a reply, and reading its webhooks.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { isSocial, type ChannelAdapter, type Lead, type SendResult, type SocialChannel } from '../types.js';

export const ZERNIO_BASE_URL = 'https://zernio.com/api/v1';
export const ZERNIO_EVENTS = ['message.received', 'comment.received', 'message.sent'] as const;
const TIMEOUT_MS = 20_000;

/** One social conversation point: who, on which of our accounts, and whether it was a direct message or a public comment. */
export interface SocialInfo {
  platform: SocialChannel;
  kind: 'dm' | 'comment';
  userId: string;
  username?: string;
  accountId: string;
  conversationId?: string;
  postId?: string;
  platformPostId?: string;
  commentId?: string;
}

export type ZernioAnswer = { status: number; data: any } | { netError: string };
export interface ZernioOpts { fetch?: typeof fetch; retryDelayMs?: number }

export function zernioClient(apiKey: string, o: ZernioOpts = {}) {
  const doFetch = o.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const redact = (s: string) => (apiKey ? s.split(apiKey).join('[redacted]') : s);
  /** One retry on network errors and 5xx, only where repeating cannot do anything twice (a read, or a request with a repeat key). */
  async function request(method: string, path: string, body?: unknown, repeatKey?: string): Promise<ZernioAnswer> {
    const attempts = method === 'GET' || repeatKey ? 2 : 1;
    let lastErr = 'request failed';
    for (let i = 0; i < attempts; i++) {
      if (i) await new Promise((r) => setTimeout(r, o.retryDelayMs ?? 750));
      try {
        const res = await doFetch(`${ZERNIO_BASE_URL}${path}`, {
          method,
          headers: { Authorization: `Bearer ${apiKey}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(repeatKey ? { 'Idempotency-Key': repeatKey } : {}) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        let data: any = {};
        try { data = JSON.parse(await res.text()); } catch { /* non-JSON body */ }
        if (res.status >= 500 && i + 1 < attempts) { lastErr = `Social service ${res.status}`; continue; }
        return { status: res.status, data: data ?? {} };
      } catch (e) {
        lastErr = redact(`Social request failed: ${(e as Error).name === 'TimeoutError' ? 'timed out' : (e as Error).message}`);
      }
    }
    return { netError: lastErr };
  }
  return { request, redact };
}

/** What went wrong, safe to show a business: they connect Instagram and never need to know the service in between. */
export function describeZernio(status: number, data: any): string {
  const said = (typeof data?.error === 'string' ? data.error : typeof data?.message === 'string' ? data.message : '').replace(/zernio/gi, 'the social service');
  return `Social service ${status}${typeof data?.code === 'string' ? ` ${data.code}` : ''}${said ? `: ${said.slice(0, 200)}` : ''}`;
}

/** Replies only: a direct message goes back into its conversation, a comment is answered publicly under it. */
export function createZernioAdapter(env: Record<string, string | undefined>, o: ZernioOpts & { channel: SocialChannel; target: (lead: Lead) => Promise<SocialInfo | null> }): ChannelAdapter | null {
  const apiKey = env.ZERNIO_API_KEY?.trim();
  if (!apiKey) return null;
  const client = zernioClient(apiKey, o);
  return {
    channel: o.channel,
    async send(lead: Lead, msg: { body: string; pills?: string[] }): Promise<SendResult> {
      const to = await o.target(lead);
      if (!to) return { ok: false, error: 'this person has not written or commented, so there is nothing to answer' };
      let path: string; let body: Record<string, unknown>;
      if (to.kind === 'dm' && to.conversationId) {
        path = `/inbox/conversations/${encodeURIComponent(to.conversationId)}/messages`;
        body = { accountId: to.accountId, message: msg.body };
      } else if (to.kind === 'comment' && to.postId) {
        path = `/inbox/comments/${encodeURIComponent(to.postId)}`;
        body = { accountId: to.accountId, message: msg.body, ...(to.commentId ? { commentId: to.commentId } : {}) };
      } else return { ok: false, error: 'the message to answer cannot be identified' };
      // tappable buttons belong to direct messages only; a tap comes back as an ordinary message saying the button's words
      const pills = to.kind === 'dm' ? msg.pills ?? [] : [];
      const post = (b: Record<string, unknown>, withPills: boolean) => client.request('POST', path, b,
        createHash('sha256').update([lead.id, path, to.commentId ?? '', msg.body, ...(withPills ? pills : [])].join('\0')).digest('hex'));
      let r = await post(pills.length ? { ...body, quickReplies: pills.map((title, i) => ({ title, payload: `nimbus:${i + 1}` })) } : body, pills.length > 0);
      // refused as written, so nothing went out: the words matter more than the buttons
      const dropped = pills.length > 0 && !('netError' in r) && (r.status === 400 || r.status === 422);
      if (dropped) r = await post(body, false);
      if ('netError' in r) return { ok: false, error: r.netError, uncertain: true };
      if (r.status >= 200 && r.status < 300) {
        const id = r.data?.data?.messageId ?? r.data?.data?.commentId;
        return { ok: true, ...(typeof id === 'string' ? { externalId: id } : {}), ...(dropped ? { pillsDropped: true } : {}) };
      }
      const refused = r.status >= 400 && r.status < 500 && r.status !== 429 && r.status !== 409;
      return { ok: false, error: client.redact(describeZernio(r.status, r.data)), ...(refused ? { recipientRefused: true } : {}), ...(r.status >= 500 ? { uncertain: true } : {}) };
    },
  };
}

// ---------- inbound webhooks ----------
/** The secret that signs deliveries to this platform, derived from the key so there is nothing else to configure or store. */
export const zernioWebhookSecret = (apiKey: string) => createHmac('sha256', apiKey).update('nimbus-zernio-webhook').digest('hex');

export function verifyZernioSignature(raw: string, headers: Record<string, string | undefined>, secret: string): boolean {
  const got = headers['x-zernio-signature']?.trim().toLowerCase() ?? '';
  if (!secret || !/^[0-9a-f]{64}$/.test(got)) return false;
  return timingSafeEqual(Buffer.from(got, 'hex'), createHmac('sha256', secret).update(raw).digest());
}

export type ZernioEvent =
  | { kind: 'received'; social: SocialInfo; text: string; messageId: string; name?: string }
  /** Something sent from our account: our own echo, an automation, or the owner typing. */
  | { kind: 'sent'; social: SocialInfo; text: string; ids: string[]; via: string | null; automationId: string | null }
  /** A reply from our own account under someone's comment. */
  | { kind: 'own_comment'; parentCommentId: string; text: string; ids: string[] };

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

/** Reads one delivery. Anything not meant for this profile, or not understood, gives no events. */
export function parseZernioWebhook(raw: string, profileId: string | undefined): ZernioEvent[] {
  let b: any;
  try { b = JSON.parse(raw); } catch { return []; }
  if (!b || typeof b !== 'object' || b.metadata?.standby === true) return [];
  if (profileId && Array.isArray(b.profiles) && b.profiles.length && !b.profiles.some((p: any) => p?.id === profileId)) return [];
  const accountId = str(b.account?.accountId) ?? str(b.account?.id);
  if (!accountId) return [];

  if (b.event === 'message.received' || b.event === 'message.sent') {
    const m = b.message ?? {};
    const sent = b.event === 'message.sent';
    const platform = str(m.platform) ?? str(b.account?.platform);
    const conversationId = str(m.conversationId);
    const userId = sent ? str(b.conversation?.participantId) : str(m.sender?.id);
    const username = sent ? str(b.conversation?.participantUsername) : str(m.sender?.username);
    const messageId = str(m.platformMessageId) ?? str(m.id);
    if (!isSocial(platform) || !conversationId || !userId || !messageId) return [];
    if (!sent && m.direction === 'outgoing') return [];
    const text = str(m.text) ?? (Array.isArray(m.attachments) && m.attachments.length ? '[sent an attachment]' : undefined);
    if (!text) return [];
    const social: SocialInfo = { platform, kind: 'dm', userId, ...(username ? { username } : {}), accountId, conversationId };
    if (sent) return [{ kind: 'sent', social, text, ids: [str(m.id), str(m.platformMessageId)].filter((x): x is string => !!x), via: str(m.sentVia) ?? null, automationId: str(m.automationId) ?? null }];
    const name = str(m.sender?.name) ?? username;
    return [{ kind: 'received', social, text, messageId, ...(name ? { name } : {}) }];
  }

  if (b.event === 'comment.received') {
    const c = b.comment ?? {};
    const platform = str(c.platform) ?? str(b.account?.platform);
    const commentId = str(c.id), text = str(c.text);
    if (!isSocial(platform) || !commentId || !text) return [];
    if (c.author?.isOwnAccount) {
      const parent = str(c.parentCommentId);
      return parent ? [{ kind: 'own_comment', parentCommentId: parent, text, ids: [commentId] }] : [];
    }
    const userId = str(c.author?.id) ?? str(c.author?.username);
    const postId = str(c.postId) ?? str(b.post?.id) ?? str(c.platformPostId);
    if (!userId || !postId) return [];
    const username = str(c.author?.username);
    const platformPostId = str(c.platformPostId) ?? str(b.post?.platformPostId);
    const social: SocialInfo = { platform, kind: 'comment', userId, ...(username ? { username } : {}), accountId, postId, ...(platformPostId ? { platformPostId } : {}), commentId };
    const name = str(c.author?.name) ?? username;
    return [{ kind: 'received', social, text, messageId: commentId, ...(name ? { name } : {}) }];
  }
  return [];
}
