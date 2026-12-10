import { describe, it, expect } from 'vitest';
import { createMailboxSmtpAdapter, type SmtpTransportFactory } from '../src/channels/mailbox-smtp.js';
import type { Lead } from '../src/types.js';

const lead: Lead = {
  id: 'ld_1',
  name: 'Asha',
  company: 'Acme',
  email: 'asha@customer.test',
  phone: null,
  status: 'ACTIVE',
  attrs: {},
  consent: 'existing_contact',
  createdAt: '2026-12-05T10:00:00Z',
};

const baseEnv = {
  EMAIL_PROVIDER: 'google',
  MAILBOX_EMAIL: 'owner@acme.test',
  MAILBOX_FROM_NAME: 'Acme Sales',
  MAILBOX_PASSWORD: 'app-password-secret',
  MAILBOX_SMTP_HOST: 'smtp.gmail.com',
  MAILBOX_SMTP_PORT: '465',
  PUBLIC_URL: 'https://app.nimbus.test',
  UNSUBSCRIBE_SECRET: 'unsub-secret-key',
  UNSUBSCRIBE_WORKSPACE: 'ws_1',
};

describe('mailbox SMTP adapter', () => {
  it('sends with unsubscribe headers, In-Reply-To and References, and enforces timeouts', async () => {
    const sent: any[] = [];
    let capturedOpts: any;
    const transportFactory: SmtpTransportFactory = (opts) => {
      capturedOpts = opts;
      return {
        verify: async () => true,
        sendMail: async (mail: any) => {
          sent.push(mail);
          return { messageId: '<sent-1@acme.test>', accepted: ['asha@customer.test'], rejected: [] };
        },
        close: () => {},
      };
    };

    const adapter = createMailboxSmtpAdapter(baseEnv, {
      transportFactory,
      getLastInbound: async () => ({ messageId: '<in-1@customer.test>', references: '<root@acme.test> <in-1@customer.test>' }),
    });
    expect(adapter).not.toBeNull();
    const res = await adapter!.send(lead, { subject: 'Follow up', body: 'Hello Asha' });
    expect(res).toEqual({ ok: true, externalId: '<sent-1@acme.test>' });

    expect(capturedOpts).toMatchObject({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      tls: { rejectUnauthorized: true },
    });
    expect(capturedOpts.connectionTimeout).toBeGreaterThan(0);
    expect(capturedOpts.greetingTimeout).toBeGreaterThan(0);
    expect(capturedOpts.socketTimeout).toBeGreaterThan(0);

    expect(sent).toHaveLength(1);
    expect(sent[0].from).toBe('Acme Sales <owner@acme.test>');
    expect(sent[0].to).toBe('asha@customer.test');
    expect(sent[0].headers['List-Unsubscribe']).toMatch(/^<https:\/\/app\.nimbus\.test\/unsubscribe\?/);
    expect(sent[0].headers['List-Unsubscribe']).toContain('w=ws_1');
    expect(sent[0].headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(sent[0].inReplyTo).toBe('<in-1@customer.test>');
    expect(sent[0].references).toBe('<root@acme.test> <in-1@customer.test>');
  });

  it('reports uncertain: true on timeout or socket drop and redacts the password', async () => {
    const transportFactory: SmtpTransportFactory = () => ({
      verify: async () => true,
      sendMail: async () => {
        const err: any = new Error(`Socket timeout while sending with ${baseEnv.MAILBOX_PASSWORD}`);
        err.code = 'ETIMEDOUT';
        throw err;
      },
      close: () => {},
    });

    const adapter = createMailboxSmtpAdapter(baseEnv, { transportFactory, sendTimeoutMs: 500 });
    const res = await adapter!.send(lead, { subject: 'Hi', body: 'Body' });
    expect(res.ok).toBe(false);
    expect(res.uncertain).toBe(true);
    expect(res.error).not.toContain(baseEnv.MAILBOX_PASSWORD);
  });

  it('enforces send timeout even if transport hangs', async () => {
    const transportFactory: SmtpTransportFactory = () => ({
      verify: async () => true,
      sendMail: () => new Promise(() => {}),
      close: () => {},
    });

    const adapter = createMailboxSmtpAdapter(baseEnv, { transportFactory, sendTimeoutMs: 50 });
    const res = await adapter!.send(lead, { subject: 'Hi', body: 'Body' });
    expect(res.ok).toBe(false);
    expect(res.uncertain).toBe(true);
    expect(res.error).toMatch(/timed out/i);
  });

  it('marks permanent 5xx recipient refusals as recipientRefused without uncertain', async () => {
    const transportFactory: SmtpTransportFactory = () => ({
      verify: async () => true,
      sendMail: async () => {
        const err: any = new Error('550 5.1.1 User unknown');
        err.responseCode = 550;
        throw err;
      },
      close: () => {},
    });

    const adapter = createMailboxSmtpAdapter(baseEnv, { transportFactory });
    const res = await adapter!.send(lead, { subject: 'Hi', body: 'Body' });
    expect(res.ok).toBe(false);
    expect(res.uncertain).toBeUndefined();
    expect(res.recipientRefused).toBe(true);
  });
});
