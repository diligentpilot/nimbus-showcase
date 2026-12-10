import { eaConfig } from '../channels/emailingagents.js';

// Shared emailingagents provisioning: pod, inbox, a minimal pod-scoped key and a webhook, created or reused exactly like the
// CLI (src/cli/ea-provision.ts) always did. WHERE the resulting secrets go is the caller's business (the `persist` sink):
// an env file for the CLI, the encrypted settings store for the web API. The admin key lives only in memory.

export const last4 = (s: string) => `ends with ...${s.slice(-4)}`;
export type StepStatus = 'done' | 'skipped' | 'failed';

type Env = Record<string, string | undefined>;
// Permissions of the engine's pod-scoped key. Names verified in /docs/authentication (the full permission list) and
// /docs/api-reference (which route needs which permission). Keep this the minimum: a test pins the exact list.
export const ENGINE_KEY_PERMISSIONS = [
  // POST /v0/inboxes/:id/messages/send: every first-touch and follow-up email.
  'message_send',
  // POST /v0/inboxes/:id/messages/:id/reply: threaded replies to a lead who wrote back.
  'message_reply',
  // GET message/thread/events routes (threads and events are guarded by message_read, not thread_read). Read-only fallback to
  // fetch a reply body when a webhook payload is over ~1 MB and arrives without text; cannot send or change anything.
  'message_read',
  // GET /v0/inboxes/:id: used by ea-check (key works, address, status) and for the inbox-id vs webhook inbox_id match.
  'inbox_read',
  // GET /v0/webhooks: used by ea-check to confirm a webhook points at us. Read-only; the key cannot create or edit webhooks.
  'webhook_read',
] as const;
// Deliberately NOT granted: thread_read (no route in the API reference needs it), *_create/*_delete/*_update, pod_*, api_key_*,
// list_entry_*, domain_*, draft_*, metrics_read, billing_* (billing can never be granted to a scoped key anyway).

export const WEBHOOK_EVENTS = ['message.received', 'message.bounced', 'message.complained'] as const;
// The admin key only has to do this. A restricted key silently narrows what it can hand to the new key.
export const ADMIN_KEY_PERMISSIONS = ['pod_create', 'pod_read', 'inbox_create', 'inbox_read', 'api_key_create', 'api_key_read', 'webhook_create', 'webhook_read'] as const;

const TIMEOUT_MS = 20_000;
const FREE_PLAN_WARNING = 'Free plan limits (organization-wide): 3 inboxes, 1 webhook, 300 sends/month, 100 sends/day (and 100/day per inbox on every plan).';

export class ProvisionError extends Error {
  /** `exit` is the CLI exit code; `http` the status the web API answers with. */
  constructor(message: string, public exit = 1, public http = 502, /** Machine-readable cause (the per-workspace connect maps it to plain English): invalid_key, email_unverified, missing_permission, plan_limit, username_taken, username_reserved, unreachable. */ public reason = '', /** The form field the owner has to fix, when there is one. */ public field = '') { super(message); }
}

export function brandSlug(brand: string): string {
  return brand.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
}

export function publicUrlProblem(u: string | undefined): string | null {
  if (!u) return 'PUBLIC_URL is not set in the env file. Set it to the public https URL of your server (e.g. https://gtm.example.com) first: the webhook must point at it.';
  let url: URL;
  try { url = new URL(u); } catch { return 'PUBLIC_URL is not a valid URL.'; }
  if (url.protocol !== 'https:') return 'PUBLIC_URL must be https (emailingagents rejects non-https webhook URLs with 400 invalid_webhook_url).';
  const h = url.hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) || h === '[::1]') {
    return 'PUBLIC_URL points at a private or local address; emailingagents only accepts public https webhook URLs.';
  }
  return null;
}

type Res = { status: number; data: any; retryAfter: string | null };

export interface ProvisionParams {
  adminKey: string; brand: string; username: string; usernameExplicit: boolean;
  apply: boolean; rotateKey: boolean; recreateWebhook: boolean;
  baseUrl: string; publicUrl: string;
  fetch: typeof fetch; stamp: string;
  existing: Record<string, string>; // EA_API_KEY, EA_WEBHOOK_SECRET, EA_INBOX_ID... already stored by the sink
  where: string; // how messages name the place secrets go ("the env file", "the saved settings")
  adminKeyHint: string; // completes "Create a new organization-scope key in the dashboard and ..."
  secrets: Set<string>; // values to redact from every message
  /** Per-workspace connect (unit 7.2): the client_id slug (default: the brand's), the webhook path under PUBLIC_URL (default /webhooks/emailingagents). With a custom slug a pod is never matched by name alone. */
  slug?: string; hookPath?: string;
  out: (s?: string) => void;
  step?: (name: string, status: StepStatus, detail: string) => void;
  /** Called after every secret is acquired so nothing shown only once is lost. */
  persist: (s: { inbox: any; secrets: Record<string, string> }) => void | Promise<void>;
}
export interface ProvisionResult { pod: any; inbox: any; haveKey: boolean; haveHookSecret: boolean; blocked: boolean; todo: string[]; secretsFromRun: Record<string, string> }

export async function provisionResources(p: ProvisionParams): Promise<ProvisionResult> {
    const { adminKey, brand, secrets, out, baseUrl, apply } = p;
    const doFetch = p.fetch;
    const stamp = p.stamp;
    const hookUrl = `${p.publicUrl}${p.hookPath ?? '/webhooks/emailingagents'}`;
    const slug = p.slug ?? brandSlug(brand);
    const podClientId = `gtm-${slug}`;
    const inboxClientId = `${podClientId}-${p.username}`;
    const keyName = `gtm-${slug}-engine`;
    const todo: string[] = [];
    const okList: string[] = [];
    let blocked = false;
    const step = p.step ?? (() => undefined);

    const envMap0 = p.existing;
    async function api(method: string, p: string, body?: unknown, key: string | undefined = adminKey): Promise<Res> {
      if (!key) throw new ProvisionError('no API key available for this call', 2);
      secrets.add(key);
      let res: Response;
      try {
        res = await doFetch(`${baseUrl}${p}`, {
          method,
          headers: { Authorization: `Bearer ${key}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (e) {
        throw new ProvisionError(`network error on ${method} ${p}: ${(e as Error).name === 'TimeoutError' ? 'timed out after 20s' : (e as Error).message}. Nothing is retried automatically; re-running is safe because existing resources are looked up first.`, 1, 502, 'unreachable');
      }
      let data: any = null;
      try { data = JSON.parse(await res.text()); } catch { /* empty or not json */ }
      return { status: res.status, data, retryAfter: res.headers?.get?.('retry-after') ?? null };
    }
    const norm = (u: unknown) => String(u ?? '').replace(/\/+$/, '');
    const code = (r: Res): string => String(r.data?.code ?? '');
    const brief = (r: Res): string => `${r.status} ${code(r) || 'error'}${r.data?.message ? `: ${String(r.data.message).slice(0, 240)}` : ''}${r.data?.fix ? ` (${String(r.data.fix).slice(0, 200)})` : ''}`;

    const keyHelp = `The admin key needs these permissions: ${ADMIN_KEY_PERMISSIONS.join(', ')} (create it with organization scope and no permission list = full access, which also lets the plan check run).`;
    // Turns a failed response into an actionable error.
    function explain(r: Res, what: string): ProvisionError {
      const c = code(r);
      if (r.status === 401) return new ProvisionError(`the admin key was rejected (401 unauthorized) while ${what}: it is wrong, revoked or deleted. Create a new organization-scope key in the dashboard and ${p.adminKeyHint}`, 1, 400, 'invalid_key', 'apiKey');
      if (r.status === 403 && c === 'email_unverified') {
        return new ProvisionError(`403 email_unverified while ${what}: the account email is not verified, so creating API keys and sending are locked.\n` +
          'Fix: open the verification email from emailingagents and click the link (links expire after 24 hours; the dashboard can resend it, which is POST /auth/resend-verification on a dashboard session). Then run this command again; it is safe to repeat and reuses what already exists.', 1, 403, 'email_unverified', 'apiKey');
      }
      if (r.status === 403 && c === 'missing_permission') return new ProvisionError(`403 missing_permission while ${what}: ${String(r.data?.message ?? '').slice(0, 200)}. ${keyHelp}`, 1, 403, 'missing_permission', 'apiKey');
      if (r.status === 402 && c === 'plan_limit_exceeded') {
        const e = r.data?.errors?.[0] ?? {};
        return new ProvisionError(`402 plan_limit_exceeded while ${what}: ${e.limit ?? 'a limit'} ${e.current ?? '?'}/${e.max ?? '?'} on the ${e.plan ?? 'current'} plan. ${r.data?.fix ?? 'Delete something you no longer need in the dashboard, or upgrade the plan.'} Nothing was deleted by this script.`, 1, 402, `plan_limit${/inbox/.test(what) || e.limit === 'inboxes' ? '_inboxes' : /webhook/.test(what) || e.limit === 'webhooks' ? '_webhooks' : ''}`);
      }
      return new ProvisionError(`${what} failed: ${brief(r)}`);
    }

    async function listAll(p: string, field: string, key?: string): Promise<any[]> {
      const items: any[] = [];
      let token: string | undefined;
      for (let i = 0; i < 30; i++) {
        const q = `limit=100${token ? `&page_token=${encodeURIComponent(token)}` : ''}`;
        const r = await api('GET', `${p}${p.includes('?') ? '&' : '?'}${q}`, undefined, key);
        if (r.status !== 200) throw explain(r, `listing ${p}`);
        if (Array.isArray(r.data?.[field])) items.push(...r.data[field]);
        token = typeof r.data?.next_page_token === 'string' ? r.data.next_page_token : undefined;
        if (!token) break;
      }
      return items;
    }
    // (a) key + plan
    const probe = await api('GET', '/v0/pods?limit=1');
    if (probe.status !== 200) throw explain(probe, 'checking the admin key');
    okList.push('admin key accepted');
    let billing: any = null;
    const bill = await api('GET', '/v0/billing/usage');
    if (bill.status === 200) {
      billing = bill.data ?? {};
      out(`Plan: ${billing.plan ?? billing.plan_name ?? '?'}; limits ${JSON.stringify(billing.limits ?? {})}; usage ${JSON.stringify(billing.usage ?? {})}`);
    } else if (bill.status === 403 || bill.status === 404) {
      out('Plan: not visible to this admin key (billing needs an organization key WITHOUT a permission list). Skipping the plan check.');
    } else out(`WARN  plan check failed: ${brief(bill)}`);
    if (!billing || billing.plan === 'free') out(`WARN  ${FREE_PLAN_WARNING}`);
    out('WARN  Creating API keys and sending need a VERIFIED account email: if you see 403 email_unverified, click the link in the verification email (the dashboard can resend it) and re-run.');
    const limitLeft = (name: string, usageName = name): boolean => {
      const lim = billing?.limits?.[name]; const used = billing?.usage?.[usageName];
      return !(typeof lim === 'number' && typeof used === 'number' && used >= lim);
    };

    // (b) pod
    out('\nPod');
    const pods = await listAll('/v0/pods', 'pods');
    let pod = pods.find((p) => p?.client_id === podClientId) ?? (p.slug ? undefined : pods.find((p) => !p?.client_id && String(p?.name ?? '').toLowerCase() === brand.toLowerCase()));
    if (pod) out(`  reuse   pod ${pod.pod_id} "${pod.name}"`);
    else if (!apply) out(`  would create pod "${brand}" (client_id ${podClientId})`);
    else {
      const r = await api('POST', '/v0/pods', { name: brand, client_id: podClientId });
      if (r.status !== 200 && r.status !== 201) throw explain(r, 'creating the pod');
      pod = r.data;
      out(`  created pod ${pod.pod_id}`);
    }

    step('Pod', pod ? 'done' : 'skipped', pod ? `${pod.pod_id} "${pod.name}"` : 'would be created');
    // (c) inbox
    out('\nInbox');
    const inboxes = pod?.pod_id ? await listAll(`/v0/pods/${pod.pod_id}/inboxes`, 'inboxes') : [];
    const localPart = (e: unknown) => String(e ?? '').split('@')[0]!.toLowerCase();
    let inbox = inboxes.find((i) => i?.client_id === inboxClientId) ?? inboxes.find((i) => localPart(i?.email) === p.username);
    if (!inbox && !p.usernameExplicit && envMap0.EA_INBOX_ID) inbox = inboxes.find((i) => i?.inbox_id === envMap0.EA_INBOX_ID);
    if (inbox) out(`  reuse   inbox ${inbox.inbox_id} <${inbox.email}>${inbox.status && inbox.status !== 'active' ? ` (status ${inbox.status}: sends fail until it is active)` : ''}`);
    else if (!apply) {
      out(`  would create inbox "${p.username}" in the pod`);
      if (!limitLeft('inboxes')) out('  WARN  the plan already uses all its inboxes: creating one will fail with 402 plan_limit_exceeded (delete an unused inbox in the dashboard or upgrade).');
    } else {
      const r = await api('POST', `/v0/pods/${pod.pod_id}/inboxes`, { username: p.username, display_name: brand, client_id: inboxClientId });
      if (r.status !== 200 && r.status !== 201) {
        const c = code(r);
        if (r.status === 409 || c === 'already_exists' || /taken|exists/i.test(c)) {
          throw new ProvisionError(`the inbox name "${p.username}" is already taken (${r.status} ${c || 'conflict'}) and it is not in pod "${brand}", so it belongs to another pod or account. Pick another with --username <name> and re-run; nothing was changed.`, 1, 409, 'username_taken', 'username');
        }
        if (c === 'reserved_username') throw new ProvisionError(`the username "${p.username}" is reserved (${r.status} reserved_username). Pick another with --username <name>.`, 1, 400, 'username_reserved', 'username');
        throw explain(r, 'creating the inbox');
      }
      inbox = r.data;
      out(`  created inbox ${inbox.inbox_id} <${inbox.email}>`);
    }
    const secretsFromRun: Record<string, string> = {};
    const persist = async () => { await p.persist({ inbox, secrets: secretsFromRun }); };
    if (apply && inbox?.inbox_id) await persist();
    step('Inbox', inbox ? 'done' : 'skipped', inbox ? `${inbox.inbox_id} <${inbox.email}>` : 'would be created');

    // (d) scoped key
    out('\nAPI key (pod-scoped)');
    const keys = pod?.pod_id ? (await listAll('/v0/api-keys', 'api_keys')).filter((k) => k?.pod_id === pod.pod_id && String(k?.name ?? '').startsWith(keyName)) : [];
    const envKey = envMap0.EA_API_KEY ?? '';
    if (envKey) secrets.add(envKey);
    const envKeyKnown = !!envKey && keys.some((k) => typeof k?.prefix === 'string' && envKey.startsWith(k.prefix));
    const permKey = (k: any): string[] => (Array.isArray(k?.permissions) ? k.permissions : Object.entries(k?.permissions ?? {}).filter(([, v]) => v).map(([n]) => n)) as string[];
    const samePerms = (have: string[]) => have.length === ENGINE_KEY_PERMISSIONS.length && ENGINE_KEY_PERMISSIONS.every((p) => have.includes(p));
    let haveKey = false;
    if (envKeyKnown && !p.rotateKey) {
      haveKey = true;
      const k = keys.find((x) => envKey.startsWith(x.prefix))!;
      out(`  reuse   key ${k.api_key_id} (${last4(envKey)}) already stored in ${p.where}`);
      if (!samePerms(permKey(k))) out(`  WARN  its permissions are [${permKey(k).join(', ')}], not exactly [${ENGINE_KEY_PERMISSIONS.join(', ')}]. Use --rotate-key to issue a correct one.`);
    } else if (keys.length && !p.rotateKey) {
      blocked = true;
      const msg = `a key named "${keys[0].name}" already exists for this pod, but its secret is shown only once and is not in ${p.where}. I will not create a second key silently. Either delete that key in the dashboard (Pods > the pod > API keys) and re-run, or re-run with --rotate-key to create a new one now (the old key stays valid until you revoke it).`;
      out(`  ${apply ? 'BLOCKED' : 'would be BLOCKED'}  ${msg}`);
      todo.push(msg);
    } else if (!apply) {
      out(`  would create key "${keyName}" scoped to the pod with ONLY: ${ENGINE_KEY_PERMISSIONS.join(', ')}${keys.length ? ' (--rotate-key: old keys are kept, revoke them yourself)' : ''}`);
    } else {
      const name = keys.length ? `${keyName}-${stamp}` : keyName;
      const r = await api('POST', '/v0/api-keys', { name, pod_id: pod.pod_id, permissions: [...ENGINE_KEY_PERMISSIONS] });
      if (r.status !== 200 && r.status !== 201) throw explain(r, 'creating the scoped API key');
      const secret = r.data?.api_key;
      if (typeof secret !== 'string' || !secret.startsWith('am_')) throw new ProvisionError(`the key was created (${r.data?.api_key_id ?? 'id unknown'}) but the response contained no api_key secret, so it is unusable. Delete that key in the dashboard and re-run.`);
      secrets.add(secret);
      secretsFromRun.EA_API_KEY = secret;
      haveKey = true;
      out(`  created key ${r.data.api_key_id} (${last4(secret)}), saved to ${p.where}`);
      const missing = ENGINE_KEY_PERMISSIONS.filter((p) => !permKey(r.data).includes(p));
      if (missing.length) {
        const msg = `the new key is missing permissions [${missing.join(', ')}] (a key cannot get permissions its creator lacks; those are dropped silently). Give the admin key full access or those permissions, then re-run with --rotate-key.`;
        out(`  WARN  ${msg}`);
        todo.push(msg);
      }
      await persist();
    }

    step('API key', haveKey ? 'done' : blocked ? 'failed' : 'skipped', haveKey ? 'scoped key ready' : 'not created');
    // (e) webhook
    out('\nWebhook');
    const hooks = await listAll('/v0/webhooks', 'webhooks');
    const mine = hooks.filter((h) => norm(h?.url) === hookUrl);
    const envSecret = envMap0.EA_WEBHOOK_SECRET ?? '';
    if (envSecret) secrets.add(envSecret);
    let haveHookSecret = false;
    const events = (h: any): string[] => (Array.isArray(h?.event_types) ? h.event_types : []);
    const createHook = async () => {
      const r = await api('POST', `/v0/pods/${pod.pod_id}/webhooks`, { url: hookUrl, event_types: [...WEBHOOK_EVENTS], client_id: podClientId });
      if (r.status !== 200 && r.status !== 201) throw explain(r, 'creating the webhook');
      const secret = r.data?.secret;
      if (typeof secret !== 'string' || !secret.startsWith('whsec_')) {
        throw new ProvisionError(`the webhook ${r.data?.webhook_id ?? ''} was created but the response had no signing secret. Re-run with --recreate-webhook (it deletes that webhook and creates a fresh one).`);
      }
      secrets.add(secret);
      secretsFromRun.EA_WEBHOOK_SECRET = secret;
      haveHookSecret = true;
      out(`  created webhook ${r.data.webhook_id} (secret ${last4(secret)}), saved to ${p.where}`);
      await persist();
    };
    if (mine.length && !p.recreateWebhook) {
      const h = mine[0];
      for (const ev of WEBHOOK_EVENTS) if (!events(h).includes(ev)) out(`  WARN  webhook ${h.webhook_id} does not subscribe to ${ev}; fix in the dashboard or use --recreate-webhook`);
      if (h.enabled === false) out(`  WARN  webhook ${h.webhook_id} is disabled`);
      if (envSecret) {
        haveHookSecret = true;
        out(`  reuse   webhook ${h.webhook_id}; its signing secret (${last4(envSecret)}) is already in ${p.where} (the API cannot re-read it, so I assume it matches)`);
      } else {
        blocked = true;
        const msg = `a webhook for ${hookUrl} already exists (${h.webhook_id}) but its signing secret is returned only when it is created and is not in ${p.where}. Options: re-run with --recreate-webhook (deletes that webhook and creates a new one; needs webhook_delete on the admin key; replies arriving in between are missed), or paste the secret you saved earlier into EA_WEBHOOK_SECRET in ${p.where}.`;
        out(`  ${apply ? 'BLOCKED' : 'would be BLOCKED'}  ${msg}`);
        todo.push(msg);
      }
    } else if (!apply) {
      if (mine.length) out(`  would DELETE webhook ${mine[0].webhook_id} and create a new one for ${hookUrl} (--recreate-webhook)`);
      else {
        out(`  would create webhook for ${hookUrl}: ${WEBHOOK_EVENTS.join(', ')} (scoped to the pod; the signing secret comes back only on create)`);
        if (!limitLeft('webhooks')) out('  WARN  the plan already uses all its webhooks (Free allows 1, organization-wide): creating will fail with 402 until you delete or repoint the other one.');
      }
    } else {
      if (mine.length) {
        for (const h of mine) {
          const d = await api('DELETE', `/v0/webhooks/${encodeURIComponent(h.webhook_id)}`);
          if (d.status !== 200 && d.status !== 204 && d.status !== 404) throw explain(d, `deleting the old webhook ${h.webhook_id} (--recreate-webhook)`);
          out(`  deleted old webhook ${h.webhook_id} (--recreate-webhook)`);
        }
      }
      await createHook();
    }
    step('Webhook', haveHookSecret ? 'done' : blocked ? 'failed' : 'skipped', haveHookSecret ? 'registered, signing secret stored' : 'not registered');

    return { pod, inbox, haveKey, haveHookSecret, blocked, todo, secretsFromRun };
}
