import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { Engine, type EngineDeps } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { MockLLM, type MockScript } from '../src/llm/mock.js';
import type { LLM, LLMRequest } from '../src/llm/types.js';
import { scoped } from '../src/tenancy/scope.js';
import { acceptInbound, processInbound } from '../src/messaging/intake.js';
import { saveSetting, type SettingInput } from '../src/replies/store.js';
import { runReplies } from '../src/replies/run.js';
import { runAgents } from '../src/agents/runner.js';
import { noteLlmUsage } from '../src/credits/context.js';
import { buildApp } from '../src/server.js';

const NOW = new Date('2026-12-07T06:00:00Z'); // Monday 11:30 in India
const say = (o: Record<string, unknown>) => ({ text: JSON.stringify(o) });
const hello = say({ action: 'reply', body: 'Hello! How can we help?' });
const setting = (o: Partial<SettingInput> = {}): SettingInput => ({
  agentId: null, enabled: true, audience: 'everyone', newPeoplePerDay: 200, autonomy: 'acts_alone', instructions: '', channels: ['email', 'whatsapp'], bookingLink: null, ...o,
});

async function setup(script: MockScript[] | MockScript = hello, s: Partial<SettingInput> = {}, extra: Partial<EngineDeps> = {}) {
  const db = await openDb();
  await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_a','A','a'), ('ws_b','B','b') ON CONFLICT (id) DO NOTHING`);
  const llm = new MockLLM(script);
  const clock = { t: NOW };
  const mk = (ws: string, playbook: string) => {
    const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
    const engine = new Engine({ db, workspaceId: ws, adapters, now: () => clock.t, replyModel: llm, playbook, ...extra });
    return { engine, adapters, sdb: scoped(db, ws) };
  };
  const a = mk('ws_a', 'Offer of A: haircut Rs 500'), b = mk('ws_b', 'Offer of B');
  await saveSetting(a.sdb, setting(s), NOW);
  const write = async (t = 'hi', engine = a.engine, channel: 'whatsapp' | 'email' = 'whatsapp') => {
    await acceptInbound(engine, { channel, ...(channel === 'email' ? { email: 'meera@example.com' } : { phone: '+919000000009' }), text: t });
    await processInbound(engine);
  };
  const later = (sec: number) => { clock.t = new Date(clock.t.getTime() + sec * 1000); };
  const run = async (engine = a.engine) => { later(21); return runReplies(engine); };
  const sent = () => (a.adapters.whatsapp as FakeAdapter).sent;
  const handoffs = () => a.sdb.query(`SELECT * FROM handoffs WHERE workspace_id=$WS AND status='open'`);
  const runs = () => a.sdb.query(`SELECT * FROM reply_runs WHERE workspace_id=$WS ORDER BY id`);
  const lead = async () => (await a.sdb.query(`SELECT id FROM leads WHERE workspace_id=$WS`))[0]!.id as string;
  const approvals = () => a.sdb.query(`SELECT * FROM approvals WHERE workspace_id=$WS`);
  return { db, a, b, llm, clock, write, later, run, sent, handoffs, runs, lead, approvals };
}

describe('running replies', () => {
  it('waits for the quiet period, then sends once on its own, even when the server asks approval for everything', async () => {
    const s = await setup(hello, {}, { approval: 'all' });
    await s.write();
    expect(await runReplies(s.a.engine)).toBe(0);
    expect(await s.run()).toBe(1);
    await s.run();
    expect(s.sent()).toHaveLength(1);
    expect(await s.approvals()).toHaveLength(0);
    expect((await s.runs())[0].status).toBe('done');
  });

  it('queues an approval when set to ask first, and approving sends it', async () => {
    const s = await setup(hello, { autonomy: 'asks_first' });
    await s.write(); await s.run();
    expect(s.sent()).toHaveLength(0);
    const [ap] = await s.approvals();
    expect((await s.runs())[0].decision.approvalId).toBe(Number(ap.id));
    await s.a.engine.approve(Number(ap.id));
    expect(s.sent()).toHaveLength(1);
  });

  it('never sends a price it cannot find, and shows the owner the draft', async () => {
    const s = await setup(say({ action: 'reply', body: 'It is Rs 99 today only' }));
    await s.write(); await s.run();
    expect(s.llm.calls).toHaveLength(2);
    expect(s.sent()).toHaveLength(0);
    expect((await s.handoffs())[0].summary).toContain('It is Rs 99 today only');
  });

  it('uses the second answer when it is clean', async () => {
    const s = await setup([say({ action: 'reply', body: 'Rs 99' }), say({ action: 'reply', body: 'Rs 500' })]);
    await s.write(); await s.run();
    expect(s.sent()).toHaveLength(1);
    expect(await s.handoffs()).toHaveLength(0);
  });

  it('asks the owner when it does not know, sending one holding line when acting alone', async () => {
    const ask = say({ action: 'ask_owner', question: 'Do we open Sundays?', holding: 'Let me check and come back to you.' });
    const alone = await setup(ask);
    await alone.write(); await alone.run();
    expect(alone.sent()).toHaveLength(1);
    expect((await alone.handoffs())[0].summary).toContain('Do we open Sundays?');
    const careful = await setup(ask, { autonomy: 'asks_first' });
    await careful.write(); await careful.run();
    expect(careful.sent()).toHaveLength(0);
    expect(await careful.handoffs()).toHaveLength(1);
  });

  it('uses the owner\'s note after they hand the chat back', async () => {
    const s = await setup([say({ action: 'ask_owner', question: 'price?' }), say({ action: 'reply', body: 'It is Rs 750.' })]);
    await s.write(); await s.run();
    await s.a.engine.resolveHandoff(await s.lead(), 'resume', 'say 750');
    await s.run();
    expect(s.sent()).toHaveLength(1);
  });

  it.each(['message', 'handoff'])('sends nothing when a %s arrives while the model is thinking', async (what) => {
    const s = await setup();
    let fired = false;
    s.llm.generate = async () => {
      if (!fired) { fired = true; if (what === 'message') await s.write('wait, one more thing'); else await s.a.engine.openHandoff(await s.lead(), 'owner stepped in'); }
      return { text: hello.text, toolCalls: [] };
    };
    await s.write(); await s.run();
    expect(s.sent()).toHaveLength(0);
    await s.run();
    expect(s.sent()).toHaveLength(what === 'message' ? 1 : 0);
  });

  it('stops at 30 WhatsApp replies in an hour and 6 emails in a day', async () => {
    for (const [channel, limit] of [['whatsapp', 30], ['email', 6]] as const) {
      const s = await setup();
      await s.write('hi', s.a.engine, channel);
      for (let i = 0; i < limit; i++) await s.a.engine.log(await s.lead(), 'message_sent', channel, 'out', { replyRunId: 1000 + i, body: 'x' });
      await s.run();
      expect((s.a.adapters[channel] as FakeAdapter).sent).toHaveLength(0);
      expect(await s.handoffs()).toHaveLength(1);
    }
  });

  it('tries three times when the model fails, then tells the owner', async () => {
    const s = await setup(new Error('model down'));
    await s.write();
    for (let i = 0; i < 4; i++) { await s.run(); s.later(60); }
    expect(s.llm.calls).toHaveLength(3);
    expect((await s.handoffs())[0].reason).toMatch(/could not write a reply/i);
  });

  it('tells the owner when there is no model', async () => {
    const s = await setup(hello, {}, { replyModel: undefined });
    await s.write(); await s.run();
    expect(await s.handoffs()).toHaveLength(1);
  });

  it('sends a claim left behind by a restart only once', async () => {
    const s = await setup();
    await s.write(); await s.run();
    await s.a.sdb.query(`UPDATE reply_runs SET status='running', claimed_at=$1::timestamptz WHERE workspace_id=$WS`, [s.clock.t.toISOString()]);
    s.later(6 * 60);
    await runReplies(s.a.engine);
    expect(s.sent()).toHaveLength(1);
    expect(s.llm.calls).toHaveLength(1);
    expect((await s.runs())[0].status).toBe('done');
  });

  it('does not send twice when two passes start together', async () => {
    const s = await setup();
    await s.write(); s.later(21);
    await Promise.all([runReplies(s.a.engine), runReplies(s.a.engine)]);
    expect(s.sent()).toHaveLength(1);
  });

  it('comes back later when asked to', async () => {
    const s = await setup([say({ action: 'wait', until: '2026-12-08T06:00:00Z', reason: 'tomorrow please' }), hello]);
    await s.write('message me tomorrow'); await s.run();
    await s.run();
    expect(s.sent()).toHaveLength(0);
    s.clock.t = new Date('2026-12-08T06:00:05Z');
    await runReplies(s.a.engine);
    expect(s.sent()).toHaveLength(1);
    expect(s.llm.calls[1]!.messages[0]!.content).toContain('tomorrow please');
  });

  it('holds an agent\'s steps while the chat is active, moves them on wait and ends them on end', async () => {
    const s = await setup([say({ action: 'wait', until: '2026-12-12T06:00:00Z', reason: 'later' }), say({ action: 'end', reason: 'done' })], { agentId: null });
    await s.a.sdb.query(`INSERT INTO agents (workspace_id, id, name, status, channels, schedule) VALUES ($WS,'ag','Ag','running','["WhatsApp"]'::jsonb,'{"days":"every_day","from":"00:00","to":"23:59","tz":"Asia/Kolkata"}'::jsonb)`);
    await s.a.sdb.query(`INSERT INTO agent_steps (workspace_id, agent_id, position, step_id, kind, channel, body) VALUES ($WS,'ag',0,'s0','message','whatsapp','Follow up')`);
    await saveSetting(s.a.sdb, setting({ agentId: 'ag' }), NOW);
    const l = await s.a.engine.createLead({ name: 'Meera', phone: '+919000000009', consent: 'inbound', wakeAt: null });
    await s.a.sdb.query(`INSERT INTO agent_enrollments (workspace_id, agent_id, lead_id, next_run_at, enrolled_at) VALUES ($WS,'ag',$1,$2::timestamptz,$2::timestamptz)`, [l.id, NOW.toISOString()]);
    await s.a.engine.log(l.id, 'message_sent', 'whatsapp', 'out', { agentId: 'ag', body: 'hello' });
    await s.write('not now, next week');
    await runAgents(s.a.engine);
    expect(s.sent()).toHaveLength(0);
    await s.run();
    const enr = async () => (await s.a.sdb.query(`SELECT * FROM agent_enrollments WHERE workspace_id=$WS`))[0]!;
    expect(new Date((await enr()).next_run_at).toISOString()).toBe('2026-12-12T06:00:00.000Z');
    await s.write('actually forget it, thanks'); await s.run();
    expect(await enr()).toMatchObject({ state: 'stopped', stop_reason: 'replied' });
  });

  it('keeps two workspaces\' prompts apart', async () => {
    const s = await setup(hello, { instructions: 'secret of A' });
    await saveSetting(s.b.sdb, setting({ instructions: 'secret of B' }), NOW);
    await s.a.sdb.query(`INSERT INTO memory_items (workspace_id, id, kind, text, origin) VALUES ($WS,'m','fact','fact of A','owner'), ($WS,'u','fact','rumour','unverified')`);
    await s.write('hi', s.b.engine); s.later(21); await runReplies(s.b.engine);
    const prompt = JSON.stringify(s.llm.calls[0]);
    expect(prompt).toContain('secret of B');
    expect(prompt).not.toMatch(/secret of A|fact of A|Offer of A|rumour/);
    await s.write(); await s.run();
    const mine = JSON.stringify(s.llm.calls[1]);
    expect(mine).toContain('fact of A');
    expect(mine).not.toContain('rumour');
  });
});

describe('the scheduler', () => {
  it('answers for a customer workspace with no AI settings of its own, records usage, and does nothing while paused', async () => {
    const calls: LLMRequest[] = [];
    const llm: LLM = { async generate(req) { calls.push(req); noteLlmUsage('gemini-flash-latest', 100, 20); return { text: hello.text, toolCalls: [] }; } };
    const clock = { t: NOW };
    const app = await buildApp({ NODE_ENV: 'test', DATABASE_PATH: 'memory' }, { now: () => clock.t, replyModel: llm });
    await app.engine.db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_c','C','c')`);
    const engine = (await app.runtime.get('ws_c')).engine;
    await saveSetting(engine.sdb, setting(), NOW);
    await acceptInbound(engine, { channel: 'whatsapp', phone: '+919000000009', text: 'hi' });
    await processInbound(engine);
    clock.t = new Date(NOW.getTime() + 30000);
    await app.runtime.setPaused('ws_c', true);
    await app.runtime.tick();
    expect(calls).toHaveLength(0);
    await app.runtime.setPaused('ws_c', false);
    await app.runtime.tick();
    expect(calls).toHaveLength(1);
    expect((await engine.sdb.query(`SELECT 1 FROM events WHERE workspace_id=$WS AND kind='message_sent'`))).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 100));
    expect((await engine.sdb.query(`SELECT 1 FROM usage_events WHERE workspace_id=$WS AND sku='ai.llm'`)).length).toBeGreaterThan(0);
    await app.close();
  });
});

describe('send keys', () => {
  it('does not mistake another run\'s send for its own', async () => {
    const s = await setup();
    await s.write();
    const [r] = await s.runs();
    await s.a.sdb.query(`UPDATE reply_runs SET decision=$1::jsonb WHERE workspace_id=$WS`, [JSON.stringify({ d: { action: 'reply', body: 'stale words' } })]);
    await s.a.sdb.query(`INSERT INTO outbound_messages (workspace_id, send_key, lead_id, channel, state) VALUES ($WS,$1,$2,'whatsapp','sent')`, [`reply:${r.id}0`, await s.lead()]);
    await s.run();
    expect(s.llm.calls).toHaveLength(1);
    expect(s.sent()[0]!.body).not.toBe('stale words');
  });
});
