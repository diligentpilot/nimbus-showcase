import { describe, it, expect, afterEach } from 'vitest';
import { buildApp, type App } from '../src/server.js';

const ENV = {
  DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', APPROVAL_MODE: 'all', TZ: 'Asia/Kolkata',
  LEADS_WEBHOOK_SECRET: 'sec', CONTACT_WINDOW_START: '0', CONTACT_WINDOW_END: '24', PAUSED: 'true',
};
let app: App;
afterEach(async () => { await app?.close(); });

describe('pause switch', () => {
  it('an inbound lead is stored but gets no instant first touch while paused', async () => {
    app = await buildApp(ENV);
    const base = `http://127.0.0.1:${await app.listen(0)}`;
    const r = await fetch(`${base}/webhooks/leads`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-secret': 'sec' },
      body: JSON.stringify({ name: 'Asha', phone: '9876543210', email: 'a@b.in' }),
    });
    expect(r.status).toBe(200);
    await app.settled?.();
    const ev = await app.engine.db.query(`SELECT kind FROM events WHERE kind IN ('call_placed','message_sent','approval_pending','decision')`);
    expect(ev.length).toBe(0);
    const pending = await app.engine.db.query(`SELECT 1 FROM wakeups WHERE status='pending'`);
    expect(pending.length).toBe(1);
  });

  it('approving a draft is refused while paused', async () => {
    app = await buildApp(ENV);
    const base = `http://127.0.0.1:${await app.listen(0)}`;
    const r = await fetch(`${base}/admin/approvals/1/approve`, { method: 'POST', headers: { authorization: 'Bearer adm' } });
    expect(r.status).toBe(409);
  });
});
