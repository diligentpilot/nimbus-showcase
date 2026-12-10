import { resolveMx as dnsResolveMx } from 'node:dns/promises';
import type { MxRecord } from 'node:dns';

export type MailboxProvider = 'google' | 'zoho';

export interface HostCandidate {
  host: string;
  port: number;
  secure: boolean;
}

const ZOHO_REGIONS = ['com', 'in', 'eu', 'com.au', 'jp', 'uk'] as const;

/** Fixed SMTP and IMAP server candidates. The owner never types a server name or port. */
export const MAILBOX_HOSTS: Record<MailboxProvider, { smtp: readonly HostCandidate[]; imap: readonly HostCandidate[] }> = {
  google: {
    smtp: [
      { host: 'smtp.gmail.com', port: 465, secure: true },
      { host: 'smtp.gmail.com', port: 587, secure: false },
    ],
    imap: [{ host: 'imap.gmail.com', port: 993, secure: true }],
  },
  zoho: {
    smtp: ZOHO_REGIONS.flatMap((tld) => [
      { host: `smtppro.zoho.${tld}`, port: 465, secure: true },
      { host: `smtp.zoho.${tld}`, port: 465, secure: true },
      { host: `smtppro.zoho.${tld}`, port: 587, secure: false },
      { host: `smtp.zoho.${tld}`, port: 587, secure: false },
    ]),
    imap: ZOHO_REGIONS.flatMap((tld) => [
      { host: `imappro.zoho.${tld}`, port: 993, secure: true },
      { host: `imap.zoho.${tld}`, port: 993, secure: true },
    ]),
  },
};

export type MxDetectResult = {
  provider: 'google' | 'zoho' | 'other' | 'none';
  mxHosts: string[];
};

const MX_TIMEOUT_MS = 4000;

export async function detectEmailProvider(
  email: string,
  resolveMxFn: (domain: string) => Promise<MxRecord[]> = dnsResolveMx,
): Promise<MxDetectResult> {
  const at = email.trim().lastIndexOf('@');
  if (at < 1) return { provider: 'none', mxHosts: [] };
  const domain = email.trim().slice(at + 1).toLowerCase();
  if (!domain || !domain.includes('.')) return { provider: 'none', mxHosts: [] };

  let records: MxRecord[] = [];
  let timer: NodeJS.Timeout | undefined;
  try {
    records = await Promise.race([
      resolveMxFn(domain),
      new Promise<MxRecord[]>((_, reject) => {
        timer = setTimeout(() => reject(new Error('mx_timeout')), MX_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } catch {
    return { provider: 'none', mxHosts: [] };
  } finally {
    if (timer) clearTimeout(timer);
  }

  const mxHosts = records
    .slice()
    .sort((a, b) => a.priority - b.priority)
    .map((r) => r.exchange.trim().toLowerCase().replace(/\.$/, ''))
    .filter(Boolean);

  if (!mxHosts.length) return { provider: 'none', mxHosts: [] };
  if (mxHosts.some((h) => h.endsWith('.google.com') || h.endsWith('.googlemail.com') || h === 'aspmx.l.google.com')) {
    return { provider: 'google', mxHosts };
  }
  if (mxHosts.some((h) => /(?:^|\.)zoho\.(?:com|in|eu|com\.au|jp|uk)$/.test(h))) {
    return { provider: 'zoho', mxHosts };
  }
  return { provider: 'other', mxHosts };
}

/** Redact the app password (and any space-stripped variant) from any error string. */
export function redactMailboxSecret(text: string, secret?: string | null): string {
  if (!secret) return text;
  let out = text;
  for (const cand of new Set([secret, secret.replace(/\s+/g, '')])) {
    if (cand.length >= 4 && out.includes(cand)) out = out.split(cand).join('[redacted]');
  }
  return out;
}

export type MailboxErrorCode =
  | 'bad_credentials'
  | 'app_password_required'
  | 'admin_blocked'
  | 'imap_disabled'
  | 'tls_error'
  | 'timeout'
  | 'unreachable';

export interface ClassifiedMailboxError {
  code: MailboxErrorCode;
  field?: 'email' | 'secret';
  message: string;
}

/** Map raw SMTP/IMAP errors to plain-English instructions. Never surfaces raw provider text or secrets. */
export function classifyMailboxError(
  provider: MailboxProvider,
  phase: 'smtp' | 'imap',
  err: unknown,
  secret?: string | null,
): ClassifiedMailboxError {
  const raw = redactMailboxSecret(String((err as Error)?.message ?? err ?? ''), secret).toLowerCase();
  const code = String((err as any)?.code ?? '').toLowerCase();
  const responseCode = Number((err as any)?.responseCode ?? 0);

  if (/blocked by admin|admin.*block|less secure|policy.*disallow|disabled by your admin/.test(raw)) {
    return {
      code: 'admin_blocked',
      field: 'secret',
      message:
        provider === 'google'
          ? 'Your Google Workspace administrator has blocked app passwords for this account. Ask your admin to allow 2-Step Verification and app passwords, then try again.'
          : 'Your Zoho administrator has disabled external mail access for this account. Ask your admin to enable IMAP/SMTP access, then try again.',
    };
  }

  if (/imap.*(disabled|not enabled|off|free|plan)|free.*plan.*imap|pop\/imap.*not.*enabled/.test(raw)) {
    return {
      code: 'imap_disabled',
      message:
        provider === 'zoho'
          ? 'IMAP is turned off on this Zoho account (free personal Zoho Mail plans do not include IMAP). Turn on IMAP in Zoho Mail settings, or upgrade to a paid plan.'
          : 'IMAP access is turned off for this Google account. Enable IMAP in Gmail Settings → Forwarding and POP/IMAP, then try again.',
    };
  }

  if (/application-specific password|app[- ]specific password|2-step|two[- ]step|two[- ]factor|2fa|second factor/.test(raw)) {
    return {
      code: 'app_password_required',
      field: 'secret',
      message:
        provider === 'google'
          ? 'Turn on 2-Step Verification on your Google account, create an App Password, and paste that 16-character password here.'
          : 'Turn on Two-Factor Authentication in Zoho Accounts, create an App-Specific Password, and paste it here.',
    };
  }

  if (
    responseCode === 535 ||
    code === 'eauth' ||
    /535|auth|authentication failed|invalid credentials|username and password not accepted|login failed|bad credentials|not accepted/.test(raw)
  ) {
    return {
      code: 'bad_credentials',
      field: 'secret',
      message:
        provider === 'google'
          ? 'Google did not accept that email address or app password. Check your email, make sure 2-Step Verification is on, and paste a fresh Google App Password.'
          : 'Zoho did not accept that email address or app password. Check your email, make sure Two-Factor Authentication is on, and paste a fresh Zoho App-Specific Password.',
    };
  }

  if (/cert|tls|ssl|self[- ]signed|unable to verify/.test(raw) || code.includes('cert')) {
    return {
      code: 'tls_error',
      message: `Could not verify a secure ${phase.toUpperCase()} connection to ${provider === 'google' ? 'Google' : 'Zoho'}. Try again in a moment.`,
    };
  }

  if (/timeout|timed out/.test(raw) || code === 'etimedout') {
    return {
      code: 'timeout',
      message: `${provider === 'google' ? 'Google' : 'Zoho'} took too long to respond while checking ${phase.toUpperCase()}. Try again in a minute.`,
    };
  }

  return {
    code: 'unreachable',
    message: `We could not connect to ${provider === 'google' ? 'Google' : 'Zoho'} (${phase.toUpperCase()}). Check your email address and try again.`,
  };
}
