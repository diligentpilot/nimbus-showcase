// A stateful in-memory stand-in for the Zernio API (shapes from https://docs.zernio.com, read 2026-12-05). No network.
import { createHmac } from 'node:crypto';

export interface ZCall { method: string; path: string; body: any; key: string; idempotency: string | null }

export class FakeZernio {
  keys = new Set<string>(['sk_test_platform']);
  profiles: { _id: string; name: string; externalId: string }[] = [];
  accounts: { _id: string; profileId: string; platform: string; username: string; isActive: boolean }[] = [];
  hooks: any[] = [];
  automations: any[] = [];
  /** Direct messages and comment replies accepted. */
  sent: { kind: 'dm' | 'comment'; path: string; body: any; key: string; id: string }[] = [];
  calls: ZCall[] = [];
  /** When set, the next account removal answers this. */
  removeError: { status: number; body: any } | null = null;
  /** When set, the next send answers this. */
  sendError: { status: number; body: any } | null = null;
  n = 0;
  id = (p: string) => `${p}_${++this.n}`;

  addAccount(externalId: string, platform = 'instagram', username = 'acme') {
    const p = this.profiles.find((x) => x.externalId === externalId)!;
    const a = { _id: this.id('acc'), profileId: p._id, platform, username, isActive: true };
    this.accounts.push(a);
    return a;
  }

  fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    if (u.hostname !== 'zernio.com') throw new Error(`no network in tests: ${u.hostname}`);
    const method = init?.method ?? 'GET';
    const h = (init?.headers ?? {}) as Record<string, string>;
    const key = String(h.Authorization ?? '').replace('Bearer ', '');
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = u.pathname.replace(/^\/api\/v1/, '');
    this.calls.push({ method, path: path + u.search, body, key, idempotency: h['Idempotency-Key'] ?? null });
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
    if (!this.keys.has(key)) return json(401, { error: 'Unauthorized' });
    let m: RegExpMatchArray | null;

    if (path === '/profiles' && method === 'GET') return json(200, { profiles: this.profiles.filter((p) => p.externalId === u.searchParams.get('externalId')) });
    if (path === '/profiles' && method === 'POST') {
      const old = this.profiles.find((p) => p.externalId === body.externalId);
      if (old) return json(409, { code: 'profile_external_id_conflict', error: 'exists', details: { existingProfileId: old._id } });
      const p = { _id: this.id('prof'), name: body.name, externalId: body.externalId };
      this.profiles.push(p);
      return json(201, { profile: p });
    }
    if (path === '/accounts') return json(200, { accounts: this.accounts.filter((a) => a.profileId === u.searchParams.get('profileId')) });
    if ((m = path.match(/^\/connect\/([a-z]+)$/))) return json(200, { authUrl: `https://zernio.com/oauth/${m[1]}?p=${u.searchParams.get('profileId')}`, state: 's' });
    if (path === '/webhooks/settings' && method === 'GET') return json(200, { webhooks: this.hooks });
    if (path === '/webhooks/settings' && method === 'PUT') { const w = this.hooks.find((x) => x._id === body.webhookId); if (!w) return json(404, { error: 'not found' }); const { webhookId: _i, ...rest } = body; Object.assign(w, rest); return json(200, { success: true, webhook: w }); }
    if ((m = path.match(/^\/accounts\/([^/]+)$/)) && method === 'DELETE') {
      if (this.removeError) { const e = this.removeError; this.removeError = null; return json(e.status, e.body); }
      const before = this.accounts.length; this.accounts = this.accounts.filter((a) => a._id !== m![1]);
      return before === this.accounts.length ? json(404, { error: 'not found' }) : json(200, { message: 'disconnected' });
    }
    if (path === '/webhooks/settings' && method === 'POST') { const w = { _id: this.id('hook'), ...body }; this.hooks.push(w); return json(200, { success: true, webhook: w }); }
    if (path === '/webhooks/settings' && method === 'DELETE') { const id = u.searchParams.get('webhookId'); if (!id) return json(400, { error: 'webhookId is required' }); this.hooks = this.hooks.filter((w) => w._id !== id); return json(200, { success: true }); }
    if ((m = path.match(/^\/inbox\/conversations\/([^/]+)\/messages$/)) || (m = path.match(/^\/inbox\/comments\/([^/]+)$/))) {
      if (this.sendError) { const e = this.sendError; this.sendError = null; return json(e.status, e.body); }
      const kind = path.includes('/comments/') ? 'comment' as const : 'dm' as const;
      const id = this.id(kind === 'dm' ? 'msg' : 'cmt');
      this.sent.push({ kind, path, body, key, id });
      return json(200, { success: true, data: kind === 'dm' ? { messageId: id, conversationId: m[1] } : { commentId: id, isReply: true } });
    }
    if (path === '/comment-automations' && method === 'POST') {
      const a = { id: this.id('auto'), ...body, isActive: true };
      this.automations.push(a);
      return json(200, { success: true, automation: a });
    }
    if ((m = path.match(/^\/comment-automations\/([^/]+)$/)) && method === 'PATCH') {
      const a = this.automations.find((x) => x.id === m![1]);
      if (!a) return json(404, { error: 'not found' });
      Object.assign(a, body);
      return json(200, { success: true, automation: a });
    }
    return json(404, { error: `unknown ${method} ${path}` });
  };
}

export const signZernio = (secret: string, raw: string) => ({ 'x-zernio-signature': createHmac('sha256', secret).update(raw).digest('hex') });

let seq = 0;
export function dm(o: { profile: { id: string; externalId: string }; accountId: string; from?: { id: string; username: string; name?: string }; text: string; conversationId?: string; messageId?: string }) {
  const n = ++seq;
  const from = o.from ?? { id: 'ig_meera', username: 'meera.k', name: 'Meera' };
  return {
    id: `evt_${n}`, event: 'message.received', timestamp: '2026-11-02T05:00:00Z', profiles: [o.profile],
    message: { id: o.messageId ?? `m_${n}`, conversationId: o.conversationId ?? 'conv_meera', platform: 'instagram', platformMessageId: o.messageId ?? `pm_${n}`, direction: 'incoming', text: o.text, attachments: [], sender: from, sentAt: '2026-11-02T05:00:00Z' },
    account: { accountId: o.accountId, platform: 'instagram', username: 'acme' },
  };
}
export function comment(o: { profile: { id: string; externalId: string }; accountId: string; author?: { id: string; username: string; name?: string; isOwnAccount?: boolean }; text: string; postId?: string; commentId?: string; parentCommentId?: string }) {
  const n = ++seq;
  const postId = o.postId ?? 'post_1';
  return {
    id: `evt_${n}`, event: 'comment.received', timestamp: '2026-11-02T05:00:00Z', profiles: [o.profile],
    comment: { id: o.commentId ?? `c_${n}`, postId, platformPostId: `ig_${postId}`, platform: 'instagram', text: o.text, author: o.author ?? { id: 'ig_ravi', username: 'ravi.s', name: 'Ravi', isOwnAccount: false }, createdAt: '2026-11-02T05:00:00Z', isReply: !!o.parentCommentId, parentCommentId: o.parentCommentId ?? null },
    post: { id: postId, platformPostId: `ig_${postId}`, permalink: 'https://instagram.example.test/p/1' },
    account: { id: o.accountId, accountId: o.accountId, platform: 'instagram', username: 'acme' },
  };
}
export function messageSent(o: { profile: { id: string; externalId: string }; accountId: string; conversationId?: string; messageId: string; text: string; automationId?: string; sentVia?: string | null; to?: { id: string; username: string } }) {
  const n = ++seq;
  return {
    id: `evt_${n}`, event: 'message.sent', timestamp: '2026-11-02T05:00:00Z', profiles: [o.profile],
    message: { id: o.messageId, conversationId: o.conversationId ?? 'conv_meera', platform: 'instagram', platformMessageId: o.messageId, direction: 'outgoing', text: o.text, attachments: [], sender: { id: o.accountId, username: 'acme' }, sentVia: o.sentVia === undefined ? (o.automationId ? 'comment_automation' : null) : o.sentVia, automationId: o.automationId ?? null },
    conversation: { id: o.conversationId ?? 'conv_meera', participantId: o.to?.id ?? 'ig_meera', participantUsername: o.to?.username ?? 'meera.k' },
    account: { accountId: o.accountId, platform: 'instagram', username: 'acme' },
  };
}
