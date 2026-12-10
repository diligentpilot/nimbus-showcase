import { describe, it, expect } from 'vitest';
import {
  MAILBOX_HOSTS,
  detectEmailProvider,
  classifyMailboxError,
  redactMailboxSecret,
} from '../src/channels/mailbox-providers.js';

describe('mailbox providers: hosts, MX detection & error mapping', () => {
  it('lists fixed hosts and ports 465/587 + 993 only', () => {
    expect(MAILBOX_HOSTS.google.smtp).toEqual([
      { host: 'smtp.gmail.com', port: 465, secure: true },
      { host: 'smtp.gmail.com', port: 587, secure: false },
    ]);
    expect(MAILBOX_HOSTS.google.imap).toEqual([{ host: 'imap.gmail.com', port: 993, secure: true }]);
    for (const c of [...MAILBOX_HOSTS.zoho.smtp, ...MAILBOX_HOSTS.google.smtp]) {
      expect([465, 587]).toContain(c.port);
    }
    for (const c of [...MAILBOX_HOSTS.zoho.imap, ...MAILBOX_HOSTS.google.imap]) {
      expect(c.port).toBe(993);
      expect(c.secure).toBe(true);
    }
  });

  it('detects Google, Zoho, other, and missing MX records', async () => {
    const g = await detectEmailProvider('founder@acme.com', async () => [
      { exchange: 'ASPMX.L.GOOGLE.COM', priority: 1 },
    ]);
    expect(g.provider).toBe('google');

    const z = await detectEmailProvider('sales@acme.in', async () => [
      { exchange: 'mx.zoho.in', priority: 10 },
    ]);
    expect(z.provider).toBe('zoho');

    const other = await detectEmailProvider('hi@outlook-user.test', async () => [
      { exchange: 'outlook-user-test.mail.protection.outlook.com', priority: 0 },
    ]);
    expect(other.provider).toBe('other');

    const none = await detectEmailProvider('hi@nodomain.test', async () => {
      const err: any = new Error('queryMx ENOTFOUND nodomain.test');
      err.code = 'ENOTFOUND';
      throw err;
    });
    expect(none.provider).toBe('none');
    expect(none.mxHosts).toEqual([]);
  });

  it('maps provider errors to plain English and redacts the app password', () => {
    const pw = 'abcd-efgh-ijkl-mnop';
    const badPw = classifyMailboxError('google', 'smtp', new Error(`535-5.7.8 Username and Password not accepted for ${pw}`), pw);
    expect(badPw.code).toBe('bad_credentials');
    expect(badPw.field).toBe('secret');
    expect(badPw.message).not.toContain(pw);
    expect(badPw.message).not.toContain('535-5.7.8');

    const imapOff = classifyMailboxError('google', 'imap', new Error('IMAP access is disabled for your domain'), pw);
    expect(imapOff.code).toBe('imap_disabled');
    expect(imapOff.message).toMatch(/IMAP/i);

    const zohoFree = classifyMailboxError('zoho', 'imap', new Error('IMAP is not enabled for free plan users'), pw);
    expect(zohoFree.code).toBe('imap_disabled');
    expect(zohoFree.message).toMatch(/Zoho/i);

    const twoFa = classifyMailboxError('google', 'imap', new Error('Application-specific password required'), pw);
    expect(twoFa.code).toBe('app_password_required');
    expect(twoFa.field).toBe('secret');

    const adminBlocked = classifyMailboxError('google', 'smtp', new Error('Less secure apps / app passwords blocked by admin'), pw);
    expect(adminBlocked.code).toBe('admin_blocked');

    expect(redactMailboxSecret(`auth failed ${pw}`, pw)).toBe('auth failed [redacted]');
  });
});
