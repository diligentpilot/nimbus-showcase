import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { Engine, type EngineDeps } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { defaultPolicy, checkAction, type PolicyConfig } from '../src/policy.js';
import { awaitingReply } from '../src/conversation.js';
import type { Action, LeadContext, Strategist, Triage } from '../src/types.js';

const MIN = 60_000, H = 3_600_000, D = 24 * H;
const T0 = new Date('2026-11-02T05:00:00Z').getTime(); // Mon 10:30 IST, inside the contact window

const REPLY = 'Haan interested hun. Kal shaam 5 baje ke baad baat kar sakte hain? Pricing bhi bhej do please.';

async function setup(o: Partial<EngineDeps> & { policy?: PolicyConfig; leadExtra?: { phone?: string } } = {}) {
  const db = await openDb();
  let clock = T0;
  const notes: string[] = [];
  const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
  const triage: Triage = async (text) => ({ intent: /stop/i.test(text) ? 'dnc' : 'interested', note: 'asks for details' });
  const engine = new Engine({
    db, adapters, now: () => new Date(clock), triage, notify: (t) => { notes.push(t); },
    inbound: { business: 'Acme Realty', founder: 'Ravi' }, ...o, policy: o.policy ?? defaultPolicy,
  });
  const lead = await engine.createLead({
    name: 'Riya Sharma', company: 'Zerodha', email: 'riya@broker.example.com', consent: 'inbound', ...(o.leadExtra ?? {}),
    attrs: { inbound: true, source: 'test_form', interest: 'demo of lead follow-up' },
  });
  const tick = async (ms: number, step = 30 * MIN) => {
    const end = clock + ms;
    while (clock < end) { clock = Math.min(clock + step, end); await engine.runDueWakeups(); }
  };
  const handoffs = async (status?: string) => (await db.query(`SELECT * FROM handoffs ${status ? `WHERE status='${status}'` : ''} ORDER BY id`)) as any[];
  const events = async (kind: string) => (await db.query(`SELECT * FROM events WHERE lead_id=$1 AND kind=$2 ORDER BY id`, [lead.id, kind])) as any[];
  return { db, engine, adapters, notes, lead, tick, handoffs, events, now: () => clock, advance: (ms: number) => { clock += ms; } };
}

// A strategist that, whenever the lead is waiting for us, acknowledges and asks for a human, and otherwise just waits a day.
function ackAndEscalate(calls: { n: number }): Strategist {
  return async (ctx: LeadContext) => {
    calls.n++;
    const aw = awaitingReply(ctx.timeline);
    const wake = (): Action => ({ type: 'schedule_wake', at: new Date(new Date(ctx.now).getTime() + D).toISOString(), reason: 'check back' });
    if (!aw) return { actions: [wake()], rationale: 'wait' };
    return {
      actions: [
        { type: 'send_message', channel: 'email', intent: 'ack', subject: 'Re: your enquiry', body: 'Haan zaroor, kal shaam 5 baje ke baad. Hamari team aapko time confirm karke details bhejegi.' },
        { type: 'escalate', note: 'Riya (Zerodha) wants a call after 5pm tomorrow and the pricing. We acknowledged. Please confirm the time and send pricing.' },
        wake(),
      ],
      rationale: 'ack then handoff',
    };
  };
}
// A strategist that ALWAYS asks to escalate, with no send, and wakes again soon (the bug: this used to fire at every wake-up).
const alwaysEscalate = (calls: { n: number }): Strategist => async (ctx) => {
  calls.n++;
  return { actions: [{ type: 'escalate', note: 'needs the founder' }, { type: 'schedule_wake', at: new Date(new Date(ctx.now).getTime() + 3 * H).toISOString(), reason: 'again' }], rationale: 'escalate' };
};

async function replyScenario(strategist: Strategist) {
  const s = await setup({ strategist });
  await s.engine.runWakeupsFor(s.lead.id); // deterministic first touch: acknowledgement email
  expect(s.adapters.email.sent.length).toBe(1);
  s.advance(13 * MIN);
  await s.engine.handleInbound({ leadId: s.lead.id, channel: 'email', text: REPLY });
  s.advance(MIN);
  await s.engine.runDueWakeups();
  return s;
}

describe('the exact repro: ack at T0, Hinglish reply at T+13 min', () => {
  it('answers the reply (not blocked), opens exactly one handoff and stays quiet for 10 days', async () => {
    const calls = { n: 0 };
    const s = await replyScenario(ackAndEscalate(calls));
    // ack email at T0 + the answer to the reply: not held back by "too soon after last touch"
    expect(s.adapters.email.sent.length).toBe(2);
    expect(s.adapters.email.sent[1]!.body).toContain('5 baje');
    const blocks = await s.events('policy_block');
    expect(blocks.filter((b) => /too soon/.test(b.payload.reason))).toEqual([]);
    const sentEv = (await s.events('message_sent')).at(-1)!;
    expect(sentEv.payload.conversational).toBe(true);
    // exactly one open handoff, one notification, automation paused
    expect((await s.handoffs('open')).length).toBe(1);
    expect(s.notes.length).toBe(1);
    expect(s.notes[0]).toContain('Needs you');
    expect(s.notes[0]).toContain('Pricing bhi bhej do'); // the lead's last reply
    expect(s.notes[0]).toContain('pricing'); // what they asked (the founder summary)
    expect((await s.db.query(`SELECT 1 FROM wakeups WHERE lead_id=$1 AND status='pending'`, [s.lead.id])).length).toBe(0);
    const callsAfterHandoff = calls.n;
    await s.tick(10 * D, 3 * H);
    expect(calls.n).toBe(callsAfterHandoff); // strategist is never asked again
    expect(s.adapters.email.sent.length).toBe(2);
    expect(s.notes.length).toBe(1);
    expect((await s.handoffs()).length).toBe(1);
    expect((await s.engine.getLead(s.lead.id))!.status).toBe('ACTIVE');
    expect((await s.events('decision')).filter((e) => e.payload.escalate).length).toBe(0); // no per-wake escalation spam
  });

  it('a strategist that escalates at every wake-up creates ONE handoff and ONE notification', async () => {
    const calls = { n: 0 };
    const s = await replyScenario(alwaysEscalate(calls));
    await s.tick(10 * D, 3 * H);
    expect((await s.handoffs()).length).toBe(1);
    expect(s.notes.filter((n) => n.startsWith('Needs you:')).length).toBe(1);
    expect(calls.n).toBe(1);
    expect((await s.engine.getLead(s.lead.id))!.status).toBe('ACTIVE');
    // the engine-level no-op: a second escalate does not create anything or notify
    const r = await s.engine.openHandoff(s.lead.id, 'again', 'again');
    expect(r.opened).toBe(false);
    expect(s.notes.length).toBe(1);
    expect((await s.events('handoff')).length).toBe(1);
  });

  it('a new inbound while waiting is logged, added to the summary and notified once per 10 minutes; automation stays paused', async () => {
    const calls = { n: 0 };
    const s = await replyScenario(ackAndEscalate(calls));
    const before = calls.n;
    s.advance(2 * MIN);
    await s.engine.handleInbound({ leadId: s.lead.id, channel: 'email', text: 'Any update? Also what is the setup fee?' });
    s.advance(MIN);
    await s.engine.handleInbound({ leadId: s.lead.id, channel: 'email', text: 'Hello?' });
    expect(s.notes.length).toBe(1); // both within 10 minutes of the opening notification
    s.advance(11 * MIN);
    await s.engine.handleInbound({ leadId: s.lead.id, channel: 'email', text: 'Still waiting' });
    expect(s.notes.length).toBe(2);
    expect(s.notes[1]).toContain('Still waiting');
    expect((await s.db.query(`SELECT 1 FROM wakeups WHERE lead_id=$1 AND status='pending'`, [s.lead.id])).length).toBe(0);
    await s.tick(2 * D);
    expect(calls.n).toBe(before);
    const h = (await s.handoffs('open'))[0];
    expect(h.summary).toContain('Any update?');
    expect(h.summary).toContain('Still waiting');
    expect((await s.events('handoff')).filter((e) => e.payload.action === 'inbound').length).toBe(3);
    expect((await s.events('message_received')).length).toBe(4);
  });

  it('persists the triage intent on the message_received event', async () => {
    const s = await replyScenario(ackAndEscalate({ n: 0 }));
    const ev = (await s.events('message_received'))[0]!;
    expect(ev.payload).toMatchObject({ text: REPLY, intent: 'interested', note: 'asks for details' });
  });
});

describe('never close a warm lead', () => {
  it('a complete after a positive, unanswered reply becomes a handoff', async () => {
    const completer: Strategist = async () => ({ actions: [{ type: 'complete', reason: 'no further engagement or reply' }], rationale: 'done' });
    const s = await replyScenario(completer);
    expect((await s.engine.getLead(s.lead.id))!.status).toBe('ACTIVE');
    const hs = await s.handoffs('open');
    expect(hs.length).toBe(1);
    expect(hs[0].reason).toBe('warm reply, not closing');
    expect((await s.events('note')).some((e) => /Not closing this lead/.test(e.payload.text))).toBe(true);
    expect(s.notes.length).toBe(1);
    await s.tick(10 * D, 6 * H);
    expect((await s.engine.getLead(s.lead.id))!.status).toBe('ACTIVE');
  });

  it('unknown intent (older events) counts as unclear, so it is protected too; a stop or booking is not', async () => {
    const s = await setup({ strategist: async () => ({ actions: [{ type: 'complete', reason: 'quiet' }], rationale: 'x' }) });
    await s.engine.log(s.lead.id, 'message_received', 'email', 'in', { text: 'old reply without intent' });
    s.advance(MIN);
    await s.engine.execute((await s.engine.getLead(s.lead.id))!, { type: 'complete', reason: 'quiet' }, await s.engine.buildContext((await s.engine.getLead(s.lead.id))!));
    expect((await s.handoffs('open')).length).toBe(1);
  });

  it('leads that never engaged, or were already answered, can still be completed', async () => {
    const s = await setup();
    const lead = (await s.engine.getLead(s.lead.id))!;
    await s.engine.execute(lead, { type: 'complete', reason: 'cadence finished' }, await s.engine.buildContext(lead));
    expect((await s.engine.getLead(s.lead.id))!.status).toBe('COMPLETED');

    const t = await setup();
    const l2 = (await t.engine.getLead(t.lead.id))!;
    await t.engine.log(l2.id, 'message_received', 'email', 'in', { text: 'ok thanks', intent: 'interested' });
    t.advance(MIN);
    await t.engine.log(l2.id, 'message_sent', 'email', 'out', { body: 'we answered' });
    await t.engine.execute(l2, { type: 'complete', reason: 'done' }, await t.engine.buildContext(l2));
    expect((await t.engine.getLead(l2.id))!.status).toBe('COMPLETED');
  });

  it('after a human resolved the handoff the strategist may complete', async () => {
    const calls = { n: 0 };
    let mode: 'ack' | 'complete' = 'ack';
    const base = ackAndEscalate(calls);
    const s = await replyScenario(async (ctx) => (mode === 'ack' ? base(ctx) : { actions: [{ type: 'complete', reason: 'resolved by the team, nothing more to do' }], rationale: 'done' }));
    mode = 'complete';
    s.advance(5 * MIN);
    expect((await s.engine.resolveHandoff(s.lead.id, 'resume', 'we spoke on the phone, nothing more needed')).ok).toBe(true);
    s.advance(2 * MIN);
    await s.engine.runDueWakeups();
    expect((await s.engine.getLead(s.lead.id))!.status).toBe('COMPLETED');
  });
});

describe('resolving a handoff', () => {
  it('resume: wakes the strategist in 1 minute and it sees the human note', async () => {
    const seen: LeadContext[] = [];
    let mode: 'ack' | 'watch' = 'ack';
    const base = ackAndEscalate({ n: 0 });
    const s = await replyScenario(async (ctx) => { if (mode === 'ack') return base(ctx); seen.push(ctx); return { actions: [{ type: 'schedule_wake', at: new Date(new Date(ctx.now).getTime() + D).toISOString(), reason: 'w' }], rationale: 'ok' }; });
    mode = 'watch';
    s.advance(3 * MIN);
    const r = await s.engine.resolveHandoff(s.lead.id, 'resume', 'Spoke to Riya, send her the brochure tomorrow');
    expect(r.ok).toBe(true);
    expect((await s.handoffs())[0]).toMatchObject({ status: 'resolved', resolution: 'resume' });
    expect((await s.db.query(`SELECT run_at FROM wakeups WHERE lead_id=$1 AND status='pending'`, [s.lead.id])).length).toBe(1);
    await s.engine.runDueWakeups();
    expect(seen.length).toBe(0); // not before a minute has passed
    s.advance(MIN);
    await s.engine.runDueWakeups();
    expect(seen.length).toBe(1);
    const note = seen[0]!.timeline.find((e) => e.kind === 'handoff' && (e.payload as any).action === 'resolved')!;
    expect((note.payload as any).text).toContain('send her the brochure tomorrow');
    // a second resolve is refused: nothing is open any more
    expect((await s.engine.resolveHandoff(s.lead.id, 'resume')).ok).toBe(false);
  });

  it('booked: marks BOOKED with a human booking row and stops everything', async () => {
    const s = await replyScenario(ackAndEscalate({ n: 0 }));
    const at = new Date(T0 + D).toISOString();
    expect((await s.engine.resolveHandoff(s.lead.id, 'booked', 'Thursday 5pm agreed', { startsAt: at })).ok).toBe(true);
    expect((await s.engine.getLead(s.lead.id))!.status).toBe('BOOKED');
    const b = await s.db.query(`SELECT source, starts_at FROM bookings WHERE lead_id=$1`, [s.lead.id]);
    expect(b.length).toBe(1);
    expect(b[0].source).toBe('human');
    expect(new Date(b[0].starts_at).toISOString()).toBe(at);
    expect((await s.handoffs())[0]).toMatchObject({ status: 'resolved', resolution: 'booked' });
    expect((await s.db.query(`SELECT 1 FROM wakeups WHERE lead_id=$1 AND status='pending'`, [s.lead.id])).length).toBe(0);
  });

  it('closed: COMPLETED with an event, no more sends', async () => {
    const s = await replyScenario(ackAndEscalate({ n: 0 }));
    expect((await s.engine.resolveHandoff(s.lead.id, 'closed', 'not a fit')).ok).toBe(true);
    expect((await s.engine.getLead(s.lead.id))!.status).toBe('COMPLETED');
    expect((await s.events('decision')).some((e) => /closed by a human: not a fit/.test(e.payload.completed ?? ''))).toBe(true);
    expect((await s.handoffs())[0]).toMatchObject({ status: 'resolved', resolution: 'closed' });
    await s.tick(3 * D);
    expect(s.adapters.email.sent.length).toBe(2);
  });

  it('dnc: suppresses the identifiers and resolves the handoff as dnc', async () => {
    const s = await replyScenario(ackAndEscalate({ n: 0 }));
    expect((await s.engine.resolveHandoff(s.lead.id, 'dnc')).ok).toBe(true);
    expect((await s.engine.getLead(s.lead.id))!.status).toBe('DNC');
    expect((await s.db.query(`SELECT 1 FROM suppression WHERE identifier='riya@broker.example.com'`)).length).toBe(1);
    expect((await s.handoffs())[0]).toMatchObject({ status: 'resolved', resolution: 'dnc' });
  });

  it('a stop reply during an open handoff goes DNC immediately and resolves the handoff as dnc, with no extra notification', async () => {
    const s = await replyScenario(ackAndEscalate({ n: 0 }));
    const n = s.notes.length;
    s.advance(20 * MIN);
    const r = await s.engine.handleInbound({ leadId: s.lead.id, channel: 'email', text: 'Please stop messaging me' });
    expect(r.handled && r.intent).toBe('dnc');
    expect((await s.engine.getLead(s.lead.id))!.status).toBe('DNC');
    expect((await s.handoffs())[0]).toMatchObject({ status: 'resolved', resolution: 'dnc' });
    expect(s.notes.length).toBe(n);
  });

  it('a booking arriving from elsewhere (Cal.com, voice tool) resolves the open handoff', async () => {
    const s = await replyScenario(ackAndEscalate({ n: 0 }));
    await s.engine.markBooked(s.lead.id, null, 'calcom');
    expect((await s.handoffs())[0]).toMatchObject({ status: 'resolved', resolution: 'booked' });
  });
});

describe('humanReply', () => {
  it('sends a person-written message without the approval queue, logged by: human, and uses the fast-lane', async () => {
    const s = await setup({ approval: 'all' });
    await s.engine.log(s.lead.id, 'message_sent', 'email', 'out', { body: 'ack', tag: 'ack_email' });
    s.advance(13 * MIN);
    await s.engine.handleInbound({ leadId: s.lead.id, channel: 'email', text: REPLY });
    s.advance(MIN);
    const r = await s.engine.humanReply(s.lead.id, 'email', { body: 'Hi Riya, tomorrow 5:30pm works. Pricing attached.' });
    expect(r).toMatchObject({ ok: true, dryRun: true, conversational: true });
    expect(s.adapters.email.sent.at(-1)!.body).toContain('5:30pm');
    expect((await s.db.query(`SELECT 1 FROM approvals`)).length).toBe(0);
    const ev = (await s.events('message_sent')).at(-1)!;
    expect(ev.payload).toMatchObject({ by: 'human', intent: 'human reply', conversational: true, dryRun: true });
  });

  it('refuses DNC and suppressed leads and sends nothing', async () => {
    const s = await setup();
    await s.engine.suppress('riya@broker.example.com', 'email', 'unsubscribed');
    const r = await s.engine.humanReply(s.lead.id, 'email', { body: 'hello' });
    expect(r).toMatchObject({ ok: false });
    expect((r as any).error).toMatch(/suppression/);
    expect(s.adapters.email.sent.length).toBe(0);

    const t = await setup();
    await t.engine.markDnc(t.lead.id, 'asked to stop');
    const r2 = await t.engine.humanReply(t.lead.id, 'email', { body: 'hello' });
    expect(r2).toMatchObject({ ok: false, error: 'lead is DNC' });
    expect(t.adapters.email.sent.length).toBe(0);
  });

  it('keeps the contact window and validates its input', async () => {
    const s = await setup();
    s.advance(14 * H); // 00:30 IST next day
    const r = await s.engine.humanReply(s.lead.id, 'email', { body: 'hello' });
    expect(r).toMatchObject({ ok: false });
    expect((r as any).error).toMatch(/contact window/);
    expect((r as any).retryAt).toBeTruthy();
    expect(await s.engine.humanReply(s.lead.id, 'voice' as any, { body: 'x' })).toMatchObject({ ok: false });
    expect(await s.engine.humanReply(s.lead.id, 'email', { body: '   ' })).toMatchObject({ ok: false });
    expect(await s.engine.humanReply('nope', 'email', { body: 'x' })).toMatchObject({ ok: false });
    expect(s.adapters.email.sent.length).toBe(0);
  });
});

describe('policy and wiring invariants', () => {
  it('a handoff on a lead that is already terminal is a no-op', async () => {
    const s = await setup();
    await s.engine.markDnc(s.lead.id, 'x');
    expect(await s.engine.openHandoff(s.lead.id, 'r', 's')).toEqual({ opened: false, id: null });
  });

  it('the unique index allows only one open handoff per lead, but a new one after resolving', async () => {
    const s = await setup();
    expect((await s.engine.openHandoff(s.lead.id, 'one', 's')).opened).toBe(true);
    await expect(s.db.query(`INSERT INTO handoffs (lead_id, reason) VALUES ($1,'dup')`, [s.lead.id])).rejects.toThrow();
    await s.engine.resolveHandoff(s.lead.id, 'resume');
    expect((await s.engine.openHandoff(s.lead.id, 'two', 's')).opened).toBe(true);
    expect((await s.handoffs()).length).toBe(2);
  });

  it('checkAction is unchanged for automation while nothing was said by the lead', async () => {
    const s = await setup();
    const lead = (await s.engine.getLead(s.lead.id))!;
    await s.engine.log(lead.id, 'message_sent', 'email', 'out', { body: 'ack' });
    s.advance(5 * MIN);
    const v = await checkAction(s.db, lead, { type: 'send_message', channel: 'email', intent: 'x', body: 'y' }, new Date(s.now()), defaultPolicy);
    expect(v).toMatchObject({ ok: false });
  });
});
