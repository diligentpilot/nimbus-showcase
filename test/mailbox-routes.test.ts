import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { buildWorld, type Tenant, type World } from './helpers-isolation.js';
import { saveSetting } from '../src/replies/store.js';
import { scoped } from '../src/tenancy/scope.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let w: World; let A: Tenant; let B: Tenant;
const P = (p = '', ws = () => A.wsId) => `/api/v1/workspaces/${ws()}/channels${p}`;
const call = async (m: string, p: string, who: any, body?: unknown, ws = () => A.wsId) => {
  const r = await w.call(m, P(p, ws), who, body);
  const t = await r.text();
  return { status: r.status, text: t, body: t ? JSON.parse(t) : null };
};

const APP_PW = 'abcd-efgh-ijkl-mnop';

beforeAll(async () => {
  w = await buildWorld({
    env: { PUBLIC_URL: 'https://app.nimbus.test', AUTH_COOKIE_SECURE: 'false', UNSUBSCRIBE_SECRET: 'test-unsub-secret' },
    app: {
      mailbox: {
        resolveMx: async (domain) => {
          if (domain === 'gmail-co.test') return [{ exchange: 'aspmx.l.google.com', priority: 1 }];
          if (domain === 'zoho-demo.example.com') return [{ exchange: 'mx.zoho.in', priority: 10 }];
          return [];
        },
        smtpTransportFactory: (opts) => ({
          verify: async () => {
            if (opts.auth && (opts.auth as any).pass !== APP_PW) {
              throw Object.assign(new Error('535 Authentication failed'), { responseCode: 535 });
            }
            if (opts.host === 'smtppro.zoho.com') throw new Error('wrong region');
            return true;
          },
          sendMail: async () => ({ messageId: '<test@ok>' }),
          close: () => {},
        }),
        imapFactory: (opts) => {
          const client: any = {
            mailbox: false,
            async connect() {
              if (opts.host === 'imappro.zoho.com') throw new Error('wrong region');
            },
            async logout() {},
            close() {},
            async list() { return [{ path: 'INBOX', specialUse: '\\Inbox' }]; },
            async getMailboxLock() {
              client.mailbox = { uidValidity: 555n, uidNext: 42, exists: 41 };
              return { release() {} };
            },
            async search() { return []; },
            async *fetch() {},
          };
          return client;
        },
      },
    },
  });
  A = w.A;
  B = w.B;
});
afterAll(async () => { await w?.close(); });

describe('mailbox connect, detect, test, disconnect & isolation routes', () => {
  it('detects MX provider for Google, Zoho, and missing MX', async () => {
    const g = await call('GET', '/email/detect?email=founder@gmail-co.test', A.users.admin);
    expect(g.status).toBe(200);
    expect(g.body.provider).toBe('google');

    const z = await call('GET', '/email/detect?email=sales@zoho-demo.example.com', A.users.admin);
    expect(z.status).toBe(200);
    expect(z.body.provider).toBe('zoho');

    const none = await call('GET', '/email/detect?email=hi@none.test', A.users.admin);
    expect(none.status).toBe(200);
    expect(none.body.provider).toBe('none');
  });

  it('rejects wrong password without leaking it, then connects Zoho (probing candidates), warns on responder, tests & disconnects', async () => {
    const bad = await call('PUT', '/email', A.users.admin, {
      provider: 'google',
      fromEmail: 'owner@gmail-co.test',
      fromName: 'Owner',
      secret: 'wrong-pass-9999',
    });
    expect(bad.status).toBe(400);
    expect(bad.text).not.toContain('wrong-pass-9999');
    expect(bad.text).not.toContain('535');

    // Enable an "everyone" responder to verify responderWarnsAll
    await saveSetting(scoped(w.app.db, A.wsId), {
      agentId: null,
      enabled: true,
      audience: 'everyone',
      newPeoplePerDay: 50,
      autonomy: 'acts_alone',
      instructions: 'Help',
      channels: ['email'],
      bookingLink: null,
    }, new Date());

    const good = await call('PUT', '/email', A.users.admin, {
      provider: 'zoho',
      fromEmail: 'sales@zoho-demo.example.com',
      fromName: 'Acme Sales',
      secret: APP_PW,
    });
    expect(good.status).toBe(200);
    expect(good.text).not.toContain(APP_PW);
    expect(good.body.email).toMatchObject({
      connected: true,
      status: 'connected',
      provider: 'zoho',
      fromEmail: 'sales@zoho-demo.example.com',
      fromName: 'Acme Sales',
      secretSaved: true,
      responderWarnsAll: true,
    });

    // Cursor initialized to tip (uidNext - 1 = 41) so no old mail is imported
    const row = (await scoped(w.app.db, A.wsId).query<any>(`SELECT uid_validity, last_uid FROM mailbox_connections WHERE workspace_id=$WS`))[0];
    expect(Number(row.uid_validity)).toBe(555);
    expect(Number(row.last_uid)).toBe(41);

    // Audit log never contains the password
    const audits = await w.app.db.query<any>(`SELECT meta::text AS m FROM audit_log WHERE workspace_id=$1`, [A.wsId]);
    for (const a of audits) expect(a.m).not.toContain(APP_PW);

    // Test send works
    const testSend = await call('POST', '/email/test', A.users.admin, { to: 'qa@example.test' });
    expect(testSend.status).toBe(200);

    // Workspace B is untouched and cannot see A's mailbox
    const bState = await call('GET', '', B.users.admin, undefined, () => B.wsId);
    expect(bState.status).toBe(200);
    expect(bState.body.email.connected).toBe(false);
    expect(bState.text).not.toContain('sales@zoho-demo.example.com');
    expect(bState.text).not.toContain(APP_PW);

    // Disconnect clears password and connection row
    const del = await call('DELETE', '/email', A.users.admin);
    expect(del.status).toBe(200);
    expect(del.body.email.connected).toBe(false);
    const afterRows = await scoped(w.app.db, A.wsId).query(`SELECT * FROM mailbox_connections WHERE workspace_id=$WS`);
    expect(afterRows).toHaveLength(0);
  });
});
