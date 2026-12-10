export const ADMIN = 'am_adminSECRET0123456789abcdef';
export interface Call { method: string; path: string; body: any; key: string }

// A stateful in-memory stand-in for the emailingagents API (shapes copied from https://mail.yble.in/docs/api-reference).
export class FakeEA {
  pods: any[] = [];
  inboxes: any[] = [];
  keys: any[] = []; // { meta, secret }
  hooks: any[] = [];
  calls: Call[] = [];
  n = 0;
  billing: any = { plan: 'free', limits: { inboxes: 3, sends_per_month: 300, sends_per_day: 100, domains: 0, webhooks: 1 }, usage: { inboxes: 0, sends_this_month: 0, sends_today: 0, domains: 0, webhooks: 0 } };
  billingStatus = 200;
  unverified = false;
  inboxError: { status: number; body: any } | null = null;
  webhookError: { status: number; body: any } | null = null;
  adminValid = true;
  /** Messages accepted by POST /v0/inboxes/:id/messages/send (the key that sent them is kept). */
  sent: { inbox: string; key: string; body: any }[] = [];
  webhookNoSecret = false;
  id = (p: string) => `${p}_${String(++this.n).padStart(4, '0')}${'a'.repeat(16)}`;

  fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    const method = init?.method ?? 'GET';
    const key = String((init?.headers as Record<string, string>)?.Authorization ?? '').replace('Bearer ', '');
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.calls.push({ method, path: u.pathname + u.search, body, key });
    const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
      new Response(status === 204 ? null : JSON.stringify(data), { status, headers });
    const err = (status: number, code: string, message: string, extra: object = {}) => json(status, { name: 'Err', code, message, ...extra });

    const scoped = this.keys.find((k) => k.secret === key);
    const isAdmin = key === ADMIN && this.adminValid;
    if (!isAdmin && !scoped) return err(401, 'unauthorized', 'Missing or invalid API key');
    const p = u.pathname;
    let m: RegExpMatchArray | null;

    if (p === '/v0/billing/usage') {
      if (!isAdmin || this.billingStatus !== 200) return err(403, 'missing_permission', 'billing_read cannot be granted to this key');
      return json(200, this.billing);
    }
    if (method === 'GET' && p === '/v0/pods') return json(200, { count: this.pods.length, limit: 100, pods: this.pods });
    if (method === 'POST' && p === '/v0/pods') {
      const pod = { pod_id: this.id('pod'), name: body.name, client_id: body.client_id, created_at: 'x', updated_at: 'x' };
      this.pods.push(pod);
      return json(200, pod);
    }
    if ((m = p.match(/^\/v0\/pods\/([^/]+)\/inboxes$/))) {
      if (method === 'GET') return json(200, { count: 1, limit: 100, inboxes: this.inboxes.filter((i) => i.pod_id === m![1]) });
      if (this.inboxError) return json(this.inboxError.status, this.inboxError.body);
      const inbox = { pod_id: m[1], inbox_id: this.id('inbox'), email: `${body.username}@agents.example.com`, display_name: body.display_name, client_id: body.client_id, status: 'active' };
      this.inboxes.push(inbox);
      return json(200, inbox);
    }
    if ((m = p.match(/^\/v0\/inboxes\/([^/]+)\/messages\/send$/)) && method === 'POST') {
      const i = this.inboxes.find((x) => x.inbox_id === m![1]);
      if (!i || (scoped && scoped.meta.pod_id !== i.pod_id)) return err(404, 'not_found', 'Inbox not found');
      this.sent.push({ inbox: i.inbox_id, key, body });
      return json(200, { message_id: this.id('msg'), thread_id: this.id('thr') });
    }
    if ((m = p.match(/^\/v0\/inboxes\/([^/]+)$/)) && method === 'GET') {
      const i = this.inboxes.find((x) => x.inbox_id === m![1] || x.email === m![1]);
      if (!i || (scoped && scoped.meta.pod_id !== i.pod_id)) return err(404, 'not_found', 'Inbox not found');
      return json(200, i);
    }
    if (p === '/v0/api-keys') {
      if (method === 'GET') return json(200, { count: this.keys.length, limit: 50, api_keys: this.keys.map((k) => k.meta) });
      if (this.unverified) return err(403, 'email_unverified', 'Verify your email address before sending mail or creating API keys', { fix: 'Click the link in the verification email' });
      const id = this.id('key');
      const secret = `am_${'k'.repeat(30)}${this.n}`;
      const meta = { api_key_id: id, prefix: secret.slice(0, 11), name: body.name, pod_id: body.pod_id, permissions: body.permissions, created_at: 'x' };
      this.keys.push({ meta, secret });
      return json(200, { ...meta, api_key: secret });
    }
    if (p === '/v0/webhooks' && method === 'GET') return json(200, { count: this.hooks.length, limit: 50, webhooks: this.hooks.map(({ secret: _s, ...h }) => h) });
    if ((m = p.match(/^\/v0\/pods\/([^/]+)\/webhooks$/)) && method === 'POST') {
      if (this.webhookError) return json(this.webhookError.status, this.webhookError.body);
      const h = { webhook_id: this.id('wh'), url: body.url, enabled: true, event_types: body.event_types, secret: `whsec_${'S'.repeat(32)}${this.n}` };
      this.hooks.push(h);
      const { secret, ...pub } = h;
      return json(200, this.webhookNoSecret ? pub : { ...pub, secret });
    }
    if ((m = p.match(/^\/v0\/webhooks\/([^/]+)$/)) && method === 'DELETE') {
      this.hooks = this.hooks.filter((h) => h.webhook_id !== m![1]);
      return json(204, null);
    }
    return err(404, 'not_found', 'unknown route');
  };
  mutations = () => this.calls.filter((c) => c.method !== 'GET');
}
