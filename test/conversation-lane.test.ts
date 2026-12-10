import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { checkAction, defaultPolicy, conversationalLane, type PolicyConfig } from '../src/policy.js';
import type { Action, Channel, Lead } from '../src/types.js';

const MIN = 60_000, H = 3_600_000;
const T0 = new Date('2026-11-02T05:00:00Z').getTime(); // Mon 10:30 IST

const mail = (channel: Channel = 'email'): Action => ({ type: 'send_message', channel: channel as 'email' | 'whatsapp', intent: 'reply', body: 'hello' });

async function setup(o: { consent?: 'inbound' | 'existing_contact' | 'cold'; inbound?: boolean; policy?: Partial<PolicyConfig>; phone?: string } = {}) {
  const db = await openDb();
  let clock = T0;
  const cfg: PolicyConfig = { ...defaultPolicy, ...(o.policy ?? {}) };
  const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
  const engine = new Engine({ db, adapters, now: () => new Date(clock), policy: cfg });
  const lead = await engine.createLead({
    name: 'Riya', email: 'riya@broker.example.com', phone: o.phone ?? '+919811122233', consent: o.consent ?? 'inbound',
    attrs: o.inbound === false ? {} : { inbound: true }, wakeAt: null,
  });
  const check = (a: Action = mail(), l: Lead = lead) => checkAction(db, l, a, new Date(clock), cfg);
  const sent = (channel: Channel, extra: Record<string, unknown> = {}) => engine.log(lead.id, 'message_sent', channel, 'out', { body: 'x', ...extra });
  const got = (channel: Channel, text = 'reply') => engine.log(lead.id, 'message_received', channel, 'in', { text, intent: 'interested' });
  return { db, engine, lead, cfg, check, sent, got, adapters, advance: (ms: number) => { clock += ms; }, now: () => clock };
}

describe('conversational fast-lane', () => {
  it('EXACT REPRO: ack email at T0, reply at T+13 min, the answer is NOT blocked', async () => {
    const s = await setup();
    await s.sent('email', { tag: 'ack_email' });
    s.advance(13 * MIN);
    await s.got('email', 'Haan interested hun. Kal shaam 5 baje ke baad baat kar sakte hain? Pricing bhi bhej do please.');
    s.advance(MIN);
    // without the inbound message this very same send is held back (inbound spacing is 20 minutes):
    const quiet = await setup();
    await quiet.sent('email');
    quiet.advance(14 * MIN);
    expect(await quiet.check()).toMatchObject({ ok: false, reason: 'too soon after last touch on this channel' });
    // with the reply it goes through, flagged conversational
    expect(await s.check()).toEqual({ ok: true, conversational: true });
  });

  it('is exempt from the same-channel spacing for non-inbound leads too (20 h gap)', async () => {
    const s = await setup({ consent: 'existing_contact', inbound: false });
    await s.sent('email');
    s.advance(10 * MIN);
    expect(await s.check()).toMatchObject({ ok: false });
    await s.got('email');
    s.advance(MIN);
    expect(await s.check()).toEqual({ ok: true, conversational: true });
  });

  it('is exempt from the daily touch cap', async () => {
    const s = await setup({ consent: 'existing_contact', inbound: false }); // cap 2 per day
    await s.sent('whatsapp'); await s.sent('voice' as Channel); // two touches today, neither on email
    s.advance(MIN);
    expect(await s.check(mail('email'))).toMatchObject({ ok: false, reason: 'daily touch cap' });
    await s.got('email');
    s.advance(MIN);
    expect(await s.check(mail('email'))).toEqual({ ok: true, conversational: true });
  });

  it('works after an answered call (a follow-up message), but a call is never conversational', async () => {
    const s = await setup({ consent: 'existing_contact', inbound: false });
    await s.sent('email');
    s.advance(2 * H);
    await s.engine.log(s.lead.id, 'call_ended', 'voice', 'in', { answered: true, transcript: 'user: send me details' });
    s.advance(MIN);
    expect(await s.check(mail('email'))).toEqual({ ok: true, conversational: true });
    expect(await s.check({ type: 'place_call', objective: 'call again' })).toEqual({ ok: true }); // allowed on the normal rules, never flagged conversational
    await s.engine.log(s.lead.id, 'call_placed', 'voice', 'out', { objective: 'x' });
    expect(await s.check({ type: 'place_call', objective: 'call again' })).toMatchObject({ ok: false, reason: 'daily touch cap' }); // still the normal rules
  });

  it('does NOT apply without an inbound message, on another channel, when stale, or once we have answered', async () => {
    const none = await setup();
    await none.sent('email');
    none.advance(5 * MIN);
    expect(await none.check()).toMatchObject({ ok: false });

    const other = await setup();
    await other.sent('email');
    other.advance(5 * MIN);
    await other.got('whatsapp'); // wrote on WhatsApp, we answer by email: the email spacing still applies
    other.advance(MIN);
    expect(await other.check(mail('email'))).toMatchObject({ ok: false, reason: 'too soon after last touch on this channel' });

    const stale = await setup({ consent: 'existing_contact', inbound: false });
    await stale.got('email');
    stale.advance(23 * H);
    await stale.sent('whatsapp'); await stale.sent('whatsapp'); // two touches in the last 24h: daily cap
    stale.advance(2 * H); // the reply is now 25 hours old
    expect((await conversationalLane(stale.db, stale.lead, 'email', new Date(stale.now()), stale.cfg)).eligible).toBe(false);

    const answered = await setup();
    await answered.got('email');
    answered.advance(MIN);
    await answered.sent('email'); // we answered
    answered.advance(MIN);
    expect((await conversationalLane(answered.db, answered.lead, 'email', new Date(answered.now()), answered.cfg)).eligible).toBe(false);
    expect(await answered.check()).toMatchObject({ ok: false, reason: 'too soon after last touch on this channel' });
  });

  it('still enforces status, suppression, DND, contact window and the total-touch cap', async () => {
    const dnc = await setup();
    await dnc.sent('email'); dnc.advance(MIN); await dnc.got('email'); dnc.advance(MIN);
    await dnc.engine.suppress('riya@broker.example.com', 'email', 'unsub');
    expect(await dnc.check()).toMatchObject({ ok: false, reason: 'identifier on suppression list' });

    const status = await setup();
    await status.got('email');
    await status.db.query(`UPDATE leads SET status='DNC' WHERE id=$1`, [status.lead.id]);
    expect(await status.check(mail(), (await status.engine.getLead(status.lead.id))!)).toMatchObject({ ok: false, reason: 'lead is DNC' });

    const dnd = await setup();
    await dnd.got('whatsapp');
    await dnd.db.query(`INSERT INTO dnd_numbers (phone) VALUES ('+919811122233')`);
    expect(await dnd.check(mail('whatsapp'))).toMatchObject({ ok: false });
    expect((await dnd.check(mail('whatsapp')) as any).reason).toMatch(/not usable/);

    const night = await setup();
    await night.sent('email'); await night.got('email');
    night.advance(14 * H); // 00:30 IST
    const v = await night.check();
    expect(v).toMatchObject({ ok: false, reason: 'outside contact window' });

    const total = await setup({ policy: { maxTotalTouches: 3 } });
    await total.sent('email'); await total.sent('email'); await total.sent('email');
    total.advance(MIN);
    await total.got('email');
    total.advance(MIN);
    expect(await total.check()).toMatchObject({ ok: false, reason: 'max total touches reached' });
  });

  it('keeps the email inbox daily cap', async () => {
    const s = await setup({ policy: { emailDailyCapPerInbox: 1 } });
    await s.sent('email'); s.advance(MIN); await s.got('email'); s.advance(MIN);
    expect(await s.check()).toMatchObject({ ok: false, reason: 'email inbox daily cap' });
  });

  describe('WhatsApp throttle still applies to a conversational reply', () => {
    const wa = async (policy: Partial<PolicyConfig> = {}) => {
      const s = await setup({ consent: 'existing_contact', inbound: false, policy });
      await s.got('whatsapp', 'send me details'); s.advance(MIN);
      return s;
    };
    it('is allowed when the account is healthy', async () => {
      const s = await wa();
      expect(await s.check(mail('whatsapp'))).toEqual({ ok: true, conversational: true });
    });
    it('120 s spacing between any two WhatsApp sends', async () => {
      const s = await wa();
      const other = await s.engine.createLead({ name: 'Other', phone: '+919822233344', consent: 'existing_contact', wakeAt: null });
      await s.engine.log(other.id, 'message_sent', 'whatsapp', 'out', { body: 'x' }); // 60 s ago
      expect(await s.check(mail('whatsapp'))).toMatchObject({ ok: false, reason: 'whatsapp spacing between sends' });
      s.advance(2 * MIN);
      expect(await s.check(mail('whatsapp'))).toMatchObject({ ok: true });
    });
    it('daily cap by account age', async () => {
      const s = await wa();
      const other = await s.engine.createLead({ name: 'Other', phone: '+919822233344', consent: 'existing_contact', wakeAt: null });
      for (let i = 0; i < 5; i++) await s.engine.log(other.id, 'message_sent', 'whatsapp', 'out', { body: 'x' });
      s.advance(10 * MIN);
      expect(await s.check(mail('whatsapp'))).toMatchObject({ ok: false, reason: 'whatsapp daily cap for account age' });
    });
    it('repeated send errors pause WhatsApp', async () => {
      const s = await wa();
      for (let i = 0; i < 3; i++) await s.engine.log(s.lead.id, 'error', 'whatsapp', 'out', { error: 'boom' });
      expect((await s.check(mail('whatsapp')) as any).reason).toMatch(/whatsapp paused: repeated send errors/);
    });
    it('the lifetime per-lead WhatsApp limit still holds', async () => {
      const s = await wa({ whatsappMaxPerLead: 1 });
      await s.engine.log(s.lead.id, 'message_sent', 'whatsapp', 'out', { body: 'old' });
      await s.got('whatsapp', 'and another thing');
      s.advance(5 * MIN);
      expect(await s.check(mail('whatsapp'))).toMatchObject({ ok: false, reason: 'max whatsapp messages for this lead reached' });
    });
  });

  describe('maxConversationalRepliesPer24h', () => {
    it('defaults to 6 and is configurable', () => {
      expect(defaultPolicy.maxConversationalRepliesPer24h).toBe(6);
    });
    it('after N fast-lane replies in 24h, the next reply goes back to the normal rules and says why', async () => {
      const s = await setup({ consent: 'existing_contact', inbound: false });
      for (let i = 0; i < 6; i++) {
        await s.got('email', `message ${i}`);
        s.advance(MIN);
        const r = await s.engine.humanReply(s.lead.id, 'email', { body: `answer ${i}` });
        expect(r, `reply ${i}`).toMatchObject({ ok: true, conversational: true });
        s.advance(MIN);
      }
      await s.got('email', 'one more');
      s.advance(MIN);
      const r7 = await s.engine.humanReply(s.lead.id, 'email', { body: 'answer 7' });
      expect(r7).toMatchObject({ ok: false });
      expect((r7 as any).error).toMatch(/conversation reply cap reached \(6 per 24h\)/);
      expect(s.adapters.email.sent.length).toBe(6);
      // 24 hours later the lane is open again
      s.advance(25 * H);
      await s.got('email', 'back again');
      s.advance(MIN);
      expect(await s.engine.humanReply(s.lead.id, 'email', { body: 'welcome back' })).toMatchObject({ ok: true });
    });
    it('a lower configured cap is honoured', async () => {
      const s = await setup({ consent: 'existing_contact', inbound: false, policy: { maxConversationalRepliesPer24h: 1 } });
      await s.got('email'); s.advance(MIN);
      expect(await s.engine.humanReply(s.lead.id, 'email', { body: 'a' })).toMatchObject({ ok: true });
      s.advance(MIN); await s.got('email'); s.advance(MIN);
      expect(await s.engine.humanReply(s.lead.id, 'email', { body: 'b' })).toMatchObject({ ok: false });
    });
  });
});

