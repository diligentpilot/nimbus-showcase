import nodemailer from 'nodemailer';
import type { ChannelAdapter, Lead, SendResult } from '../types.js';
import { buildEmailBodies, buildUnsubscribeUrl } from './email.js';
import { classifyMailboxError, redactMailboxSecret, type MailboxProvider } from './mailbox-providers.js';

type Env = Record<string, string | undefined>;

export interface SmtpTransport {
  verify(): Promise<boolean>;
  sendMail(mail: Record<string, unknown>): Promise<{ messageId?: string; accepted?: unknown[]; rejected?: unknown[] }>;
  close(): void;
}

export type SmtpTransportFactory = (opts: Record<string, unknown>) => SmtpTransport;

export interface MailboxSmtpOpts {
  getLastInbound?: (lead: Lead) => Promise<{ messageId: string; references?: string } | null>;
  transportFactory?: SmtpTransportFactory;
  sendTimeoutMs?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_GREETING_TIMEOUT_MS = 10_000;
const DEFAULT_SOCKET_TIMEOUT_MS = 15_000;
const DEFAULT_SEND_TIMEOUT_MS = 20_000;

function oneLine(s: string): string {
  return s.replace(/[\r\n]+/g, ' ').trim();
}

export function buildSmtpTransportOptions(o: {
  host: string;
  port: number;
  email: string;
  password: string;
}): Record<string, unknown> {
  return {
    host: o.host,
    port: o.port,
    secure: o.port === 465,
    requireTLS: o.port === 587,
    auth: { user: o.email, pass: o.password },
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    connectionTimeout: DEFAULT_CONNECT_TIMEOUT_MS,
    greetingTimeout: DEFAULT_GREETING_TIMEOUT_MS,
    socketTimeout: DEFAULT_SOCKET_TIMEOUT_MS,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out after ${ms}ms`), { code: 'ETIMEDOUT' })), ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function createMailboxSmtpAdapter(env: Env, opts: MailboxSmtpOpts = {}): ChannelAdapter | null {
  const providerRaw = (env.EMAIL_PROVIDER ?? '').trim().toLowerCase();
  if (providerRaw !== 'google' && providerRaw !== 'zoho') return null;
  const provider: MailboxProvider = providerRaw;
  const email = env.MAILBOX_EMAIL?.trim() || '';
  const password = env.MAILBOX_PASSWORD?.trim() || '';
  const host = env.MAILBOX_SMTP_HOST?.trim() || '';
  const port = Number(env.MAILBOX_SMTP_PORT || 465);
  const fromName = env.MAILBOX_FROM_NAME?.trim() || '';
  if (!email || !password || !host || (port !== 465 && port !== 587)) return null;
  if (!env.PUBLIC_URL?.trim() || !env.UNSUBSCRIBE_SECRET?.trim()) return null;

  const makeTransport: SmtpTransportFactory = opts.transportFactory ?? ((o) => nodemailer.createTransport(o));
  const sendTimeoutMs = opts.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;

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
      const from = fromName ? `${oneLine(fromName).replace(/[<>"]/g, '')} <${email}>` : email;

      let inbound: { messageId: string; references?: string } | null = null;
      if (opts.getLastInbound) {
        try {
          inbound = await opts.getLastInbound(lead);
        } catch {
          inbound = null;
        }
      }

      const mail: Record<string, unknown> = {
        from,
        to,
        subject,
        text,
        html,
        headers: {
          'List-Unsubscribe': `<${unsub}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
        ...(inbound?.messageId ? { inReplyTo: inbound.messageId } : {}),
        ...(inbound?.references || inbound?.messageId
          ? { references: inbound.references || inbound.messageId }
          : {}),
      };

      const transport = makeTransport(buildSmtpTransportOptions({ host, port, email, password }));
      try {
        const info = await withTimeout(transport.sendMail(mail), sendTimeoutMs, 'SMTP send');
        const id = typeof info.messageId === 'string' && info.messageId.trim() ? info.messageId.trim() : `smtp-${Date.now()}`;
        return { ok: true, externalId: id };
      } catch (e: any) {
        const msgText = redactMailboxSecret(String(e?.message ?? e ?? 'SMTP send failed'), password);
        const code = String(e?.code ?? '').toUpperCase();
        const responseCode = Number(e?.responseCode ?? 0);
        const isTimeoutOrDrop =
          code === 'ETIMEDOUT' ||
          code === 'ECONNRESET' ||
          code === 'EPIPE' ||
          /timed out|timeout|socket|connection closed|eof/i.test(msgText);
        if (isTimeoutOrDrop) {
          return {
            ok: false,
            error: `Email send timed out (${provider}): ${msgText}`,
            uncertain: true,
          };
        }
        if (responseCode >= 550 && responseCode < 560) {
          return {
            ok: false,
            error: `${provider === 'google' ? 'Google' : 'Zoho'} refused the recipient address (${responseCode}).`,
            recipientRefused: true,
          };
        }
        const classified = classifyMailboxError(provider, 'smtp', e, password);
        return { ok: false, error: classified.message };
      } finally {
        try {
          transport.close();
        } catch {
          // ignore close errors
        }
      }
    },
  };
}
