/** Unit 3.2: the agent step runner end to end on the real engine (PGlite, fake adapters, fake clock, no network). */
import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { runAgents } from '../src/agents/runner.js';
import { DEFAULT_SCHEDULE, normalizeSteps, type StepInput, type StopRules, type Autonomy, type WebChannel } from '../src/agents/model.js';
import { insertAgent, saveAgent, getAgent } from '../src/agents/store.js';
import type { Writer } from '../src/types.js';

const T0 = new Date('2026-11-02T05:00:00Z').getTime(); // Mon 10:30 IST, inside the agent window (10-18) and the policy window (9-21)
const H = 3600 * 1000; const D = 24 * H;

const OUTREACH: StepInput[] = [
  { text: 'Send a WhatsApp intro to {{first_name}} at {{company}}', kind: 'whatsapp' },
  { text: 'If no reply in 2 days, send an email', kind: 'email', timing: '2 days' },
];

async function setup(o: { autonomy?: Autonomy; steps?: StepInput[]; stop?: Partial<StopRules>; budget?: number; status?: 'running' | 'paused' | 'draft'; channels?: WebChannel[]; writer?: Writer; approval?: 'all' | 'off'; template?: 'lead_outreach' | 'follow_up' } = {}) {
  const db = await openDb();
  let clock = T0;
  const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
  const engine = new Engine({ db, adapters, now: () => new Date(clock), approval: o.approval ?? 'off', ...(o.writer ? { writer: o.writer } : {}) });
  const st = normalizeSteps(o.steps ?? OUTREACH);
  if (!st.ok) throw new Error(st.error);
  await insertAgent(engine.sdb, {
    id: 'ag1', name: 'Lead Outreach', template: o.template ?? 'lead_outreach', status: o.status ?? 'running', autonomy: o.autonomy ?? 'acts_alone', goal: 'Book meetings',
    schedule: DEFAULT_SCHEDULE, channels: o.channels ?? ['whatsapp', 'email', 'call'], allowedTools: [], stopRules: { booked: true, optedOut: true, replied: false, ...o.stop }, budgetInr: o.budget ?? 500,
  }, st.steps, new Date(clock));
  const lead = async (name = 'Asha Rao', n = 1) => engine.createLead({ name, company: 'Acme', email: `a${n}@acme.in`, phone: `+91987654321${n}`, consent: 'existing_contact' });
  const enr = async (leadId: string) => (await db.query<any>(`SELECT * FROM agent_enrollments WHERE lead_id=$1`, [leadId]))[0];
  return { db, engine, adapters, lead, enr, run: () => runAgents(engine), at: (t: number) => (clock = t), advance: (ms: number) => (clock += ms), now: () => clock };
}

describe('agent step runner', () => {
  it('enrolls a new lead, sends step 1 (dry-run), waits, sends step 2, then finishes', async () => {
    const s = await setup();
    const l = await s.lead();
    const r1 = await s.run();
    expect(r1).toMatchObject({ enrolled: 1, ran: 1 });
    expect(s.adapters.whatsapp.sent).toHaveLength(1);
    expect(s.adapters.whatsapp.sent[0]!.body).toContain('Asha'); // {{first_name}} rendered
    expect(s.adapters.whatsapp.sent[0]!.body).toContain('Acme');
    expect(s.adapters.whatsapp.sent[0]!.body).toMatch(/STOP/); // first touch carries the opt-out line
    const attrs = (await s.engine.getLead(l.id))!.attrs;
    expect(attrs).toMatchObject({ agent_id: 'ag1', agent_name: 'Lead Outreach' });
    let e = await s.enr(l.id);
    expect(e).toMatchObject({ state: 'active', current_step: 1 });
    expect(new Date(e.next_run_at).getTime()).toBe(T0 + 2 * D);
    // the sent message is stamped with the agent and the step, in the same event the people/activity endpoints read
    const ev = (await s.db.query<any>(`SELECT payload, channel FROM events WHERE lead_id=$1 AND kind='message_sent'`, [l.id]))[0];
    expect(ev.payload).toMatchObject({ tag: 'agent:ag1', agentId: 'ag1', agentName: 'Lead Outreach', step: 0, dryRun: true });

    s.advance(1 * D); // not due yet
    expect((await s.run()).ran).toBe(0);
    expect(s.adapters.email.sent).toHaveLength(0);
    s.advance(1 * D + 10 * 60_000); // due; now inside the window
    expect((await s.run()).ran).toBe(1);
    expect(s.adapters.email.sent).toHaveLength(1);
    expect(s.adapters.email.sent[0]!.subject).toBeTruthy();
    e = await s.enr(l.id);
    expect(e).toMatchObject({ state: 'done', stop_reason: null, next_run_at: null });
    expect((await s.run()).ran).toBe(0);
    // the legacy strategist never touches an agent's lead
    s.advance(5 * D);
    await s.engine.scheduleWake(l.id, new Date(s.now()), 'test');
    await s.engine.runDueWakeups();
    expect(s.adapters.whatsapp.sent.length + s.adapters.email.sent.length + s.adapters.voice.sent.length).toBe(2);
  });

  it('stops on a reply when the agent has that rule, and sends nothing more', async () => {
    const s = await setup({ stop: { replied: true } });
    const l = await s.lead();
    await s.run();
    await s.engine.handleInbound({ leadId: l.id, channel: 'whatsapp', text: 'Interested, tell me more' });
    s.advance(2 * D + 20 * 60_000);
    const r = await s.run();
    expect(r.stopped).toBe(1);
    expect(await s.enr(l.id)).toMatchObject({ state: 'stopped', stop_reason: 'replied' });
    expect(s.adapters.email.sent).toHaveLength(0);
    expect(s.adapters.whatsapp.sent).toHaveLength(1);
  });

  it('keeps going after a reply when the agent does not stop on replies', async () => {
    const s = await setup({ stop: { replied: false } });
    const l = await s.lead();
    await s.run();
    await s.engine.handleInbound({ leadId: l.id, channel: 'whatsapp', text: 'Interested, tell me more' });
    s.advance(2 * D + 20 * 60_000);
    await s.run();
    expect(s.adapters.email.sent).toHaveLength(1);
    expect((await s.enr(l.id)).state).toBe('done');
  });

  it('stops on opt-out (always) and on a booking (when the rule is on)', async () => {
    const s = await setup();
    const a = await s.lead('Asha', 1); const b = await s.lead('Bina', 2);
    await s.run();
    await s.engine.handleInbound({ leadId: a.id, channel: 'whatsapp', text: 'please stop messaging me' });
    await s.engine.markBooked(b.id, '2026-11-10T10:00:00Z', 'test');
    s.advance(2 * D + 20 * 60_000);
    const r = await s.run();
    expect(r.stopped).toBe(2);
    expect(await s.enr(a.id)).toMatchObject({ state: 'stopped', stop_reason: 'opted_out' });
    expect(await s.enr(b.id)).toMatchObject({ state: 'stopped', stop_reason: 'booked' });
    expect(s.adapters.email.sent).toHaveLength(0);
  });

  it('a suppressed address is never contacted even if the lead looks fine', async () => {
    const s = await setup();
    const a = await s.lead('Asha', 1);
    await s.run();
    await s.engine.suppress('a1@acme.in', 'email', 'complaint');
    s.advance(2 * D + 20 * 60_000);
    await s.run();
    expect(await s.enr(a.id)).toMatchObject({ state: 'stopped', stop_reason: 'opted_out' });
    expect(s.adapters.email.sent).toHaveLength(0);
  });

  it('respects the daily budget: the rest waits until tomorrow, then continues', async () => {
    const s = await setup({ budget: 0.4, steps: [{ text: 'Email the intro', kind: 'email' }] }); // an email costs 0.2 rupees
    const ids = [(await s.lead('A One', 1)).id, (await s.lead('B Two', 2)).id, (await s.lead('C Three', 3)).id];
    const r = await s.run();
    expect(r.enrolled).toBe(3);
    expect(s.adapters.email.sent).toHaveLength(2);
    const waiting = (await Promise.all(ids.map((i) => s.enr(i)))).filter((e) => e.state === 'active');
    expect(waiting).toHaveLength(1);
    expect(new Date(waiting[0].next_run_at).getTime()).toBeGreaterThan(T0 + 12 * H); // tomorrow, inside the window
    expect((await s.run()).ran).toBe(0);
    expect(s.adapters.email.sent).toHaveLength(2);
    s.advance(1 * D + 5 * 60_000);
    await s.run();
    expect(s.adapters.email.sent).toHaveLength(3);
  });

  it('only runs inside the agent schedule window and in its timezone', async () => {
    const s = await setup();
    s.at(Date.parse('2026-11-02T15:00:00Z')); // 20:30 IST: policy window is open but the agent window (10-18) is closed
    const l = await s.lead();
    await s.run();
    expect(s.adapters.whatsapp.sent).toHaveLength(0);
    expect(new Date((await s.enr(l.id)).next_run_at).toISOString()).toBe('2026-11-03T04:30:00.000Z'); // 10:00 IST next day
    s.at(Date.parse('2026-11-03T04:31:00Z'));
    await s.run();
    expect(s.adapters.whatsapp.sent).toHaveLength(1);
  });

  it('a paused or draft agent sends nothing and enrolls nobody', async () => {
    for (const status of ['paused', 'draft'] as const) {
      const s = await setup({ status });
      const l = await s.lead();
      expect(await s.run()).toMatchObject({ enrolled: 0, ran: 0 });
      expect(await s.enr(l.id)).toBeUndefined();
      expect(s.adapters.whatsapp.sent).toHaveLength(0);
    }
    // pausing mid-way keeps people where they are; resuming continues
    const s = await setup();
    const l = await s.lead();
    await s.run();
    const a = (await getAgent(s.engine.sdb, 'ag1'))!;
    await saveAgent(s.engine.sdb, { ...a, status: 'paused' }, new Date(s.now()));
    s.advance(3 * D);
    expect((await s.run()).ran).toBe(0);
    expect(s.adapters.email.sent).toHaveLength(0);
    await saveAgent(s.engine.sdb, { ...a, status: 'running' }, new Date(s.now()));
    await s.run();
    expect(s.adapters.email.sent).toHaveLength(1);
    expect((await s.enr(l.id)).state).toBe('done');
  });

  it('"asks first" queues an approval instead of sending; approving sends it and moves on', async () => {
    const s = await setup({ autonomy: 'asks_first' });
    const l = await s.lead();
    await s.run();
    expect(s.adapters.whatsapp.sent).toHaveLength(0);
    const ap = (await s.db.query<any>(`SELECT * FROM approvals WHERE lead_id=$1`, [l.id]))[0];
    expect(ap.status).toBe('pending');
    expect(ap.draft.body).toContain('Asha');
    let e = await s.enr(l.id);
    expect(e).toMatchObject({ state: 'active', current_step: 0 });
    expect(Number(e.pending_approval_id)).toBe(Number(ap.id));
    s.advance(3 * D);
    expect((await s.run()).ran).toBe(0); // holds while the owner has not decided, however long
    expect(await s.engine.approve(Number(ap.id))).toBe(true);
    expect(s.adapters.whatsapp.sent).toHaveLength(1);
    await s.run(); // sees the decision, moves to step 2 (due 2 days after now)
    e = await s.enr(l.id);
    expect(e).toMatchObject({ state: 'active', current_step: 1 });
    expect(e.pending_approval_id).toBeNull();
    // the approved send is counted against this agent through its tag
    const sent = (await s.db.query<any>(`SELECT payload FROM events WHERE kind='message_sent' AND lead_id=$1`, [l.id]))[0];
    expect(sent.payload.tag).toBe('agent:ag1');
  });

  it('a rejected approval skips that step; the next one still asks first', async () => {
    const s = await setup({ autonomy: 'asks_first' });
    const l = await s.lead();
    await s.run();
    const ap = (await s.db.query<any>(`SELECT id FROM approvals WHERE lead_id=$1`, [l.id]))[0];
    expect(await s.engine.reject(Number(ap.id))).toBe(true);
    await s.run();
    expect(await s.enr(l.id)).toMatchObject({ state: 'active', current_step: 1 });
    expect(s.adapters.whatsapp.sent).toHaveLength(0);
  });

  it('"acts alone" sends even when the workspace default would approve everything, always through dry-run adapters here', async () => {
    const s = await setup({ autonomy: 'acts_alone', approval: 'all' });
    await s.lead();
    await s.run();
    expect(s.adapters.whatsapp.sent).toHaveLength(1);
    expect((await s.db.query<any>(`SELECT 1 FROM approvals`)).length).toBe(0);
    expect(s.adapters.whatsapp.dryRun).toBe(true);
  });

  it('the policy gate still wins: quiet hours, caps and DND hold a step back', async () => {
    const s = await setup({ steps: [{ text: 'Say hello', kind: 'whatsapp' }, { text: 'Say hello again', kind: 'whatsapp', delayMinutes: 60 }] });
    const l = await s.lead();
    await s.run();
    s.advance(2 * H);
    await s.run(); // second WhatsApp: same-channel spacing (20h) blocks it
    expect(s.adapters.whatsapp.sent).toHaveLength(1);
    const e = await s.enr(l.id);
    expect(e).toMatchObject({ state: 'active', current_step: 1 });
    expect(new Date(e.next_run_at).getTime()).toBeGreaterThan(s.now());
    expect((await s.db.query<any>(`SELECT payload FROM events WHERE kind='policy_block' AND lead_id=$1`, [l.id]))[0].payload.agentId).toBe('ag1');
    s.advance(24 * H);
    await s.run();
    expect(s.adapters.whatsapp.sent).toHaveLength(2);
  });

  it('uses the writer for the message body when one is configured, and falls back to the step text when it fails', async () => {
    let calls = 0;
    const writer: Writer = async (_ctx, action) => { calls++; if (calls === 2) throw new Error('model down'); return { subject: action.subject, body: `WRITTEN: ${action.intent}` }; };
    const s = await setup({ writer, steps: [{ text: 'Introduce us to {{first_name}}', kind: 'whatsapp' }, { text: 'Follow up on the intro', kind: 'email', delayMinutes: 60 }] });
    const l = await s.lead();
    await s.run();
    expect(s.adapters.whatsapp.sent[0]!.body).toBe('WRITTEN: Introduce us to {{first_name}}');
    s.advance(2 * H);
    await s.run();
    expect(s.adapters.email.sent[0]!.body).toContain('Follow up on the intro'); // writer failed: step text as the template
    expect((await s.db.query<any>(`SELECT payload FROM events WHERE kind='error' AND lead_id=$1`, [l.id]))[0].payload).toMatchObject({ where: 'writer', agentId: 'ag1' });
  });

  it('a person who has this conversation (open handoff) pauses the sequence until handed back', async () => {
    const s = await setup();
    const l = await s.lead();
    await s.run();
    await s.engine.openHandoff(l.id, 'you took over', 'x');
    s.advance(2 * D + 20 * 60_000);
    expect((await s.run()).ran).toBe(0);
    expect(s.adapters.email.sent).toHaveLength(0);
    await s.engine.resolveHandoff(l.id, 'resume');
    await s.run();
    expect(s.adapters.email.sent).toHaveLength(1);
  });

  it('"ask me what to do" raises a handoff for a quiet lead and does not send', async () => {
    const s = await setup({ steps: [{ text: 'Say hello', kind: 'whatsapp' }, { text: 'If no reply in 3 more days, ask me what to do', delayMinutes: 3 * 1440 }] });
    const l = await s.lead();
    await s.run();
    s.advance(3 * D + 20 * 60_000);
    await s.run();
    expect(await s.engine.hasOpenHandoff(l.id)).toBe(true);
    expect((await s.enr(l.id)).state).toBe('done');
    expect(s.adapters.whatsapp.sent).toHaveLength(1);
  });

  it('does not enroll leads for trigger-based templates, inbound leads, or leads nobody can reach', async () => {
    const s = await setup({ template: 'follow_up' });
    await s.lead();
    expect((await s.run()).enrolled).toBe(0);
    const t = await setup({ channels: ['email'] });
    await t.engine.createLead({ name: 'Phone Only', phone: '+919876500000', consent: 'existing_contact' });
    await t.engine.createLead({ name: 'Inbound One', email: 'i@x.in', consent: 'inbound', attrs: { inbound: true } });
    expect((await t.run()).enrolled).toBe(0);
  });
});

describe('step parsing', () => {
  it('turns the web steps and template text into kinds and delays without a model', () => {
    const r = normalizeSteps([
      { text: 'When a new lead arrives, send a WhatsApp intro' }, { text: 'If no reply in 2 days, place a voice call' }, { text: 'If still no reply in 2 days, send an email' },
      { text: 'Wait two days' }, { text: 'Send a reminder', timing: 'Day 6', kind: 'whatsapp' }, { text: 'Ask me', kind: 'condition' },
    ]);
    expect(r.ok && r.steps.map((s) => [s.kind, s.channel, s.delayMinutes])).toEqual([
      ['message', 'whatsapp', 0], ['call', 'voice', 2880], ['email', 'email', 2880], ['wait', null, 2880], ['message', 'whatsapp', 5 * 1440], ['condition', null, 0],
    ]);
    expect(normalizeSteps([]).ok).toBe(false);
    expect(normalizeSteps([{ text: '' }]).ok).toBe(false);
    expect(normalizeSteps([{ text: 'x', kind: 'fax' }]).ok).toBe(false);
  });
});
