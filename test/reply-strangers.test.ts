import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { scoped } from '../src/tenancy/scope.js';
import { acceptInbound, processInbound, type InboundMessage } from '../src/messaging/intake.js';
import { isMachineSender } from '../src/replies/strangers.js';
import { saveSetting, type SettingInput } from '../src/replies/store.js';
import { parseEmailInbound } from '../src/channels/email.js';
import { createBaileysAdapter } from '../src/channels/baileys.js';

const NOW = new Date('2026-12-07T06:00:00Z');
const setting = (o: Partial<SettingInput> = {}): SettingInput => ({
  agentId: null, enabled: true, audience: 'everyone', newPeoplePerDay: 200, autonomy: 'acts_alone', instructions: '', channels: ['email', 'whatsapp'], bookingLink: null, ...o,
});

async function setup(s: Partial<SettingInput> | null = {}) {
  const db = await openDb();
  await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_a','A','a'), ('ws_b','B','b') ON CONFLICT (id) DO NOTHING`);
  const notes: string[] = [];
  const mk = (ws: string) => {
    const clock = { t: NOW };
    const engine = new Engine({ db, workspaceId: ws, adapters: { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp') }, now: () => clock.t, notify: (t) => { notes.push(t); } });
    return { engine, clock, sdb: scoped(db, ws) };
  };
  const a = mk('ws_a'), b = mk('ws_b');
  if (s) await saveSetting(a.sdb, setting(s), NOW);
  const send = async (m: Partial<InboundMessage> = {}) => {
    const r = await acceptInbound(a.engine, { channel: 'whatsapp', phone: '+919000000009', text: 'Hi, what do you sell?', ...m });
    await processInbound(a.engine);
    return r;
  };
  const leads = () => a.sdb.query(`SELECT * FROM leads WHERE workspace_id=$WS ORDER BY created_at, id`);
  const count = async (t: 'reply_runs' | 'wakeups' | 'handoffs') => (await a.sdb.query(`SELECT * FROM ${t} WHERE workspace_id=$WS`)).length;
  return { db, a, b, send, leads, count, notes };
}

describe('someone who is not on the list writes', () => {
  it('becomes one contact with one queued reply and no outreach', async () => {
    const s = await setup();
    await s.send({ name: 'Meera  S' });
    await s.send({ text: 'and where are you?' });
    const leads = await s.leads();
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ name: 'Meera S', consent: 'inbound', phone: '+919000000009' });
    expect(leads[0].attrs.source).toBe('wrote_in');
    expect(leads[0].attrs.inbound).toBeUndefined();
    expect(await s.count('reply_runs')).toBe(1);
    expect(await s.count('wakeups')).toBe(0);
    expect(await s.a.engine.runDueWakeups()).toBe(0);
    expect(await s.b.sdb.query(`SELECT 1 FROM leads WHERE workspace_id=$WS`)).toHaveLength(0);
  });

  it('adds nothing for a redelivered first message', async () => {
    const s = await setup();
    await s.send({ providerMessageId: 'm1' });
    expect((await s.send({ providerMessageId: 'm1' })).status).toBe('duplicate');
    expect(await s.leads()).toHaveLength(1);
    expect(await s.count('reply_runs')).toBe(1);
  });

  it.each([[null], [{ audience: 'contacts' as const }], [{ audience: 'campaigns' as const }], [{ enabled: false }]])('is left as today with setting %j', async (o) => {
    const s = await setup(o);
    expect((await s.send()).status).toBe('unknown_sender');
    expect(await s.leads()).toHaveLength(0);
  });

  it('is never added when asking to stop, already suppressed, or automated mail', async () => {
    const s = await setup();
    await s.send({ text: 'stop messaging me' });
    await s.send({ text: 'hello again' }); // suppressed by the stop above
    await s.send({ channel: 'email', phone: undefined, email: 'no-reply@shop.example.com', text: 'Your receipt' });
    await s.send({ channel: 'email', phone: undefined, email: 'news@shop.example.com', text: 'Weekly offers', headers: { 'list-unsubscribe': '<mailto:x@example.com>' } });
    expect(await s.leads()).toHaveLength(0);
  });

  it('admits a real person whose words sound automatic', async () => {
    const s = await setup();
    await s.send({ channel: 'email', phone: undefined, email: 'ravi@example.com', subject: 'Re: quote', text: 'I am out of office next week, can you do Friday? Please send notifications to me.' });
    expect(await s.leads()).toHaveLength(1);
    expect(await s.count('reply_runs')).toBe(1);
  });

  it('over the daily limit is saved but not answered, and the owner hears once', async () => {
    const s = await setup({ newPeoplePerDay: 1 });
    await s.send({ phone: '+919000000011' });
    await s.send({ phone: '+919000000012' });
    await s.send({ phone: '+919000000013' });
    await s.send({ phone: '+919000000012', text: 'anyone there?' });
    expect(await s.leads()).toHaveLength(3);
    expect(await s.count('reply_runs')).toBe(1);
    expect(await s.count('handoffs')).toBe(0);
    expect(await s.count('wakeups')).toBe(0);
    expect(s.notes.filter((n) => /new people/i.test(n))).toHaveLength(1);
    s.a.clock.t = new Date(NOW.getTime() + 25 * 3600 * 1000);
    await s.send({ phone: '+919000000012', text: 'hello?' });
    expect(await s.count('reply_runs')).toBe(2);
  });

  it('is handed to the owner, not the strategist, once no responder covers them', async () => {
    const s = await setup();
    await s.send();
    await s.a.sdb.query(`UPDATE agents SET status='paused' WHERE workspace_id=$WS`);
    await s.a.sdb.query(`UPDATE reply_runs SET status='done' WHERE workspace_id=$WS`);
    await s.send({ text: 'still there?' });
    expect(await s.count('handoffs')).toBe(1);
    expect(await s.count('wakeups')).toBe(0);
  });
});

describe('telling machines from people', () => {
  const mail = (email: string, o: Partial<InboundMessage> = {}): InboundMessage => ({ channel: 'email', email, text: 'x', ...o });
  it.each(['noreply@example.com', 'No-Reply@example.com', 'do-not-reply@example.com', 'mailer-daemon@example.com', 'postmaster@example.com', 'notifications@example.com', 'bounces+123@example.com'])('%s is a machine', (e) => {
    expect(isMachineSender(mail(e))).toBe(true);
  });
  it.each(['ravi@example.com', 'noreplyfan@example.com', 'bouncehouse@example.com', 'reply@example.com'])('%s is a person', (e) => {
    expect(isMachineSender(mail(e))).toBe(false);
  });
  it('reads mail headers when the provider sends them', () => {
    expect(isMachineSender(mail('a@example.com', { headers: { 'auto-submitted': 'auto-replied' } }))).toBe(true);
    expect(isMachineSender(mail('a@example.com', { headers: { precedence: 'bulk' } }))).toBe(true);
    expect(isMachineSender(mail('a@example.com', { headers: { 'list-id': '<x.example.com>' } }))).toBe(true);
    expect(isMachineSender(mail('a@example.com', { headers: { 'auto-submitted': 'no' } }))).toBe(false);
    const [parsed] = parseEmailInbound(JSON.stringify({ from: 'a@example.com', text: 'hi', Headers: [{ Name: 'Precedence', Value: 'bulk' }] }), {}, {} as NodeJS.ProcessEnv);
    expect(parsed!.headers).toEqual({ precedence: 'bulk' });
  });
});

describe('linked phone', () => {
  it('passes the sender\'s display name and still ignores groups', async () => {
    const got: unknown[] = [];
    let emit!: (m: any) => void;
    const adapter = createBaileysAdapter({} as NodeJS.ProcessEnv, {
      onInbound: async (m) => { got.push(m); },
      connect: async (_dir, ev) => { emit = ev.onMessage; return { lookup: async () => null, sendText: async () => ({}), resolveLid: async () => null, end: () => {} }; },
    });
    await adapter.start();
    emit({ jid: '919000000009@s.whatsapp.net', fromMe: false, text: 'hi', name: 'Meera' });
    emit({ jid: '12345@g.us', fromMe: false, text: 'hi all', name: 'Meera' });
    await new Promise((r) => setTimeout(r, 20));
    expect(got).toEqual([{ phone: '+919000000009', text: 'hi', name: 'Meera' }]);
    await adapter.stop?.();
  });
});
