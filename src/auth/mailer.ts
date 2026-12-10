import { createHash } from 'node:crypto';
import type { ChannelAdapter, Lead } from '../types.js';
import type { AuthMail, AuthMailer } from './types.js';

/** Never sends. Keeps the last outbound auth mails in memory (tests, local dev) and logs one line each. Links are logged only with AUTH_LOG_EMAIL_LINKS=true. */
export class DryRunMailer implements AuthMailer {
  readonly outbox: (AuthMail & { ts: string })[] = [];
  constructor(private opts: { logLinks?: boolean; cap?: number } = {}) {}
  async send(mail: AuthMail): Promise<void> {
    this.outbox.push({ ...mail, ts: new Date().toISOString() });
    if (this.outbox.length > (this.opts.cap ?? 200)) this.outbox.shift();
    console.log(`[auth-mail] DRY-RUN (not sent) ${mail.kind} to=${mail.to}${this.opts.logLinks && mail.link ? ` link=${mail.link}` : ''}`);
  }
  last(to?: string, kind?: AuthMail['kind']) {
    return [...this.outbox].reverse().find((m) => (!to || m.to === to) && (!kind || m.kind === kind));
  }
}

/**
 * Sends through the app's email channel (EmailingAgents or Resend adapter) using a pseudo-lead. Falls back to the dry-run
 * mailer when the email channel is itself a dry-run/fake adapter or absent, so nothing is ever sent without real keys.
 */
export function createChannelMailer(get: () => { adapter: ChannelAdapter | null; dryRun: boolean }, fallback: DryRunMailer): AuthMailer {
  return {
    async send(mail) {
      const { adapter, dryRun } = get();
      if (!adapter || dryRun || adapter.dryRun) return fallback.send(mail);
      const id = 'auth_' + createHash('sha256').update(mail.to).digest('hex').slice(0, 16);
      const lead: Lead = { id, name: mail.to, company: null, email: mail.to, phone: null, status: 'NEW', attrs: { auth: true }, consent: 'inbound', createdAt: new Date().toISOString() };
      const r = await adapter.send(lead, { subject: mail.subject, body: mail.text });
      if (!r.ok) throw new Error(`auth mail failed: ${r.error}`);
    },
  };
}
