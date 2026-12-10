import { describe, it, expect } from 'vitest';
import { openDb, type Db } from '../src/db.js';
import { Engine, type EngineDeps } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { scoped, UnscopedQueryError } from '../src/tenancy/scope.js';
import { getSetting, saveSetting, settingFor, settingForNewSender, type SettingInput } from '../src/replies/store.js';
import { replyHold } from '../src/replies/queue.js';

const NOW = new Date('2026-12-07T06:00:00Z'); // 11:30 in India

async function setup(extra: Partial<EngineDeps> = {}) {
  const db = await openDb();
  await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_a','A','a'), ('ws_b','B','b') ON CONFLICT (id) DO NOTHING`);
  const mk = (ws: string) => {
    const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
    const clock = { t: NOW };
    const engine = new Engine({ db, workspaceId: ws, adapters, now: () => clock.t, ...extra });
    return { engine, adapters, clock, sdb: scoped(db, ws) };
  };
  return { db, a: mk('ws_a'), b: mk('ws_b') };
}

async function agent(db: Db, ws: string, id: string) {
  await db.query(`INSERT INTO agents (workspace_id, id, name, template, status, channels) VALUES ($1,$2,$2,'follow_up','running','["email","whatsapp"]'::jsonb)`, [ws, id]);
}

const setting = (o: Partial<SettingInput> = {}): SettingInput => ({
  agentId: null, enabled: true, audience: 'everyone', newPeoplePerDay: 200, autonomy: 'acts_alone', instructions: '', channels: ['email', 'whatsapp'], bookingLink: null, ...o,
});

describe('reply settings', () => {
  it('saves one workspace responder and one per agent, with sending alone and everyone as stored defaults', async () => {
    const { db, a } = await setup();
    const first = await saveSetting(a.sdb, setting({ instructions: 'one' }), NOW);
    const again = await saveSetting(a.sdb, setting({ instructions: 'two' }), NOW);
    expect(again.id).toBe(first.id);
    expect((await getSetting(a.sdb, null))!.instructions).toBe('two');
    await agent(db, 'ws_b', 'raw');
    await db.query(`INSERT INTO reply_settings (workspace_id, id, agent_id) VALUES ('ws_b','raw','raw')`);
    const raw = (await getSetting(scoped(db, 'ws_b'), 'raw'))!;
    expect(raw).toMatchObject({ enabled: false, audience: 'everyone', newPeoplePerDay: 200 });
  });

  it('routes to the last agent on the channel, then the last agent anywhere, then the responder', async () => {
    const { db, a } = await setup();
    await agent(db, 'ws_a', 'ag1'); await agent(db, 'ws_a', 'ag2');
    const lead = await a.engine.createLead({ name: 'Asha', email: 'asha@example.com', phone: '+919000000001', consent: 'inbound', wakeAt: null });
    const s1 = await saveSetting(a.sdb, setting({ agentId: 'ag1' }), NOW);
    const s2 = await saveSetting(a.sdb, setting({ agentId: 'ag2' }), NOW);
    expect(await settingFor(a.sdb, lead.id, 'whatsapp')).toBeNull(); // agents answer only people they contacted
    const front = await saveSetting(a.sdb, setting(), NOW);
    expect((await settingFor(a.sdb, lead.id, 'whatsapp'))!.id).toBe(front.id); // (3)
    await a.engine.log(lead.id, 'message_sent', 'email', 'out', { agentId: 'ag1' });
    expect((await settingFor(a.sdb, lead.id, 'whatsapp'))!.id).toBe(s1.id); // (2)
    await a.engine.log(lead.id, 'message_sent', 'whatsapp', 'out', { agentId: 'ag2' });
    await a.engine.log(lead.id, 'message_sent', 'email', 'out', { agentId: 'ag1' });
    expect((await settingFor(a.sdb, lead.id, 'whatsapp'))!.id).toBe(s2.id); // (1)
    expect(await settingFor(a.sdb, lead.id, 'voice')).toBeNull();
  });

  it('skips disabled and wrong-channel settings', async () => {
    const { db, a } = await setup();
    await agent(db, 'ws_a', 'ag1');
    const lead = await a.engine.createLead({ name: 'Asha', phone: '+919000000001', wakeAt: null });
    await a.engine.log(lead.id, 'message_sent', 'whatsapp', 'out', { agentId: 'ag1' });
    await saveSetting(a.sdb, setting({ agentId: 'ag1', enabled: false }), NOW);
    await saveSetting(a.sdb, setting({ channels: ['email'] }), NOW);
    expect(await settingFor(a.sdb, lead.id, 'whatsapp')).toBeNull();
    expect(await settingForNewSender(a.sdb, 'whatsapp')).toBeNull();
    expect(await settingForNewSender(a.sdb, 'email')).not.toBeNull();
  });

  it('limits by audience only when asked', async () => {
    const { a } = await setup();
    const listed = await a.engine.createLead({ name: 'Listed', phone: '+919000000001', wakeAt: null });
    const wrote = await a.engine.createLead({ name: 'Wrote', phone: '+919000000003', consent: 'inbound', wakeAt: null, attrs: { source: 'wrote_in' } });
    await saveSetting(a.sdb, setting({ audience: 'contacts' }), NOW);
    expect(await settingFor(a.sdb, listed.id, 'whatsapp')).not.toBeNull();
    expect(await settingFor(a.sdb, wrote.id, 'whatsapp')).toBeNull();
    expect(await settingForNewSender(a.sdb, 'whatsapp')).toBeNull();
    await saveSetting(a.sdb, setting({ audience: 'campaigns' }), NOW);
    expect(await settingFor(a.sdb, listed.id, 'whatsapp')).toBeNull();
    await a.engine.log(listed.id, 'message_sent', 'whatsapp', 'out', { replyRunId: 1 });
    expect(await settingFor(a.sdb, listed.id, 'whatsapp')).toBeNull(); // our own replies do not make a campaign person
    await a.engine.log(listed.id, 'message_sent', 'whatsapp', 'out', {});
    expect(await settingFor(a.sdb, listed.id, 'whatsapp')).not.toBeNull();
  });

  it('keeps workspaces apart, drops a deleted agent\'s setting and refuses unscoped reads', async () => {
    const { db, a, b } = await setup();
    await agent(db, 'ws_a', 'same'); await agent(db, 'ws_b', 'same');
    await saveSetting(a.sdb, setting({ agentId: 'same', instructions: 'for A' }), NOW);
    expect(await getSetting(b.sdb, 'same')).toBeNull();
    await saveSetting(b.sdb, setting({ agentId: 'same', instructions: 'for B' }), NOW);
    expect((await getSetting(a.sdb, 'same'))!.instructions).toBe('for A');
    await db.query(`DELETE FROM agents WHERE workspace_id='ws_a' AND id='same'`);
    expect(await getSetting(a.sdb, 'same')).toBeNull();
    expect(await getSetting(b.sdb, 'same')).not.toBeNull();
    await expect(a.sdb.query(`SELECT * FROM reply_settings`)).rejects.toThrow(UnscopedQueryError);
    await expect(a.sdb.query(`SELECT * FROM reply_runs`)).rejects.toThrow(UnscopedQueryError);
  });
});

const runsOf = async (sdb: ReturnType<typeof scoped>, leadId: string) =>
  sdb.query(`SELECT * FROM reply_runs WHERE workspace_id=$WS AND lead_id=$1 ORDER BY id`, [leadId]);
const wakesOf = async (sdb: ReturnType<typeof scoped>, leadId: string) =>
  sdb.query(`SELECT * FROM wakeups WHERE workspace_id=$WS AND lead_id=$1 AND status='pending'`, [leadId]);

async function covered(autonomy: 'asks_first' | 'acts_alone' = 'acts_alone') {
  const s = await setup();
  await saveSetting(s.a.sdb, setting({ autonomy }), NOW);
  const lead = await s.a.engine.createLead({ name: 'Asha', phone: '+919000000001', consent: 'inbound' });
  const say = (text: string) => s.a.engine.handleInbound({ leadId: lead.id, channel: 'whatsapp', text });
  return { ...s, lead, say };
}

describe('queueing a reply', () => {
  it('queues one run after a quiet period and leaves no wake-up', async () => {
    const { a, lead, say } = await covered();
    await say('what do you charge?');
    a.clock.t = new Date(NOW.getTime() + 5000); await say('for ten people');
    a.clock.t = new Date(NOW.getTime() + 10000); await say('in Pune');
    const runs = await runsOf(a.sdb, lead.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('pending');
    expect(new Date(runs[0].due_at).getTime()).toBe(NOW.getTime() + 30000);
    expect(await wakesOf(a.sdb, lead.id)).toHaveLength(0);
    expect(await replyHold(a.engine, lead.id)).toBe(true);
  });

  it('queues nothing for a stop, and adds nothing when the same message is processed again', async () => {
    const { a, lead, say } = await covered();
    await a.engine.handleInbound({ leadId: lead.id, channel: 'whatsapp', text: 'hello', meta: { intakeKey: 'k1' } });
    await a.sdb.query(`UPDATE reply_runs SET status='done' WHERE workspace_id=$WS`);
    await a.engine.handleInbound({ leadId: lead.id, channel: 'whatsapp', text: 'hello', meta: { intakeKey: 'k1' } });
    expect(await runsOf(a.sdb, lead.id)).toHaveLength(1);
    await say('stop');
    expect((await runsOf(a.sdb, lead.id)).filter((r: any) => r.status === 'pending')).toHaveLength(0);
    expect((await a.engine.getLead(lead.id))!.status).toBe('DNC');
  });

  it('withdraws a draft that is waiting for approval when the person writes again', async () => {
    const { a, lead, say } = await covered('asks_first');
    await say('hello');
    const [ap] = await a.sdb.query(`INSERT INTO approvals (workspace_id, lead_id, action, draft) VALUES ($WS,$1,'{}'::jsonb,'{}'::jsonb) RETURNING id`, [lead.id]);
    await a.sdb.query(`UPDATE reply_runs SET status='done', decision=$1::jsonb WHERE workspace_id=$WS`, [JSON.stringify({ approvalId: Number(ap.id) })]);
    await say('actually, never mind the price, when are you open?');
    expect((await a.sdb.query(`SELECT status FROM approvals WHERE workspace_id=$WS AND id=$1`, [ap.id]))[0].status).toBe('rejected');
  });

  it('leaves an uncovered person as today', async () => {
    const { a } = await setup();
    const lead = await a.engine.createLead({ name: 'Asha', phone: '+919000000001', wakeAt: null });
    await a.engine.handleInbound({ leadId: lead.id, channel: 'whatsapp', text: 'hello' });
    expect(await runsOf(a.sdb, lead.id)).toHaveLength(0);
    expect(await wakesOf(a.sdb, lead.id)).toHaveLength(1);
    expect(await replyHold(a.engine, lead.id)).toBe(false);
  });

  it('reopens a closed person who writes again', async () => {
    const { a, lead, say } = await covered();
    await a.sdb.query(`UPDATE leads SET status='COMPLETED' WHERE workspace_id=$WS AND id=$1`, [lead.id]);
    await say('hi, one more question');
    expect((await a.engine.getLead(lead.id))!.status).toBe('ACTIVE');
    expect(await runsOf(a.sdb, lead.id)).toHaveLength(1);
  });

  it('stays quiet while waiting on the owner and answers again when they hand it back, with their note', async () => {
    const { a, lead, say } = await covered();
    await a.engine.openHandoff(lead.id, 'question', 'price?');
    await say('are you there?');
    expect(await runsOf(a.sdb, lead.id)).toHaveLength(0);
    await a.engine.resolveHandoff(lead.id, 'resume', 'tell them 500');
    const runs = await runsOf(a.sdb, lead.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].decision.ownerNote).toBe('tell them 500');
    expect(new Date(runs[0].due_at).getTime()).toBe(NOW.getTime());
    expect(await wakesOf(a.sdb, lead.id)).toHaveLength(0);
  });
});

describe('messages from before replies were switched on', () => {
  it('are left to behave as before: no hold, no dropped wake-up', async () => {
    const { a } = await setup();
    const lead = await a.engine.createLead({ name: 'Asha', phone: '+919000000001', wakeAt: null });
    await a.engine.handleInbound({ leadId: lead.id, channel: 'whatsapp', text: 'hello' });
    await saveSetting(a.sdb, setting(), NOW);
    expect(await replyHold(a.engine, lead.id)).toBe(false);
  });
});
