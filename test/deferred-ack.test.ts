import { describe, it, expect, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });
import { openDb, type Db } from '../src/db.js';
import { Engine, type EngineDeps } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { defaultPolicy, type PolicyConfig } from '../src/policy.js';
import { awaitingReply } from '../src/conversation.js';
import { detectScript, replyAckText } from '../src/inbound.js';
import { buildApp } from '../src/server.js';
import type { Action, LeadContext, Strategist, Triage } from '../src/types.js';

const MIN = 60_000, H = 3_600_000, D = 24 * H;
const NIGHT = Date.parse('2026-11-02T18:10:00Z'); // Mon 23:40 IST
const NINE = Date.parse('2026-11-03T03:30:00Z'); // Tue 09:00 IST, exactly
const DAYTIME = Date.parse('2026-11-02T05:00:00Z'); // Mon 10:30 IST

const REPLY = 'Haan interested hun. Kal shaam 5 baje ke baad baat kar sakte hain? Pricing bhi bhej do please.';
const ACK_BODY = 'Haan zaroor, kal shaam 5 baje ke baad. Hamari team aapko time confirm karke details bhejegi.';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function ackAndEscalate(calls: { n: number } = { n: 0 }, channel: 'email' | 'whatsapp' = 'email'): Strategist {
  return async (ctx: LeadContext) => {
    calls.n++;
    const aw = awaitingReply(ctx.timeline);
    const wake = (): Action => ({ type: 'schedule_wake', at: new Date(new Date(ctx.now).getTime() + D).toISOString(), reason: 'check back' });
    if (!aw) return { actions: [wake()], rationale: 'wait' };
    return {
      actions: [
        { type: 'send_message', channel, intent: 'ack', ...(channel === 'email' ? { subject: 'Re: your enquiry' } : {}), body: ACK_BODY },
        { type: 'escalate', note: 'Riya wants a call after 5pm tomorrow and the pricing. We acknowledged. Please confirm the time and send pricing.' },
        wake(),
      ],
      rationale: 'ack then handoff',
    };
  };
}

interface SetupOpts extends Partial<EngineDeps> {
  at?: number; policy?: PolicyConfig; phone?: string; inboundLead?: boolean; db?: Db;
}

async function setup(o: SetupOpts = {}) {
  const db = o.db ?? (await openDb());
  let clock = o.at ?? NIGHT;
  const notes: string[] = [];
  const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
  const triage: Triage = async (text) => ({ intent: /stop/i.test(text) ? 'dnc' : 'interested', note: 'asks for details' });
  const mk = (extra: Partial<EngineDeps> = {}) =>
    new Engine({ db, adapters, now: () => new Date(clock), triage, notify: (t) => { notes.push(t); }, ...o, policy: o.policy ?? defaultPolicy, ...extra });
  const engine = mk();
  const lead = await engine.createLead({
    name: 'Riya Sharma', company: 'Zerodha', email: 'riya@broker.example.com', consent: o.inboundLead ? 'inbound' : 'existing_contact', wakeAt: null,
    ...(o.phone ? { phone: o.phone } : {}), attrs: o.inboundLead ? { inbound: true, source: 'test_form' } : {},
  });
  const tick = async (to: number, step = 30 * MIN, eng: Engine = engine) => {
    while (clock < to) { clock = Math.min(clock + step, to); await eng.runDueWakeups(); }
  };
  const rows = async () => (await db.query(`SELECT * FROM deferred_sends ORDER BY id`)) as any[];
  const events = async (kind: string) => (await db.query(`SELECT * FROM events WHERE lead_id=$1 AND kind=$2 ORDER BY id`, [lead.id, kind])) as any[];
  const handoffs = async (status?: string) => (await db.query(`SELECT * FROM handoffs ${status ? `WHERE status='${status}'` : ''} ORDER BY id`)) as any[];
  const noteTexts = async () => (await events('note')).map((e) => String(e.payload.text));
  const reply = async (text = REPLY, channel: 'email' | 'whatsapp' = 'email') => {
    await engine.handleInbound({ leadId: lead.id, channel, text });
    clock += 31_000;
  };
  return { db, engine, mk, adapters, notes, lead, tick, rows, events, handoffs, noteTexts, reply, now: () => clock, set: (t: number) => { clock = t; }, advance: (ms: number) => { clock += ms; } };
}

describe('GAP 1: late-night reply gets a deferred acknowledgement', () => {
  it('the exact night scenario: reply 23:40 IST, ack deferred, handoff open, silent overnight, exactly one ack at 09:00', async () => {
    const calls = { n: 0 };
    const s = await setup({ strategist: ackAndEscalate(calls) });
    await s.reply();
    await s.engine.runDueWakeups(); // 23:41: the strategist decides ack + escalate

    // blocked by policy, stored durably instead of relying on a wake-up
    expect((await s.events('policy_block')).some((e) => e.payload.reason === 'outside contact window')).toBe(true);
    const [row] = await s.rows();
    expect(row).toMatchObject({ lead_id: s.lead.id, channel: 'email', status: 'pending', attempts: 0 });
    expect(new Date(row.run_at).toISOString()).toBe('2026-11-03T03:30:00.000Z'); // exactly 09:00 IST, not 09:11
    expect(row.draft.body).toBe(ACK_BODY);
    expect(row.action).toMatchObject({ type: 'send_message', channel: 'email' });

    // the handoff opens as before, wake-ups are cancelled
    expect((await s.handoffs('open')).length).toBe(1);
    expect((await s.db.query(`SELECT 1 FROM wakeups WHERE lead_id=$1 AND status='pending'`, [s.lead.id])).length).toBe(0);

    // plain-language events and the notification mention the queued reply
    expect(await s.noteTexts()).toContain('Acknowledgement queued for 9:00 am because it is outside contact hours.');
    expect(s.notes.length).toBe(1);
    expect(s.notes[0]).toContain('Needs you');
    expect(s.notes[0]).toMatch(/acknowledgement is queued and will go out on email at 9:00 am/);

    // nothing is sent overnight, up to and including 08:59
    await s.tick(NINE - MIN);
    expect(s.adapters.email.sent.length).toBe(0);
    expect((await s.rows())[0].status).toBe('pending');

    // 09:00 IST: exactly one acknowledgement
    await s.tick(NINE);
    expect(s.adapters.email.sent.length).toBe(1);
    expect(s.adapters.email.sent[0]!.body).toBe(ACK_BODY);
    const sentEv = (await s.events('message_sent'))[0]!;
    expect(sentEv.payload).toMatchObject({ deferred: true, conversational: true, intent: 'ack' });
    expect((await s.rows())[0]).toMatchObject({ status: 'sent' });
    expect(await s.noteTexts()).toContain('Queued acknowledgement sent by email at 9:00 am.');

    // the handoff is still open, nobody is escalated or notified again, the strategist is not asked again
    expect((await s.handoffs('open')).length).toBe(1);
    expect((await s.handoffs()).length).toBe(1);
    await s.tick(NINE + 5 * D, 3 * H);
    expect(s.adapters.email.sent.length).toBe(1);
    expect(s.notes.length).toBe(1);
    expect(calls.n).toBe(1);
  });

  it('works for WhatsApp replies and the notification text says which channel', async () => {
    const s = await setup({ phone: '+919811122233', strategist: ackAndEscalate({ n: 0 }, 'whatsapp') });
    await s.reply(REPLY, 'whatsapp');
    await s.engine.runDueWakeups();
    expect((await s.rows())[0]).toMatchObject({ channel: 'whatsapp', status: 'pending' });
    expect(s.notes[0]).toMatch(/go out on whatsapp at 9:00 am/);
    await s.tick(NINE);
    expect(s.adapters.whatsapp.sent.length).toBe(1);
  });

  it('is deduplicated: the same lead and channel never queue two acknowledgements', async () => {
    const s = await setup({ strategist: ackAndEscalate() });
    await s.reply();
    await s.engine.runDueWakeups();
    const lead = (await s.engine.getLead(s.lead.id))!;
    const ctx = await s.engine.buildContext(lead);
    await s.engine.execute(lead, { type: 'send_message', channel: 'email', intent: 'again', body: 'second' }, ctx, { escalating: true });
    expect((await s.rows()).length).toBe(1);
    await s.tick(NINE);
    expect(s.adapters.email.sent.length).toBe(1);
  });

  it('a send that is blocked for a lead nobody is waiting on is NOT deferred (the wake-up retry is unchanged)', async () => {
    const s = await setup();
    const lead = (await s.engine.getLead(s.lead.id))!;
    await s.engine.execute(lead, { type: 'send_message', channel: 'email', intent: 'cold touch', body: 'hello' }, await s.engine.buildContext(lead));
    expect((await s.rows()).length).toBe(0);
    expect((await s.db.query(`SELECT 1 FROM wakeups WHERE lead_id=$1 AND status='pending'`, [s.lead.id])).length).toBe(1);
  });

  it('a person writing before the deferred time makes the row skip (reply sent at 09:00, before the timer tick)', async () => {
    const s = await setup({ strategist: ackAndEscalate() });
    await s.reply();
    await s.engine.runDueWakeups();
    // 08:30: a human reply is refused by the contact window (safety rules are intact) and the row stays queued
    s.set(NINE - 30 * MIN);
    const refused = await s.engine.humanReply(s.lead.id, 'email', { body: 'Hi Riya, we will confirm.' });
    expect(refused).toMatchObject({ ok: false });
    expect((await s.rows())[0].status).toBe('pending');
    // 09:00:02 the person replies from the UI, before the next timer tick
    s.set(NINE + 2000);
    expect(await s.engine.humanReply(s.lead.id, 'email', { body: 'Hi Riya, tomorrow 5:30pm works.' })).toMatchObject({ ok: true });
    expect((await s.rows())[0]).toMatchObject({ status: 'skipped' });
    expect((await s.rows())[0].reason).toMatch(/person already replied/);
    await s.tick(NINE + 2 * H);
    expect(s.adapters.email.sent.length).toBe(1); // only the human's message
    expect(s.adapters.email.sent[0]!.body).toContain('5:30pm');
    expect((await s.noteTexts()).some((t) => /Queued acknowledgement not sent: a person already replied/.test(t))).toBe(true);
  });

  it('a human message logged at 08:30 (sent by another route) makes the runner skip at 09:00', async () => {
    const s = await setup({ strategist: ackAndEscalate() });
    await s.reply();
    await s.engine.runDueWakeups();
    s.set(NINE - 30 * MIN);
    await s.engine.log(s.lead.id, 'message_sent', 'email', 'out', { body: 'Hi Riya, call you at 5.', by: 'human', intent: 'human reply' });
    await s.tick(NINE);
    expect(s.adapters.email.sent.length).toBe(0);
    expect((await s.rows())[0]).toMatchObject({ status: 'skipped' });
    expect((await s.rows())[0].reason).toMatch(/person already replied/);
  });

  it('any other outbound on the same channel after queuing also counts as answered', async () => {
    const s = await setup({ strategist: ackAndEscalate() });
    await s.reply();
    await s.engine.runDueWakeups();
    await s.engine.log(s.lead.id, 'message_sent', 'email', 'out', { body: 'something else' });
    await s.tick(NINE);
    expect(s.adapters.email.sent.length).toBe(0);
    expect((await s.rows())[0].reason).toMatch(/message already went out on email/);
  });

  it('a stop reply during the night makes DNC and skips the queued acknowledgement', async () => {
    const s = await setup({ strategist: ackAndEscalate() });
    await s.reply();
    await s.engine.runDueWakeups();
    s.set(Date.parse('2026-11-02T20:30:00Z')); // 02:00 IST
    await s.engine.handleInbound({ leadId: s.lead.id, channel: 'email', text: 'Please stop messaging me' });
    expect((await s.engine.getLead(s.lead.id))!.status).toBe('DNC');
    expect((await s.rows())[0]).toMatchObject({ status: 'skipped' });
    expect((await s.rows())[0].reason).toMatch(/do-not-contact/);
    await s.tick(NINE);
    expect(s.adapters.email.sent.length).toBe(0);
  });

  it('suppression added during the night (e.g. an unsubscribe) skips it even without a status change', async () => {
    const s = await setup({ strategist: ackAndEscalate() });
    await s.reply();
    await s.engine.runDueWakeups();
    await s.engine.suppress('riya@broker.example.com', 'email', 'unsubscribed via link');
    await s.tick(NINE);
    expect(s.adapters.email.sent.length).toBe(0);
    expect((await s.rows())[0]).toMatchObject({ status: 'skipped' });
    expect((await s.rows())[0].reason).toMatch(/suppression/);
  });

  it('a booking or a human closing the lead before 09:00 skips it; resume re-queues exactly one ack', async () => {
    const b = await setup({ strategist: ackAndEscalate() });
    await b.reply(); await b.engine.runDueWakeups();
    await b.engine.markBooked(b.lead.id, null, 'calcom');
    expect((await b.rows())[0]).toMatchObject({ status: 'skipped' });
    await b.tick(NINE);
    expect(b.adapters.email.sent.length).toBe(0);

    const r = await setup({ strategist: ackAndEscalate() });
    await r.reply(); await r.engine.runDueWakeups();
    await r.advance(5 * MIN);
    expect((await r.engine.resolveHandoff(r.lead.id, 'resume', 'take another look')).ok).toBe(true);
    expect((await r.rows())[0]).toMatchObject({ status: 'skipped' });
    await r.tick(NINE);
    // the strategist looked again at night and queued a fresh one: still exactly one acknowledgement at 09:00
    expect(r.adapters.email.sent.length).toBe(1);
    expect((await r.rows()).filter((x) => x.status === 'sent').length).toBe(1);
  });

  it('throttle block at 09:00 reschedules, then gives up after 6 attempts, with plain events and the handoff still open', async () => {
    // WhatsApp daily cap of 0 = permanently throttled (retryAt +2 h each time)
    const policy: PolicyConfig = { ...defaultPolicy, whatsappRamp: [{ fromDay: 0, cap: 0 }] };
    const s = await setup({ phone: '+919811122233', policy, strategist: ackAndEscalate({ n: 0 }, 'whatsapp') });
    await s.reply(REPLY, 'whatsapp');
    await s.engine.runDueWakeups();
    expect((await s.rows())[0].status).toBe('pending');
    await s.tick(NINE); // first attempt: blocked by the throttle, rescheduled
    let r = (await s.rows())[0];
    expect(r).toMatchObject({ status: 'pending', attempts: 1 });
    expect(r.reason).toMatch(/whatsapp daily cap/);
    expect(new Date(r.run_at).getTime()).toBeGreaterThan(NINE + H);
    await s.tick(NINE + 12 * H, 15 * MIN);
    r = (await s.rows())[0];
    expect(r).toMatchObject({ status: 'gave_up', attempts: 6 });
    expect(s.adapters.whatsapp.sent.length).toBe(0);
    expect((await s.noteTexts()).some((t) => /could not be sent and was dropped.*A person should reply/.test(t))).toBe(true);
    expect((await s.handoffs('open')).length).toBe(1);
  });

  it('gives up after 48 hours even with attempts left', async () => {
    const policy: PolicyConfig = { ...defaultPolicy, whatsappRamp: [{ fromDay: 0, cap: 0 }] };
    const s = await setup({ phone: '+919811122233', policy, strategist: ackAndEscalate({ n: 0 }, 'whatsapp') });
    await s.reply(REPLY, 'whatsapp');
    await s.engine.runDueWakeups();
    await s.tick(NINE);
    expect((await s.rows())[0]).toMatchObject({ status: 'pending', attempts: 1 });
    await s.db.query(`UPDATE deferred_sends SET run_at=$1::timestamptz`, [new Date(NINE + 49 * H).toISOString()]);
    s.set(NINE + 49 * H);
    await s.engine.runDueWakeups();
    expect((await s.rows())[0]).toMatchObject({ status: 'gave_up', attempts: 2 });
    expect((await s.rows())[0].reason).toMatch(/gave up after 2 attempts/);
  });

  it('approvals on: at 09:00 an approval is created instead of a send; approving it sends the stored text', async () => {
    const s = await setup({ approval: 'all', strategist: ackAndEscalate() });
    await s.reply();
    await s.engine.runDueWakeups();
    expect((await s.db.query(`SELECT 1 FROM approvals`)).length).toBe(0); // nothing at night: blocked first
    expect((await s.rows())[0].status).toBe('pending');
    await s.tick(NINE);
    expect(s.adapters.email.sent.length).toBe(0);
    const ap = await s.db.query(`SELECT * FROM approvals WHERE status='pending'`);
    expect(ap.length).toBe(1);
    expect(ap[0].draft.body).toBe(ACK_BODY);
    expect((await s.rows())[0]).toMatchObject({ status: 'sent' });
    expect((await s.rows())[0].reason).toMatch(/approval queue/);
    await s.tick(NINE + 3 * H);
    expect((await s.db.query(`SELECT 1 FROM approvals`)).length).toBe(1); // not queued again
    expect(await s.engine.approve(Number(ap[0].id))).toBe(true);
    expect(s.adapters.email.sent.length).toBe(1);
    expect(s.adapters.email.sent[0]!.body).toBe(ACK_BODY);
  });

  it('restart durability: the row persists and a second Engine instance on the same db sends once', async () => {
    const calls = { n: 0 };
    const s = await setup({ strategist: ackAndEscalate(calls) });
    await s.reply();
    await s.engine.runDueWakeups();
    expect((await s.rows()).length).toBe(1);
    // "restart": a brand new Engine (no in-memory state) on the same database
    const e2 = s.mk({ strategist: ackAndEscalate(calls) });
    s.set(NINE);
    expect(await e2.runDueDeferredSends()).toBe(1);
    expect(s.adapters.email.sent.length).toBe(1);
    // the old instance waking up afterwards must not send again
    await s.engine.runDueWakeups();
    await e2.runDueWakeups();
    expect(s.adapters.email.sent.length).toBe(1);
    expect((await s.rows())[0].status).toBe('sent');
  });

  it('two runners at once (two engines, timer plus direct call) send exactly once', async () => {
    const s = await setup({ strategist: ackAndEscalate() });
    await s.reply();
    await s.engine.runDueWakeups();
    const e2 = s.mk();
    s.set(NINE);
    await Promise.all([s.engine.runDueWakeups(), e2.runDueWakeups(), s.engine.runDueDeferredSends(), e2.runDueDeferredSends()]);
    expect(s.adapters.email.sent.length).toBe(1);
    expect((await s.events('message_sent')).length).toBe(1);
  });

  it('crash safety: a claim left running by a dead process is retried after 10 minutes and still never sends twice', async () => {
    const s = await setup({ strategist: ackAndEscalate() });
    await s.reply();
    await s.engine.runDueWakeups();
    // process A claims the row, then dies BEFORE sending: after 10 minutes another runner sends it
    s.set(NINE);
    await s.db.query(`UPDATE deferred_sends SET status='running', claimed_at=$1::timestamptz`, [new Date(NINE).toISOString()]);
    await s.engine.runDueWakeups();
    expect(s.adapters.email.sent.length).toBe(0); // claim is fresh, someone else owns it
    s.set(NINE + 11 * MIN);
    await s.engine.runDueWakeups();
    expect(s.adapters.email.sent.length).toBe(1);
    // process B sent and logged, then died before marking the row: the message_sent event makes the retry a skip
    await s.db.query(`UPDATE deferred_sends SET status='running', claimed_at=$1::timestamptz, done_at=NULL`, [new Date(NINE).toISOString()]);
    s.set(NINE + 30 * MIN);
    await s.engine.runDueWakeups();
    expect(s.adapters.email.sent.length).toBe(1);
    expect((await s.rows())[0].status).toBe('skipped');
  });

  it('pause: nothing is sent while a pause flag is passed in, and it resumes afterwards', async () => {
    const s = await setup({ strategist: ackAndEscalate() });
    await s.reply();
    await s.engine.runDueWakeups();
    s.set(NINE + MIN);
    expect(await s.engine.runDueWakeups({ paused: true })).toBe(0);
    expect(await s.engine.runDueDeferredSends({ paused: true })).toBe(0);
    expect(s.adapters.email.sent.length).toBe(0);
    expect((await s.rows())[0].status).toBe('pending');
    await s.engine.runDueWakeups({ paused: false });
    expect(s.adapters.email.sent.length).toBe(1);
  });

  it('contact window, caps and throttle are re-checked at send time (a DND-listed phone is never messaged on WhatsApp)', async () => {
    const s = await setup({ phone: '+919811122233', strategist: ackAndEscalate({ n: 0 }, 'whatsapp') });
    await s.reply(REPLY, 'whatsapp');
    await s.engine.runDueWakeups();
    await s.db.query(`INSERT INTO dnd_numbers (phone) VALUES ('+919811122233')`);
    await s.tick(NINE);
    expect(s.adapters.whatsapp.sent.length).toBe(0);
    expect((await s.rows())[0]).toMatchObject({ status: 'skipped' });
    expect((await s.rows())[0].reason).toMatch(/not usable/);
  });
});

describe('GET /admin/handoffs: additive deferredAck field', () => {
  const ENV = { DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm-token', APPROVAL_MODE: 'off', TZ: 'Asia/Kolkata' };
  it('is {channel, runAt} while a reply is queued and null otherwise', async () => {
    let clock = NIGHT;
    const app = await buildApp(ENV, { now: () => new Date(clock) });
    const base = `http://127.0.0.1:${await app.listen(0)}`;
    try {
      const get = async () => ((await (await fetch(base + '/admin/handoffs', { headers: { authorization: 'Bearer adm-token' } })).json()) as any);
      const lead = await app.engine.createLead({ name: 'Riya', company: 'Zerodha', email: 'riya@broker.example.com', consent: 'existing_contact', wakeAt: null });
      await app.engine.openHandoff(lead.id, 'needs pricing', 'Riya wants pricing.');
      expect((await get()).handoffs[0].deferredAck).toBeNull();

      await app.engine.log(lead.id, 'message_received', 'email', 'in', { text: 'price please', intent: 'interested' });
      const l = (await app.engine.getLead(lead.id))!;
      await app.engine.execute(l, { type: 'send_message', channel: 'email', intent: 'ack', body: 'Thanks, a person will reply.' }, await app.engine.buildContext(l));
      const d = await get();
      expect(d.handoffs[0].deferredAck).toEqual({ channel: 'email', runAt: '2026-11-03T03:30:00.000Z' });

      clock = NINE + MIN;
      await app.engine.runDueWakeups();
      expect((await get()).handoffs[0].deferredAck).toBeNull();
    } finally {
      await app.close();
    }
  });
});

describe('GAP 2: a slow or failing model must not delay the answer', () => {
  const NEVER: Strategist = () => new Promise(() => undefined);

  async function waiting(o: SetupOpts) {
    const s = await setup({ at: DAYTIME, strategistDeadlineMs: 40, ...o });
    if (o.inboundLead) await s.engine.log(s.lead.id, 'message_sent', 'email', 'out', { body: 'ack', tag: 'ack_email' }); // first touch done: the LLM strategist owns the lead
    s.advance(13 * MIN);
    await s.reply();
    return s;
  }

  for (const kind of ['list lead', 'inbound lead'] as const) {
    it(`a strategist that never resolves (${kind}): deadline, templated acknowledgement and a handoff`, async () => {
      const s = await waiting({ strategist: NEVER, inboundLead: kind === 'inbound lead' });
      const t0 = Date.now();
      await s.engine.runDueWakeups();
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(s.adapters.email.sent.length).toBe(1);
      const body = s.adapters.email.sent.at(-1)!.body!;
      expect(body).toMatch(/aapke reply ke liye thank you/); // the reply was Hinglish
      expect(body).not.toMatch(/\d|₹|rs\.?\b|price|confirm/i);
      expect((await s.events('message_sent')).at(-1)!.payload).toMatchObject({ tag: 'reply_ack', conversational: true });
      const h = await s.handoffs('open');
      expect(h.length).toBe(1);
      expect(h[0].summary).toMatch(/AI could not draft a tailored reply \(the AI model did not answer in time\)/);
      expect(h[0].summary).toContain('Pricing bhi bhej do');
      expect((await s.events('error')).some((e) => e.payload.where === 'strategist' && /timed out after 40ms/.test(e.payload.error))).toBe(true);
      expect((await s.noteTexts()).some((t) => /AI could not draft a tailored reply/.test(t))).toBe(true);
      expect(s.notes.length).toBe(1);
      // automation stays paused afterwards and the baseline "wait for next step" is NOT what happened
      expect((await s.events('decision'))[0]!.payload.rationale).toMatch(/^fallback: strategist unavailable/);
      await s.tick(DAYTIME + 3 * D, 3 * H);
      expect(s.adapters.email.sent.length).toBe(1);
    });
  }

  it('a throwing strategist gets the same fallback, and a late result from a timed-out call is ignored (no double send)', async () => {
    const boom = await waiting({ strategist: async () => { throw new Error('gemini 503'); } });
    await boom.engine.runDueWakeups();
    expect(boom.adapters.email.sent.length).toBe(1);
    expect((await boom.handoffs('open'))[0].summary).toMatch(/failed or returned nothing usable/);

    let finished = false;
    const slow: Strategist = async () => {
      await sleep(120);
      finished = true;
      return { actions: [{ type: 'send_message', channel: 'email', intent: 'x', body: 'LATE MODEL TEXT' }, { type: 'schedule_wake', at: new Date(DAYTIME + D).toISOString(), reason: 'w' }], rationale: 'late' };
    };
    const s = await waiting({ strategist: slow, strategistDeadlineMs: 30 });
    await s.engine.runDueWakeups();
    await sleep(250);
    expect(finished).toBe(true);
    expect(s.adapters.email.sent.length).toBe(1);
    expect(s.adapters.email.sent[0]!.body).not.toContain('LATE MODEL TEXT');
    expect((await s.events('message_sent')).length).toBe(1);
  });

  it('a strategist returning no actions for a waiting lead gets the fallback too; for a lead nobody waits on it keeps the plain cadence', async () => {
    const s = await waiting({ strategist: async () => ({ actions: [], rationale: 'nothing' }) });
    await s.engine.runDueWakeups();
    expect(s.adapters.email.sent.length).toBe(1);
    expect((await s.handoffs('open')).length).toBe(1);

    const q = await setup({ at: DAYTIME, strategistDeadlineMs: 30, strategist: NEVER });
    await q.engine.scheduleWake(q.lead.id, new Date(DAYTIME), 'new lead');
    await q.engine.runDueWakeups();
    expect(q.adapters.email.sent.length).toBe(1); // baseline cadence step 1 (intro email), as before
    expect((await q.handoffs()).length).toBe(0);
  });

  it('the fallback acknowledgement on a night reply is deferred like any other (no send at 23:40, one at 09:00)', async () => {
    const s = await setup({ strategistDeadlineMs: 30, strategist: NEVER });
    await s.reply();
    await s.engine.runDueWakeups();
    expect(s.adapters.email.sent.length).toBe(0);
    expect((await s.rows()).length).toBe(1);
    expect((await s.handoffs('open')).length).toBe(1);
    await s.tick(NINE);
    expect(s.adapters.email.sent.length).toBe(1);
    expect(s.adapters.email.sent[0]!.body).toMatch(/aapke reply/);
  });

  it('the fallback follows the script of the reply: Devanagari and English', async () => {
    const hi = await waiting({ strategist: NEVER, strategistDeadlineMs: 30 });
    await hi.db.query(`UPDATE events SET payload = payload || '{"text":"हाँ, मुझे रुचि है। कल शाम बात कर सकते हैं?"}'::jsonb WHERE kind='message_received'`);
    await hi.engine.runDueWakeups();
    expect(hi.adapters.email.sent[0]!.body).toMatch(/[ऀ-ॿ]/);
    expect(hi.adapters.email.sent[0]!.body).not.toMatch(/\d/);

    const en = await waiting({ strategist: NEVER, strategistDeadlineMs: 30 });
    await en.db.query(`UPDATE events SET payload = payload || '{"text":"What is the price? Can someone call me tomorrow?"}'::jsonb WHERE kind='message_received'`);
    await en.engine.runDueWakeups();
    expect(en.adapters.email.sent[0]!.body).toBe('Hi Riya, thanks for getting back to us. A person from our team has your message and will reply shortly with the details.');
  });

  it('a WhatsApp reply gets the WhatsApp fallback with the opt-out line', async () => {
    const s = await setup({ at: DAYTIME, phone: '+919811122233', strategistDeadlineMs: 30, strategist: NEVER });
    await s.engine.log(s.lead.id, 'message_sent', 'whatsapp', 'out', { body: 'hi' });
    s.advance(5 * MIN);
    await s.reply('yes please call me', 'whatsapp');
    await s.engine.runDueWakeups();
    expect(s.adapters.whatsapp.sent.length).toBe(1);
    expect(s.adapters.whatsapp.sent[0]!.body).toContain('Reply STOP to opt out.');
    expect(s.adapters.email.sent.length).toBe(0);
  });
});

describe('reply fallback templates', () => {
  const cases: [string, string, 'english' | 'hinglish' | 'devanagari'][] = [
    ['What is the price?', 'english', 'english'],
    ['Can someone call me tomorrow at 5?', 'english', 'english'],
    [REPLY, 'hinglish', 'hinglish'],
    ['Mujhe demo chahiye, kal baat karte hain', 'hinglish', 'hinglish'],
    ['हाँ, मुझे रुचि है। कीमत भी भेज दीजिए।', 'devanagari', 'devanagari'],
    ['', 'english', 'english'],
  ];
  for (const [text, , want] of cases) {
    it(`detects ${want}: ${text.slice(0, 40) || '(empty)'}`, () => {
      expect(detectScript(text)).toBe(want);
    });
  }
  it('every template matches its script and carries no price, time, link or confirmation', () => {
    for (const script of ['english', 'hinglish', 'devanagari'] as const) {
      for (const business of [undefined, 'Acme Realty']) {
        const { body, script: sc } = replyAckText({ name: 'Riya Sharma', business, script });
        expect(sc).toBe(script);
        expect(body).toContain('Riya');
        expect(body).not.toMatch(/\d|[₹$]|https?:|price|pricing|rs\b|confirm|kal|tomorrow|baje|कल|बजे|कीमत|मूल्य/i);
        expect(/[ऀ-ॿ]/.test(body)).toBe(script === 'devanagari');
        if (business) expect(body).toContain('Acme Realty');
      }
    }
  });
});
