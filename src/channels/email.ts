import { mailHeaders } from '../messaging/headers.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ChannelAdapter, Lead, SendResult } from '../types.js';

// Email via Resend REST API (POST https://api.resend.com/emails, Bearer auth, response {id}).
// Env: RESEND_API_KEY, EMAIL_FROM, EMAIL_REPLY_TO, PUBLIC_URL, UNSUBSCRIBE_SECRET, RESEND_WEBHOOK_SECRET.

const RESEND_BASE = 'https://api.resend.com';

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ---------- unsubscribe tokens ----------

/** `workspaceId` (customer workspaces only) is part of what is signed, so a link for one workspace never works for another. */
export function signUnsubscribe(email: string, secret: string, workspaceId?: string): string {
  return createHmac('sha256', secret).update(workspaceId ? `${workspaceId}\n${email.trim().toLowerCase()}` : email.trim().toLowerCase()).digest('base64url');
}

/** A customer workspace's adapter env carries UNSUBSCRIBE_WORKSPACE (set by the channel registry); the link then names that workspace (`w`). */
export function buildUnsubscribeUrl(email: string, env: NodeJS.ProcessEnv): string | null {
  const base = env.PUBLIC_URL?.replace(/\/+$/, '');
  const secret = env.UNSUBSCRIBE_SECRET;
  if (!base || !secret) return null;
  const ws = env.UNSUBSCRIBE_WORKSPACE?.trim() || undefined;
  const q = new URLSearchParams({ e: email.trim().toLowerCase(), ...(ws ? { w: ws } : {}), s: signUnsubscribe(email, secret, ws) });
  return `${base}/unsubscribe?${q.toString()}`;
}

// Verifies a signed unsubscribe link (GET click or RFC 8058 one-click POST to the same URL). `workspaceId` is set for a customer workspace's link.
export function handleUnsubscribeRequest(query: URLSearchParams, env: NodeJS.ProcessEnv): { email: string; workspaceId?: string } | null {
  const secret = env.UNSUBSCRIBE_SECRET;
  const email = query.get('e')?.trim().toLowerCase();
  const sig = query.get('s');
  const ws = query.get('w')?.trim() || undefined;
  if (!secret || !email || !sig) return null;
  return safeEq(sig, signUnsubscribe(email, secret, ws)) ? { email, ...(ws ? { workspaceId: ws } : {}) } : null;
}

// ---------- outbound ----------

// Plain-text body with an unsubscribe footer, plus a minimal safe HTML version (shared by every email provider).
export function buildEmailBodies(body: string, unsubscribeUrl: string): { text: string; html: string } {
  const text = `${body}\n\n--\nDon't want these emails? Unsubscribe: ${unsubscribeUrl}`;
  const html =
    `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">` +
    body.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('') +
    `<p style="color:#888;font-size:12px">Don't want these emails? <a href="${esc(unsubscribeUrl)}">Unsubscribe</a></p></div>`;
  return { text, html };
}

export function createEmailAdapter(env: NodeJS.ProcessEnv): ChannelAdapter | null {
  const key = env.RESEND_API_KEY, from = env.EMAIL_FROM;
  if (!key || !from || !env.PUBLIC_URL || !env.UNSUBSCRIBE_SECRET) return null;
  return {
    channel: 'email',
    async send(lead: Lead, msg: { subject?: string; body: string }): Promise<SendResult> {
      if (!lead.email) return { ok: false, error: 'lead has no email' };
      const unsub = buildUnsubscribeUrl(lead.email, env)!;
      const { text, html } = buildEmailBodies(msg.body, unsub);
      const payload: Record<string, unknown> = {
        from,
        to: [lead.email],
        subject: msg.subject?.trim() || '(no subject)',
        text,
        html,
        headers: {
          'List-Unsubscribe': `<${unsub}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
        tags: [{ name: 'lead_id', value: lead.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 256) }],
      };
      if (env.EMAIL_REPLY_TO) payload.reply_to = env.EMAIL_REPLY_TO;
      try {
        const res = await fetch(`${RESEND_BASE}/emails`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = (await res.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
        if (!res.ok) return { ok: false, error: `resend ${res.status}: ${data.message ?? data.name ?? 'error'}`, ...(res.status >= 500 ? { uncertain: true } : {}) };
        if (!data.id) return { ok: false, error: 'resend: no id in response' };
        return { ok: true, externalId: data.id };
      } catch (e) {
        return { ok: false, error: `resend request failed: ${(e as Error).message}`, uncertain: true };
      }
    },
  };
}

// ---------- inbound ----------

// Svix-style signature (used by Resend webhooks): HMAC-SHA256 over `${id}.${timestamp}.${body}`
// with the base64-decoded secret (after the "whsec_" prefix); header holds space-separated "v1,<b64>".
export function verifyWebhookSignature(rawBody: string, headers: Record<string, string | undefined>, secret: string, nowMs = Date.now()): boolean {
  const h: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = v;
  const id = h['svix-id'], ts = h['svix-timestamp'], sigHeader = h['svix-signature'];
  if (!id || !ts || !sigHeader) return false;
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(nowMs / 1000 - tsNum) > 300) return false;
  const raw = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  const key = Buffer.from(raw, 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${ts}.${rawBody}`).digest('base64');
  return sigHeader.split(' ').some((part) => {
    const [ver, sig] = part.split(',');
    return ver === 'v1' && !!sig && safeEq(sig, expected);
  });
}

// Keep only the newly written text of a reply: cut at the first quote/attribution marker.
export function stripQuotedReply(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const t = l.trim();
    if (/^>/.test(t)) break;
    if (/^-{2,}\s*(original message|forwarded message)\s*-{2,}$/i.test(t)) break;
    if (/^[-=]{2,}\s*on\s+.+wrote\s*[-=]{2,}$/i.test(t)) break;
    if (/^_{5,}$/.test(t)) break;
    if (/^on .+wrote:?$/i.test(t)) break;
    // attribution wrapped over two lines: "On Mon, ... <a@b.com>" / "wrote:"
    if (/^on .+/i.test(t) && /wrote:?$/i.test((lines[i + 1] ?? '').trim())) break;
    // Outlook header block
    if (/^from:\s+.+/i.test(t) && /^(sent|date):/i.test((lines[i + 1] ?? '').trim())) break;
    out.push(l);
  }
  return out.join('\n').trim();
}

export type EmailInbound = { email: string; text: string; messageId?: string; subject?: string; headers?: Record<string, string> };

export function addressOf(from: unknown): string | null {
  if (typeof from !== 'string') return null;
  const m = from.match(/<([^>]+)>/);
  const a = (m ? m[1]! : from).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+$/.test(a) ? a : null;
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, '')
    .replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

function checkSig(rawBody: string, headers: Record<string, string | undefined>, env: NodeJS.ProcessEnv): boolean {
  return !env.RESEND_WEBHOOK_SECRET || verifyWebhookSignature(rawBody, headers, env.RESEND_WEBHOOK_SECRET);
}

function pickItems(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) return body as Record<string, unknown>[];
  if (body && typeof body === 'object') return [body as Record<string, unknown>];
  return [];
}

// Synchronous parse of payloads that carry the reply body inline (generic forwarders such as
// Postmark/Mailgun-to-JSON/Zapier/n8n: {from, text|html|TextBody|StrippedTextReply}).
// Resend's own `email.received` event carries metadata only; use parseEmailInboundAsync for that.
export function parseEmailInbound(rawBody: string, headers: Record<string, string | undefined>, env: NodeJS.ProcessEnv): EmailInbound[] {
  if (!checkSig(rawBody, headers, env)) return [];
  let json: unknown;
  try { json = JSON.parse(rawBody); } catch { return []; }
  const res: EmailInbound[] = [];
  for (const item of pickItems(json)) {
    const d = (item.type === 'email.received' && item.data && typeof item.data === 'object' ? item.data : item) as Record<string, unknown>;
    const email = addressOf(d.from ?? d.From ?? d.sender);
    const raw = d.text ?? d.TextBody ?? d.StrippedTextReply ?? d['stripped-text'] ?? (typeof d.html === 'string' ? htmlToText(d.html) : typeof d.HtmlBody === 'string' ? htmlToText(d.HtmlBody) : undefined);
    if (!email || typeof raw !== 'string') continue;
    const text = stripQuotedReply(raw);
    const messageId = [d.email_id, d.message_id, d.MessageID].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
    const subject = [d.subject, d.Subject].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
    const mh = mailHeaders(d.headers ?? d.Headers);
    if (text) res.push({ email, text, ...(messageId ? { messageId } : {}), ...(subject ? { subject } : {}), ...(mh ? { headers: mh } : {}) });
  }
  return res;
}

// Resend inbound: verify signature, then fetch the body via GET /emails/receiving/{email_id}.
export async function parseEmailInboundAsync(rawBody: string, headers: Record<string, string | undefined>, env: NodeJS.ProcessEnv): Promise<EmailInbound[]> {
  const inline = parseEmailInbound(rawBody, headers, env);
  if (inline.length) return inline;
  if (!checkSig(rawBody, headers, env) || !env.RESEND_API_KEY) return [];
  let json: { type?: string; data?: { email_id?: string; from?: string; subject?: string } };
  try { json = JSON.parse(rawBody); } catch { return []; }
  if (json.type !== 'email.received' || !json.data?.email_id) return [];
  const email = addressOf(json.data.from);
  if (!email) return [];
  try {
    const res = await fetch(`${RESEND_BASE}/emails/receiving/${encodeURIComponent(json.data.email_id)}`, {
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}` },
    });
    if (!res.ok) return [];
    const d = (await res.json()) as { text?: string | null; html?: string | null; subject?: string | null; headers?: unknown };
    const raw = d.text ?? (d.html ? htmlToText(d.html) : '');
    const text = stripQuotedReply(raw);
    const subject = (typeof d.subject === 'string' && d.subject.trim()) ? d.subject : (typeof json.data.subject === 'string' && json.data.subject.trim() ? json.data.subject : undefined);
    const mh = mailHeaders(d.headers);
    return text ? [{ email, text, messageId: json.data.email_id, ...(subject ? { subject } : {}), ...(mh ? { headers: mh } : {}) }] : [];
  } catch { return []; }
}
