import { mailHeaders } from '../messaging/headers.js';
import { createHash } from 'node:crypto';
import type { ChannelAdapter, Lead, SendResult } from '../types.js';
import { addressOf, buildEmailBodies, buildUnsubscribeUrl, htmlToText, stripQuotedReply, verifyWebhookSignature } from './email.js';

// Second email provider: "emailingagents" (https://mail.yble.in, an inbox API for agents).
// Docs used: /docs/messages (send, reply, Idempotency-Key), /docs/webhooks (events, Svix-style signing),
// /docs/errors (error codes), /docs/plans-and-limits. See docs/EMAILINGAGENTS.md for what is verified vs assumed.
// Env: EA_BASE_URL (default https://mail.yble.in), EA_API_KEY, EA_INBOX_ID, EA_INBOX_EMAIL (optional, own address),
//      EA_WEBHOOK_SECRET (whsec_...), PUBLIC_URL, UNSUBSCRIBE_SECRET.

type Env = Record<string, string | undefined>;

export const EA_DEFAULT_BASE_URL = 'https://mail.yble.in';
const TIMEOUT_MS = 20_000;

export type EmailProvider = 'resend' | 'emailingagents' | 'google' | 'zoho';
export function emailProviderFromEnv(env: Env): EmailProvider {
  const p = (env.EMAIL_PROVIDER ?? '').trim().toLowerCase();
  if (p === 'emailingagents') return 'emailingagents';
  if (p === 'google') return 'google';
  if (p === 'zoho') return 'zoho';
  return 'resend';
}

export interface EaConfig {
  baseUrl: string;
  apiKey: string | null;
  inboxId: string | null;
  problems: string[]; // human-readable reasons the adapter cannot be live
}

export function eaConfig(env: Env): EaConfig {
  const problems: string[] = [];
  const raw = (env.EA_BASE_URL?.trim() || EA_DEFAULT_BASE_URL).replace(/\/+$/, '');
  let baseUrl = raw;
  try {
    const u = new URL(raw);
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
      problems.push('EA_BASE_URL must be https (plain http is only allowed for localhost)');
      baseUrl = EA_DEFAULT_BASE_URL;
    }
  } catch {
    problems.push('EA_BASE_URL is not a valid URL');
    baseUrl = EA_DEFAULT_BASE_URL;
  }
  const apiKey = env.EA_API_KEY?.trim() || null;
  const inboxId = env.EA_INBOX_ID?.trim() || null;
  if (!apiKey) problems.push('EA_API_KEY is not set');
  if (!inboxId) problems.push('EA_INBOX_ID is not set');
  if (!env.PUBLIC_URL) problems.push('PUBLIC_URL is not set (needed for the unsubscribe link)');
  if (!env.UNSUBSCRIBE_SECRET) problems.push('UNSUBSCRIBE_SECRET is not set (needed for the unsubscribe link)');
  return { baseUrl, apiKey, inboxId, problems };
}

export interface EaAdapterOpts {
  // The inbound message (provider message id) this lead last wrote to us, if any. When present the send is a threaded reply.
  getLastInbound?: (lead: Lead) => Promise<{ messageId: string } | null>;
  fetch?: typeof fetch; // tests
  retryDelayMs?: number; // delay before the single retry (default 750)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function oneLine(s: string): string {
  return s.replace(/[\r\n]+/g, ' ').trim();
}

// The error body is { name, code, message, fix }. We match on the status and code, not the message.
interface EaError { code?: string; message?: string; fix?: string }

function describeError(status: number, err: EaError, retryAfter: string | null): { error: string; recipientRefused: boolean } {
  const code = err.code ?? 'error';
  const msg = [err.message, err.fix].filter(Boolean).join(' - ').slice(0, 300);
  const head = `emailingagents ${status} ${code}`;
  if (status === 429) {
    const secs = retryAfter && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) : null;
    return { error: `${head}: rate limited (per-inbox cap is 100 sends per rolling 24h)${secs != null ? `; retry after ${secs}s` : retryAfter ? `; Retry-After: ${oneLine(retryAfter).slice(0, 60)}` : ''}${msg ? ` (${msg})` : ''}`, recipientRefused: false };
  }
  if (status === 402) return { error: `${head}: plan limit reached (monthly or daily sends of the emailingagents plan)${msg ? `: ${msg}` : ''}`, recipientRefused: false };
  if (status === 403 && code === 'message_rejected') return { error: `${head}: the mail provider refused this recipient${msg ? `: ${msg}` : ''}`, recipientRefused: true };
  if (status === 403 && code === 'recipient_blocked') return { error: `${head}: recipient is on the inbox block list${msg ? `: ${msg}` : ''}`, recipientRefused: true };
  if (status === 422 && code === 'recipient_suppressed') return { error: `${head}: address is suppressed after an earlier bounce or complaint${msg ? `: ${msg}` : ''}`, recipientRefused: true };
  return { error: `${head}${msg ? `: ${msg}` : ''}`, recipientRefused: false };
}

function idempotencyKey(lead: Lead, parts: string[]): string {
  const h = createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 32);
  const id = lead.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60);
  return `gtm-${id}-${h}`;
}

export function createEmailingAgentsAdapter(env: Env, opts: EaAdapterOpts = {}): ChannelAdapter | null {
  const cfg = eaConfig(env);
  if (cfg.problems.length || !cfg.apiKey || !cfg.inboxId) return null;
  const { baseUrl, apiKey, inboxId } = cfg;
  const doFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const retryDelay = opts.retryDelayMs ?? 750;
  const redact = (s: string) => (s.includes(apiKey) ? s.split(apiKey).join('[redacted]') : s);

  // One POST with a single retry on network errors, timeouts and 5xx. Safe to retry because every request carries an Idempotency-Key.
  async function post(path: string, body: unknown, key: string): Promise<{ status: number; data: any; retryAfter: string | null } | { netError: string }> {
    let lastErr = 'request failed';
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await sleep(retryDelay);
      try {
        const res = await doFetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': key },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        let data: any = {};
        try { data = JSON.parse(await res.text()); } catch { /* non-JSON body */ }
        if (res.status >= 500 && attempt === 0) { lastErr = `emailingagents ${res.status}`; continue; }
        return { status: res.status, data: data ?? {}, retryAfter: res.headers?.get?.('retry-after') ?? null };
      } catch (e) {
        lastErr = redact(`request failed: ${(e as Error).name === 'TimeoutError' ? 'timed out after 20s' : (e as Error).message}`);
      }
    }
    return { netError: `emailingagents ${lastErr}` };
  }

  return {
    channel: 'email',
    async send(lead: Lead, msg: { subject?: string; body: string }): Promise<SendResult> {
      if (!lead.email) return { ok: false, error: 'lead has no email' };
      if (/[\r\n,;<>\s]/.test(lead.email.trim())) return { ok: false, error: 'lead email address is not valid' };
      const to = lead.email.trim();
      const unsub = buildUnsubscribeUrl(to, env as NodeJS.ProcessEnv);
      if (!unsub) return { ok: false, error: 'cannot build an unsubscribe link (PUBLIC_URL / UNSUBSCRIBE_SECRET)' };
      const { text, html } = buildEmailBodies(msg.body, unsub);
      const subject = oneLine(msg.subject ?? '') || '(no subject)';
      const headers = { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };

      let inbound: { messageId: string } | null = null;
      if (opts.getLastInbound) {
        try { inbound = await opts.getLastInbound(lead); } catch { inbound = null; }
      }

      const sendNew = () => {
        const key = idempotencyKey(lead, ['send', to.toLowerCase(), subject, msg.body]);
        return post(`/v0/inboxes/${encodeURIComponent(inboxId)}/messages/send`, { to: [to], subject, text, html, headers }, key);
      };
      // Reply body fields per /docs/api-reference: text, html, to, headers (subject is inherited from the thread).
      const sendReply = (mid: string) => {
        const key = idempotencyKey(lead, ['reply', mid, to.toLowerCase(), msg.body]);
        return post(`/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(mid)}/reply`, { to: [to], text, html, headers }, key);
      };

      let r = inbound?.messageId ? await sendReply(inbound.messageId) : await sendNew();
      // The message we wanted to reply to is gone or out of this key's scope: fall back to a fresh message to the same lead.
      if (inbound?.messageId && 'status' in r && r.status === 404) r = await sendNew();

      // The repeat-protection key includes the text and a later retry may be reworded, so an unconfirmed send is not retried.
      if ('netError' in r) return { ok: false, error: redact(r.netError), uncertain: true };
      if (r.status >= 200 && r.status < 300) {
        const id = r.data?.message_id;
        if (typeof id !== 'string' || !id) return { ok: false, error: 'emailingagents: no message_id in response' };
        return { ok: true, externalId: id };
      }
      const d = describeError(r.status, r.data ?? {}, r.retryAfter);
      return { ok: false, error: redact(d.error), ...(d.recipientRefused ? { recipientRefused: true } : {}), ...(r.status >= 500 ? { uncertain: true } : {}) };
    },
  };
}

// ---------- inbound webhooks ----------

export type EaEventKind = 'received' | 'bounced' | 'complained' | 'other';
export interface EaWebhookEvent {
  kind: EaEventKind;
  email: string; // sender (received) or affected recipient (bounced/complained); '' when the payload did not say
  text?: string;
  subject?: string;
  headers?: Record<string, string>;
  messageId?: string;
  threadId?: string;
  inboxId?: string;
}

function ownAddresses(env: Env): Set<string> {
  const out = new Set<string>();
  for (const v of [env.EA_INBOX_EMAIL, env.EA_INBOX_ID]) {
    const a = v?.includes('@') ? addressOf(v) : null;
    if (a) out.add(a);
  }
  return out;
}

const addressList = (v: unknown): string[] => {
  const arr = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [];
  return arr.map((x) => addressOf(typeof x === 'object' && x && 'email' in x ? (x as { email?: unknown }).email : x)).filter((a): a is string => !!a);
};

// ASSUMPTION (isolated here): the docs do not show the payload of message.bounced / message.complained. We assume it is the
// same envelope as message.received ({ message: {...sent message with to[]}, thread }) and also accept a top-level
// `recipients`/`recipient` or `bounce`/`complaint` object. If none yields an address the event is still reported with
// email '' and the message id, and the server resolves the lead from the id of the message we sent.
export function affectedRecipients(json: Record<string, any>): string[] {
  const m = json.message && typeof json.message === 'object' ? json.message : {};
  const cands = [json.recipients, json.recipient, json.bounce?.recipients, json.complaint?.recipients, m.recipients, m.to];
  for (const c of cands) {
    const l = addressList(c);
    if (l.length) return l;
  }
  return [];
}

// Does this event belong to our configured inbox? EA_INBOX_ID is normally the inbox_id; an email address also works.
function forOurInbox(env: Env, m: Record<string, any>): boolean {
  const want = env.EA_INBOX_ID?.trim();
  if (!want) return false;
  if (typeof m.inbox_id === 'string' && m.inbox_id === want) return true;
  if (want.includes('@')) {
    const wantAddr = want.toLowerCase();
    if (typeof m.inbox_id === 'string' && m.inbox_id.toLowerCase() === wantAddr) return true;
    return addressList(m.to).includes(wantAddr);
  }
  return false;
}

export function verifyEaSignature(rawBody: string, headers: Record<string, string | undefined>, env: Env): boolean {
  const secret = env.EA_WEBHOOK_SECRET;
  return !!secret && verifyWebhookSignature(rawBody, headers, secret);
}

export function eaWebhookId(headers: Record<string, string | undefined>): string | undefined {
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === 'svix-id') return v;
  return undefined;
}

export function parseEmailingAgentsWebhook(rawBody: string, headers: Record<string, string | undefined>, env: Env): EaWebhookEvent[] {
  if (!verifyEaSignature(rawBody, headers, env)) return []; // fail closed: unset secret, bad signature, old timestamp
  let json: Record<string, any>;
  try { json = JSON.parse(rawBody); } catch { return []; }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return [];
  const m: Record<string, any> = json.message && typeof json.message === 'object' ? json.message : {};
  if (!forOurInbox(env, m)) return [];
  const eventType = typeof json.event_type === 'string' ? json.event_type : '';
  const base = {
    ...(typeof m.message_id === 'string' ? { messageId: m.message_id } : {}),
    ...(typeof (json.thread?.thread_id ?? m.thread_id) === 'string' ? { threadId: (json.thread?.thread_id ?? m.thread_id) as string } : {}),
    ...(typeof m.inbox_id === 'string' ? { inboxId: m.inbox_id } : {}),
  };
  const own = ownAddresses(env);

  if (eventType === 'message.received') {
    const email = addressOf(m.from);
    if (!email || own.has(email)) return [];
    const raw = typeof m.extracted_text === 'string' && m.extracted_text.trim()
      ? m.extracted_text
      : typeof m.text === 'string' && m.text.trim()
        ? stripQuotedReply(m.text)
        : typeof m.html === 'string' ? stripQuotedReply(htmlToText(m.html)) : '';
    const text = raw.trim();
    const subject = typeof m.subject === 'string' && m.subject.trim() ? m.subject : undefined;
    const mh = mailHeaders(m.headers);
    return text ? [{ kind: 'received', email, text, ...(subject ? { subject } : {}), ...(mh ? { headers: mh } : {}), ...base }] : [];
  }
  if (eventType === 'message.bounced' || eventType === 'message.complained') {
    const kind = eventType === 'message.bounced' ? 'bounced' : 'complained';
    const rcpts = affectedRecipients(json).filter((a) => !own.has(a));
    return rcpts.length ? rcpts.map((email) => ({ kind, email, ...base }) as EaWebhookEvent) : [{ kind, email: '', ...base }];
  }
  return [{ kind: 'other', email: '', ...base }];
}
