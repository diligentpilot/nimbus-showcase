import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { openDb } from '../src/db.js';
import { Engine, type EngineDeps } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { defaultPolicy, type PolicyConfig } from '../src/policy.js';
import { ingestLead, extractFields, parseIntakeBody, checkLeadsSecret } from '../src/ops/leads-intake.js';
import { buildInboundSpeed, computeSpeed, percentile, median } from '../src/ops/analytics.js';
import { exactWindowStart } from '../src/inbound.js';
import { parseQualification } from '../src/qualification.js';
import { parseVoiceWebhook } from '../src/voice/webhook.js';
import { parseSarvamWebhook } from '../src/channels/sarvam.js';
import { buildVoicePrompt, callVariables, voiceAgentDefinition } from '../src/voice/agent.js';
import { sarvamInputVariables, sarvamPrompt } from '../src/voice/sarvam-prompt.js';
import { buildApp } from '../src/server.js';
import { fieldDataToObject, parseLeadgenChanges, verifyMetaSignature, verifyMetaChallenge, graphLeadUrl } from '../src/ops/meta-leads.js';
import { playbookSection, qualificationQuestions, ackTemplate } from '../src/playbook.js';
import type { LeadContext } from '../src/types.js';

const MIN = 60_000, H = 3_600_000;
const T0 = new Date('2026-11-02T05:00:00Z').getTime(); // Mon 10:30 IST, inside the window
const PHONE = '+919876500001';

async function setup(o: Partial<EngineDeps> & { t0?: number; policy?: PolicyConfig } = {}) {
  const db = await openDb();
  let clock = o.t0 ?? T0;
  const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
  const policy = o.policy ?? defaultPolicy;
  const engine = new Engine({ db, adapters, now: () => new Date(clock), inbound: { business: 'Acme Realty', founder: 'Ravi' }, ...o, policy });
  // Jump from wake to wake until `target` (cheap time travel).
  const advanceTo = async (target: number) => {
    for (let i = 0; i < 500; i++) {
      const r = await db.query(`SELECT min(run_at) AS t FROM wakeups WHERE status='pending'`);
      const t = r[0]?.t ? new Date(r[0].t).getTime() : Infinity;
      if (t > target) break;
      clock = Math.max(clock, t);
      await engine.runDueWakeups();
    }
    clock = Math.max(clock, target);
  };
  const submit = async (extra: Record<string, unknown> = {}, opts: { consent?: 'inbound' | 'existing_contact' } = {}) => {
    const r = await ingestLead({ engine, policy }, extractFields({ name: 'Asha Rao', phone: '98765 00001', email: 'asha@acme.in', company: 'Acme', ...extra }), { defaultSource: 'webhook', ...opts });
    if (r.leadId && r.contactable && !r.duplicate) await engine.runWakeupsFor(r.leadId);
    return r;
  };
  const events = async (id: string, kind?: string) => (await db.query(`SELECT * FROM events WHERE lead_id=$1 ${kind ? 'AND kind=$2' : ''} ORDER BY id`, kind ? [id, kind] : [id])) as any[];
  return { db, engine, adapters, advanceTo, submit, events, now: () => clock, setClock: (t: number) => (clock = t) };
}

describe('inbound cadence (time travel)', () => {
  it('calls at 0, emails at 0, WhatsApp at +2 min only after an unanswered call, then retries, morning, day 3, complete', async () => {
    const s = await setup();
    const r = await s.submit();
    expect(r).toMatchObject({ duplicate: false, contactable: true });
    const id = r.leadId!;
    expect(s.adapters.voice.sent.length).toBe(1);
    expect(s.adapters.email.sent.length).toBe(1);
    expect(s.adapters.whatsapp.sent.length).toBe(0);
    expect(s.adapters.voice.sent[0]!.objective).toContain('AI assistant');
    expect(s.adapters.email.sent[0]!.body).toContain('Acme Realty');
    const placed = (await s.events(id, 'call_placed'))[0];
    expect(new Date(placed.ts).getTime()).toBe(T0);

    // provider reports "no answer" after 40 s
    await s.advanceTo(T0 + 40_000);
    await s.engine.handleCallEnded({ leadId: id, transcript: '', answered: false });
    await s.advanceTo(T0 + 110_000);
    expect(s.adapters.whatsapp.sent.length).toBe(0); // not before +2 min
    await s.advanceTo(T0 + 125_000);
    expect(s.adapters.whatsapp.sent.length).toBe(1);
    expect(s.adapters.whatsapp.sent[0]!.body).toMatch(/Reply STOP/);
    const wa = (await s.events(id, 'message_sent')).find((e) => e.channel === 'whatsapp');
    expect(new Date(wa.ts).getTime() - T0).toBeGreaterThanOrEqual(120_000);
    expect(new Date(wa.ts).getTime() - T0).toBeLessThan(150_000);

    await s.advanceTo(T0 + 31 * MIN);
    expect(s.adapters.voice.sent.length).toBe(2);
    await s.advanceTo(T0 + 4 * H + MIN);
    expect(s.adapters.voice.sent.length).toBe(3);
    // next morning 09:00 IST (03:30Z) = WhatsApp (2nd of max 3)
    const morning = Date.parse('2026-11-03T03:30:00Z');
    await s.advanceTo(morning - MIN);
    expect(s.adapters.whatsapp.sent.length).toBe(1);
    await s.advanceTo(morning + MIN);
    expect(s.adapters.whatsapp.sent.length).toBe(2);
    // day 3 final attempt, then completion
    await s.advanceTo(Date.parse('2026-11-05T05:30:00Z'));
    expect(s.adapters.voice.sent.length).toBe(4);
    await s.advanceTo(Date.parse('2026-11-06T05:30:00Z'));
    expect((await s.engine.getLead(id))!.status).toBe('COMPLETED');
    expect((await s.engine.getLead(id))!.attrs.first_touch_attempt_at).toBe(new Date(T0).toISOString());
  });

  it('with voice unavailable (DND) the WhatsApp acknowledgement goes immediately', async () => {
    const s = await setup();
    await s.db.query(`INSERT INTO dnd_numbers (phone) VALUES ('${PHONE}')`);
    const r = await s.submit();
    expect(s.adapters.voice.sent.length).toBe(0);
    expect(s.adapters.whatsapp.sent.length).toBe(0); // DND blocks WhatsApp too: email only
    expect(s.adapters.email.sent.length).toBe(1);
    expect((await s.engine.getLead(r.leadId!))!.status).not.toBe('DNC');
  });

  it('ALLOW_INBOUND_DND_CALLS lets a DND enquirer be called (not WhatsApped); default blocks it', async () => {
    const s = await setup({ policy: { ...defaultPolicy, allowInboundDndCalls: true } });
    await s.db.query(`INSERT INTO dnd_numbers (phone) VALUES ('${PHONE}')`);
    await s.submit();
    expect(s.adapters.voice.sent.length).toBe(1);
    expect(s.adapters.whatsapp.sent.length).toBe(0);
    expect(defaultPolicy.allowInboundDndCalls).toBe(false);
  });

  it('out of hours: no contact, SLA clock starts at window start, both timestamps stored', async () => {
    const received = Date.parse('2026-11-02T17:30:00Z'); // 23:00 IST
    const s = await setup({ t0: received });
    const r = await s.submit();
    const id = r.leadId!;
    expect(s.adapters.voice.sent.length + s.adapters.email.sent.length).toBe(0);
    const lead = (await s.engine.getLead(id))!;
    expect(lead.attrs.received_at).toBe(new Date(received).toISOString());
    expect(lead.attrs.sla_start_at).toBe('2026-11-03T03:30:00.000Z'); // exactly 09:00 IST
    expect(JSON.stringify(await s.events(id, 'note'))).toContain('outside the contact window');
    await s.advanceTo(Date.parse('2026-11-03T03:29:00Z'));
    expect(s.adapters.voice.sent.length).toBe(0);
    await s.advanceTo(Date.parse('2026-11-03T03:31:00Z'));
    expect(s.adapters.voice.sent.length).toBe(1);
    const l2 = (await s.engine.getLead(id))!;
    const sp = await buildInboundSpeed(s.db, {}, new Date(Date.parse('2026-11-03T04:00:00Z')));
    expect(sp.leads).toBe(1);
    expect(sp.attempted).toBe(1);
    // measured from window start, not from the 23:00 arrival
    expect(Date.parse(l2.attrs.first_touch_attempt_at as string) - Date.parse(l2.attrs.sla_start_at as string)).toBeLessThan(90_000);
    expect(sp.within5minPct).toBe(100);
  });

  it('a WhatsApp throttle block degrades to email instead of stalling (next-morning step)', async () => {
    const s = await setup({ policy: { ...defaultPolicy, whatsappMaxPerLead: 1 } });
    const r = await s.submit();
    await s.advanceTo(Date.parse('2026-11-03T03:31:00Z'));
    expect(s.adapters.whatsapp.sent.length).toBe(1); // the +2..5 min acknowledgement used the lead's only WhatsApp
    const sent = await s.events(r.leadId!, 'message_sent');
    expect(sent.map((e) => [e.channel, e.payload.tag])).toEqual([['email', 'ack_email'], ['whatsapp', 'ack_whatsapp'], ['email', 'morning']]);
    expect(JSON.stringify(await s.events(r.leadId!, 'policy_block'))).toMatch(/max whatsapp/);
    await s.advanceTo(Date.parse('2026-11-06T05:30:00Z'));
    expect((await s.engine.getLead(r.leadId!))!.status).toBe('COMPLETED'); // never stalled
  });

  it('when WhatsApp is blocked for the +2 min acknowledgement the email ack already covers it and the cadence carries on', async () => {
    const s = await setup({ policy: { ...defaultPolicy, whatsappMaxPerLead: 0 } });
    const r = await s.submit();
    await s.advanceTo(T0 + 31 * MIN);
    expect(s.adapters.whatsapp.sent.length).toBe(0);
    expect(s.adapters.email.sent.length).toBe(1);
    expect(s.adapters.voice.sent.length).toBe(2); // call_2 still fired
    expect((await s.events(r.leadId!, 'policy_block')).length).toBeLessThan(3); // not retried in a loop
  });

  it('a stop request mid-flow ends everything', async () => {
    const s = await setup();
    const r = await s.submit();
    await s.advanceTo(T0 + 30_000);
    await s.engine.handleCallEnded({ leadId: r.leadId!, transcript: 'user: please do not call me again', answered: true });
    const before = s.adapters.voice.sent.length + s.adapters.email.sent.length + s.adapters.whatsapp.sent.length;
    await s.advanceTo(T0 + 5 * 24 * H);
    expect(s.adapters.voice.sent.length + s.adapters.email.sent.length + s.adapters.whatsapp.sent.length).toBe(before);
    expect((await s.engine.getLead(r.leadId!))!.status).toBe('DNC');
  });

  it('a booking ends everything', async () => {
    const s = await setup();
    const r = await s.submit();
    await s.advanceTo(T0 + MIN);
    await s.engine.markBooked(r.leadId!, '2026-11-04T10:00:00Z', 'voice');
    const before = s.adapters.voice.sent.length + s.adapters.whatsapp.sent.length;
    await s.advanceTo(T0 + 5 * 24 * H);
    expect(s.adapters.voice.sent.length + s.adapters.whatsapp.sent.length).toBe(before);
  });

  it('someone who answered gets no more calls, only one recap next morning', async () => {
    const s = await setup();
    const r = await s.submit();
    await s.advanceTo(T0 + 60_000);
    await s.engine.handleCallEnded({ leadId: r.leadId!, transcript: 'user: yes tell me more\nassistant: sure', answered: true });
    expect((await s.engine.getLead(r.leadId!))!.attrs.first_connected_at).toBeTruthy();
    await s.advanceTo(T0 + 3 * 24 * H);
    expect(s.adapters.voice.sent.length).toBe(1);
    expect(s.adapters.whatsapp.sent.length).toBe(1); // recap, not the "unanswered" ack
    expect(s.adapters.whatsapp.sent[0]!.body).toContain('thanks for speaking');
  });

  it('an inbound lead marked with a CSV "source" column is NOT treated as inbound (only attrs.inbound is)', async () => {
    const s = await setup();
    const lead = await s.engine.createLead({ name: 'Cold', email: 'c@x.in', consent: 'cold', attrs: { source: 'bought_list' } });
    await s.engine.runWakeupsFor(lead.id);
    expect(s.adapters.voice.sent.length).toBe(0);
    expect(s.adapters.email.sent.length).toBe(1); // the normal cold cadence step 1
    expect(JSON.stringify(await s.events(lead.id, 'call_placed'))).not.toContain('first_call');
  });
});

describe('first touch is deterministic; research and LLM come after', () => {
  it('no strategist / writer / researcher call happens before the call is placed', async () => {
    const order: string[] = [];
    const strategist = async () => { order.push('strategist'); return { actions: [{ type: 'schedule_wake' as const, at: new Date(T0 + 24 * H).toISOString(), reason: 'x' }], rationale: 'llm' }; };
    const writer = async () => { order.push('writer'); return { body: 'x' }; };
    const researcher = async () => { order.push('researcher'); return null; };
    const s = await setup({ strategist, writer, researcher });
    const placeCall = s.adapters.voice.placeCall.bind(s.adapters.voice);
    s.adapters.voice.placeCall = async (l, o) => { order.push('call'); return placeCall(l, o); };
    s.adapters.email.send = ((orig) => async (l: any, m: any) => { order.push('email'); return orig(l, m); })(s.adapters.email.send.bind(s.adapters.email));
    await s.submit();
    await s.engine.idle();
    expect(order.slice(0, 2)).toEqual(['call', 'email']);
    expect(order.indexOf('researcher')).toBeGreaterThan(order.indexOf('email')); // background, after the first touch
    expect(order).not.toContain('writer');
    expect(order).not.toContain('strategist');
    // after the first touch is complete the normal strategist takes over for later wakes
    await s.advanceTo(T0 + 31 * MIN);
    expect(order).toContain('strategist');
    expect(order).not.toContain('writer');
  });
});

describe('INBOUND_AUTO_FIRST_TOUCH and approvals', () => {
  const pending = async (db: any) => (await db.query(`SELECT action FROM approvals WHERE status='pending' ORDER BY id`)).map((r: any) => r.action.tag);
  it('off (default): the first touch waits in the approval queue, nothing is sent', async () => {
    const s = await setup({ approval: 'all' });
    await s.submit();
    expect(s.adapters.voice.sent.length + s.adapters.email.sent.length).toBe(0);
    expect(await pending(s.db)).toEqual(['first_call', 'ack_email']);
    // approving the call places it and stamps the first attempt at approval time
    s.setClock(T0 + 5 * MIN);
    const id = (await s.db.query(`SELECT id FROM approvals ORDER BY id LIMIT 1`))[0].id;
    await s.engine.approve(Number(id));
    expect(s.adapters.voice.sent.length).toBe(1);
  });
  it('on: call and acknowledgement templates skip approval; the next steps still follow APPROVAL_MODE', async () => {
    const s = await setup({ approval: 'all', inbound: { business: 'Acme Realty', autoFirstTouch: true } });
    await s.submit();
    expect(s.adapters.voice.sent.length).toBe(1);
    expect(s.adapters.email.sent.length).toBe(1);
    expect(await pending(s.db)).toEqual([]);
    await s.advanceTo(T0 + 6 * MIN); // WhatsApp acknowledgement is part of the first touch
    expect(s.adapters.whatsapp.sent.length).toBe(1);
    await s.advanceTo(T0 + 31 * MIN);
    expect(s.adapters.voice.sent.length).toBe(1); // second call needs approval
    expect(await pending(s.db)).toEqual(['call_2']);
  });
  it('on, but consent is not "inbound" (operator test lead unticked): still supervised', async () => {
    const s = await setup({ approval: 'all', inbound: { business: 'Acme', autoFirstTouch: true } });
    await s.submit({}, { consent: 'existing_contact' });
    expect(s.adapters.voice.sent.length).toBe(0);
    expect((await pending(s.db)).length).toBe(2);
  });
  it('policy still gates an auto first touch (suppressed number is never called)', async () => {
    const s = await setup({ approval: 'all', inbound: { business: 'Acme', autoFirstTouch: true } });
    await s.engine.suppress(PHONE, 'phone', 'earlier stop');
    const r = await s.submit();
    expect(r.contactable).toBe(false);
    expect(s.adapters.voice.sent.length).toBe(0);
  });
});

describe('intake semantics', () => {
  it('duplicate within 24h adds a note, does not restart the cadence; after 24h a new lead is created', async () => {
    const s = await setup();
    const a = await s.submit();
    const b = await s.submit({ message: 'Still interested in 2BHK' });
    expect(b).toMatchObject({ duplicate: true, leadId: a.leadId });
    expect((await s.events(a.leadId!, 'note')).some((e) => /again/.test(e.payload.text) && e.payload.text.includes('2BHK'))).toBe(true);
    expect(s.adapters.voice.sent.length).toBe(1);
    expect((await s.db.query(`SELECT count(*)::int AS n FROM leads`))[0].n).toBe(1);
    // same person by email only
    expect((await s.submit({ phone: undefined })).duplicate).toBe(true);
    s.setClock(T0 + 25 * H);
    expect((await s.submit()).duplicate).toBe(false);
  });
  it('external id is idempotent even across 24h and different phone numbers', async () => {
    const s = await setup();
    const a = await s.submit({ lead_id: 'fb-123' });
    s.setClock(T0 + 30 * H);
    const b = await s.submit({ lead_id: 'fb-123', phone: '9876500002', email: 'other@x.in' });
    expect(b).toMatchObject({ duplicate: true, leadId: a.leadId });
    expect((await s.engine.getLead(a.leadId!))!.attrs.external_id).toBe('fb-123');
  });
  it('a re-submission by someone who asked to stop is never contacted', async () => {
    const s = await setup();
    const a = await s.submit();
    await s.engine.handleInbound({ leadId: a.leadId!, channel: 'whatsapp', text: 'STOP' });
    const sent = () => s.adapters.voice.sent.length + s.adapters.email.sent.length + s.adapters.whatsapp.sent.length;
    const n = sent();
    expect((await s.submit()).duplicate).toBe(true); // within 24 h
    s.setClock(T0 + 3 * 24 * H);
    const c = await s.submit(); // later: new lead record, dead on arrival
    expect(c).toMatchObject({ duplicate: false, contactable: false });
    await s.advanceTo(T0 + 6 * 24 * H);
    expect(sent()).toBe(n);
    expect((await s.engine.getLead(c.leadId!))!.status).toBe('COMPLETED');
  });
  it('stores consent evidence and campaign/form ids, normalises phones, rejects unusable input', async () => {
    const s = await setup();
    const r = await s.submit({ consent_text: 'I agree to be contacted', form_id: 'F9', utm_campaign: 'diwali', source: 'Google Form!' });
    const l = (await s.engine.getLead(r.leadId!))!;
    expect(l.consent).toBe('inbound');
    expect(l.phone).toBe(PHONE);
    expect(l.attrs).toMatchObject({ inbound: true, source: 'google_form', consent_text: 'I agree to be contacted', form_id: 'F9', utm_campaign: 'diwali' });
    expect(l.attrs.consent_evidence).toMatchObject({ consent_text: 'I agree to be contacted', source: 'google_form', form_id: 'F9' });
    expect(l.attrs.received_at).toBe(new Date(T0).toISOString());
    expect(l.attrs.sla_start_at).toBe(new Date(T0).toISOString());
    const bad = await ingestLead({ engine: s.engine, policy: defaultPolicy }, extractFields({ name: 'X', phone: '12345' }));
    expect(bad).toMatchObject({ ok: false, status: 422 });
    const none = await ingestLead({ engine: s.engine, policy: defaultPolicy }, extractFields({ name: 'X' }));
    expect(none).toMatchObject({ ok: false, status: 422 });
  });
  it('form fields cannot set internal attrs', () => {
    const f = extractFields({ name: 'A', phone: '9876543210', inbound: 'false', qualification: 'hacked', received_at: 'x', first_touch_attempt_at: 'x' });
    expect(Object.keys(f.extras)).toEqual([]);
  });
  it('accepts common aliases and both body formats', () => {
    const f = extractFields({ full_name: 'Ravi K', mobile: '+91 98765 43210', email_address: 'R@X.in', company_name: 'RK', 'Interested In': '3BHK', comments: 'hello', city: 'Pune' });
    expect(f).toMatchObject({ name: 'Ravi K', phone: '+91 98765 43210', email: 'R@X.in', company: 'RK' });
    expect(f.extras).toEqual({ interest: '3BHK', message: 'hello', city: 'Pune' });
    expect(extractFields({ first_name: 'A', last_name: 'B', phone_number: '1' }).name).toBe('A B');
    expect(parseIntakeBody('name=A+B&mobile=98765&utm_source=fb', 'application/x-www-form-urlencoded')).toEqual({ name: 'A B', mobile: '98765', utm_source: 'fb' });
    expect(parseIntakeBody('{"name":"A"}', 'application/json')).toEqual({ name: 'A' });
    expect(parseIntakeBody('[1]', 'application/json')).toBeNull();
    expect(parseIntakeBody('', undefined)).toBeNull();
  });
});

describe('metrics maths', () => {
  it('median, p90 (nearest rank) and within-window percentages; unattempted leads count as misses', () => {
    const t = 1_000_000;
    const rows = [10, 20, 30, 40, 50, 60, 100, 200, 400, 1000].map((s) => ({ slaStart: t, firstAttempt: t + s * 1000 }));
    const sp = computeSpeed([...rows, { slaStart: t, firstAttempt: null }, { slaStart: t + 9e9, firstAttempt: null }], t + 5000_000);
    expect(sp).toMatchObject({ leads: 11, pending: 1, attempted: 10, medianSec: 55, p90Sec: 400 });
    expect(sp.within1minPct).toBe(54.5); // 6 of 11
    expect(sp.within5minPct).toBe(72.7); // 8 of 11
    expect(median([1, 2, 3])).toBe(2);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9);
    expect(computeSpeed([], 0).medianSec).toBeNull();
  });
  it('buildInboundSpeed: answer rate, qualification rate and meetings come from events', async () => {
    const s = await setup();
    const a = await s.submit();
    const b = await s.submit({ name: 'B', phone: '9876500002', email: 'b@acme.in' });
    await s.engine.handleCallEnded({ leadId: a.leadId!, transcript: 'user: hi', answered: true, qualification: { summary: 'wants 2BHK', interestLevel: 'high', budget: '80L' } });
    await s.engine.handleCallEnded({ leadId: b.leadId!, transcript: '', answered: false });
    await s.engine.markBooked(a.leadId!, null, 'voice');
    const sp = await buildInboundSpeed(s.db, {}, new Date(T0 + H));
    expect(sp).toMatchObject({ leads: 2, attempted: 2, callsPlaced: 2, callsEnded: 2, callsAnswered: 1, answerRate: 50, qualified: 1, qualificationRate: 100, meetings: 1, within1minPct: 100 });
    expect(sp.medianSec).toBe(0);
  });
  it('exactWindowStart returns the window start to the minute', () => {
    expect(exactWindowStart(new Date('2026-11-02T17:37:21Z'), defaultPolicy).toISOString()).toBe('2026-11-03T03:30:00.000Z');
    const inside = new Date(T0);
    expect(exactWindowStart(inside, defaultPolicy)).toBe(inside);
  });
});

describe('qualification', () => {
  it('parses the output variables, ignores empty, normalises interest', () => {
    expect(parseQualification({ qualification_summary: ' Wants 2BHK ', interest_level: 'Hot', budget: '80 lakh', timeline: '3 months', notes: 'n' })).toEqual({ summary: 'Wants 2BHK', interestLevel: 'high', budget: '80 lakh', timeline: '3 months', notes: 'n' });
    expect(parseQualification({ notes: 'only notes' })).toBeUndefined();
    expect(parseQualification({ interest_level: 'not interested' })!.interestLevel).toBe('none');
    expect(parseQualification({})).toBeUndefined();
  });
  it('Bolna webhook: qualification from extracted_data; old payloads still parse', () => {
    const body = (ex: any) => JSON.stringify({ status: 'completed', transcript: 'user: hi', user_data: { lead_id: 'L1' }, extracted_data: ex });
    const c = parseVoiceWebhook(body({ interest: 'interested', qualification_summary: 'Wants 3BHK', interest_level: 'high', budget: '1 Cr', timeline: 'this year' }), {}, {} as any)!;
    expect(c.qualification).toMatchObject({ summary: 'Wants 3BHK', interestLevel: 'high', budget: '1 Cr', timeline: 'this year' });
    const old = parseVoiceWebhook(body({ dnc_requested: false, interest: 'interested', summary: 's' }), {}, {} as any)!;
    expect(old.qualification).toBeUndefined();
    expect(old.answered).toBe(true);
  });
  it('Sarvam webhook: qualification from final/output variables; old payloads still parse', () => {
    const env = { SARVAM_WEBHOOK_SECRET: 's' };
    const q = new URLSearchParams('secret=s');
    const body = (vars: any) => JSON.stringify({ status: 'connected', duration: 60, metadata: { lead_id: 'L1' }, attempt_id: 'a1', interaction_transcript: [{ role: 'user', en_text: 'hello' }], final_agent_variables: vars });
    const c = parseSarvamWebhook(body({ qualification_summary: 'Clinic visit', interest_level: 'medium', budget: '5k', timeline: 'next week', notes: 'n' }), {}, q, env)!;
    expect(c.qualification).toMatchObject({ summary: 'Clinic visit', interestLevel: 'medium', budget: '5k', timeline: 'next week' });
    expect(parseSarvamWebhook(body({ do_not_contact: 'no', interest: 'interested', notes: 'x' }), {}, q, env)!.qualification).toBeUndefined();
  });
  it('is stored on the lead and the timeline, and included in the founder alert on booking (both orders)', async () => {
    const alerts: string[] = [];
    const s = await setup({ notify: (t) => { alerts.push(t); } });
    const a = await s.submit();
    await s.engine.handleCallEnded({ leadId: a.leadId!, transcript: 'user: yes', answered: true, qualification: { summary: 'Wants 2BHK', interestLevel: 'high', budget: '80L', timeline: '3 months' } });
    expect((await s.engine.getLead(a.leadId!))!.attrs.qualification).toMatchObject({ budget: '80L', interestLevel: 'high' });
    expect((await s.events(a.leadId!, 'call_ended'))[0].payload.qualification.summary).toBe('Wants 2BHK');
    await s.engine.markBooked(a.leadId!, '2026-11-04T10:00:00Z', 'calcom');
    expect(alerts.find((x) => x.startsWith('BOOKED'))).toContain('interest: high; budget: 80L; timeline: 3 months');
    // booked mid-call by the tool, answers arrive when the call ends
    const b = await s.submit({ name: 'B', phone: '9876500002', email: 'b@acme.in' });
    await s.engine.markBooked(b.leadId!, '2026-11-04T11:00:00Z', 'voice');
    await s.engine.handleCallEnded({ leadId: b.leadId!, transcript: 'user: ok', answered: true, qualification: { summary: 'Villa', interestLevel: 'high' } });
    expect(alerts.some((x) => x.startsWith('Qualification for B') && x.includes('Villa'))).toBe(true);
  });
  it('voice prompts: inbound mode discloses AI first, asks playbook questions; outbound text unchanged', () => {
    const pb = '## Qualification questions\n- Which city?\n- Own or rent?\n\n## Inbound acknowledgement\nHi {name}, {business} here.';
    const ctx = (inbound: boolean): LeadContext => ({
      lead: { id: 'L', name: 'Asha', company: null, email: null, phone: '+919876500001', status: 'ACTIVE', consent: 'inbound', createdAt: '', attrs: inbound ? { inbound: true, interest: '2BHK' } : {} },
      timeline: [], now: '2026-11-02T05:00:00Z', stepsDone: { email: 0, whatsapp: 0, voice: 0 }, channelsAvailable: ['voice'], playbook: pb,
    });
    const env = { COMPANY_NAME: 'Acme Realty', FOUNDER_NAME: 'Ravi' } as any;
    const p = buildVoicePrompt(ctx(true), 'obj', env);
    expect(p).toContain('INBOUND ENQUIRY MODE');
    expect(p).toContain('AI assistant calling on behalf of Acme Realty about the enquiry');
    expect(p).toContain('1. Which city? 2. Own or rent?');
    expect(p).toContain('interest: 2BHK');
    expect(p).toContain('qualification_summary');
    expect(buildVoicePrompt(ctx(false), 'obj', env)).not.toContain('INBOUND ENQUIRY MODE');
    expect(callVariables(ctx(false), 'o', env).call_mode).toBe('outbound');
    expect(qualificationQuestions('').length).toBe(3);
    // static agent definitions carry both modes, switched by the call_mode variable
    expect((voiceAgentDefinition(env) as any).agent_prompts.task_1.system_prompt).toContain('INBOUND ENQUIRY MODE');
    expect((voiceAgentDefinition(env) as any).agent_prompts.task_2.system_prompt).toContain('qualification_summary');
    expect(sarvamInputVariables(env)).toEqual(expect.arrayContaining(['call_mode', 'enquiry_summary', 'qualification_questions']));
    expect(sarvamPrompt(env)).toContain('{{call_mode}}');
    expect(playbookSection(pb, 'inbound acknowledgement')).toBe('Hi {name}, {business} here.');
    expect(ackTemplate('')).toContain('{business}');
  });
});

describe('HTTP intake routes', () => {
  const ENV = { DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', APPROVAL_MODE: 'off', TZ: 'Asia/Kolkata', LEADS_WEBHOOK_SECRET: 'lead-secret' };
  async function app(env: Record<string, string | undefined> = ENV, fetchImpl?: any) {
    const a = await buildApp(env, { now: () => new Date(T0), fetch: fetchImpl });
    const base = `http://127.0.0.1:${await a.listen(0)}`;
    return { a, base };
  }
  const post = (base: string, path: string, body: any, headers: any = {}) =>
    fetch(base + path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });

  it('fails closed when the secret is unset, rejects a wrong secret, accepts header or query', async () => {
    const off = await app({ ...ENV, LEADS_WEBHOOK_SECRET: undefined });
    expect((await post(off.base, '/webhooks/leads', { name: 'A', phone: '9876543210' }, { 'x-webhook-secret': '' })).status).toBe(503);
    expect((await post(off.base, '/webhooks/leads?secret=', { name: 'A', phone: '9876543210' })).status).toBe(503);
    await off.a.close();
    const { a, base } = await app();
    expect((await post(base, '/webhooks/leads', { name: 'A', phone: '9876543210' })).status).toBe(401);
    expect((await post(base, '/webhooks/leads', { name: 'A', phone: '9876543210' }, { 'x-webhook-secret': 'nope' })).status).toBe(401);
    expect((await post(base, '/webhooks/leads?secret=nope', { name: 'A', phone: '9876543210' })).status).toBe(401);
    expect((await post(base, '/webhooks/leads', { name: 'A', phone: '9876543210' }, { 'x-webhook-secret': 'lead-secret' })).status).toBe(200);
    expect((await post(base, '/webhooks/leads?secret=lead-secret', { name: 'B', phone: '9876543211' })).status).toBe(200);
    expect(checkLeadsSecret({}, new URLSearchParams(), {})).toBe('unset');
    await a.close();
  });
  it('creates the lead, answers {lead_id, duplicate}, and runs the first touch in the background', async () => {
    const { a, base } = await app();
    const r = await post(base, '/webhooks/leads?secret=lead-secret', { full_name: 'Asha', mobile: '098765 43210', email_address: 'asha@acme.in', city: 'Pune' });
    const j: any = await r.json();
    expect(Object.keys(j).sort()).toEqual(['duplicate', 'lead_id']);
    expect(j.duplicate).toBe(false);
    await a.settled();
    const ev = await a.db.query(`SELECT kind, payload FROM events WHERE lead_id=$1 ORDER BY id`, [j.lead_id]);
    expect(ev.map((e: any) => e.kind)).toContain('call_placed');
    expect(ev.find((e: any) => e.kind === 'call_placed').payload.tag).toBe('first_call');
    const l = (await a.engine.getLead(j.lead_id))!;
    expect(l.phone).toBe('+919876543210');
    expect(l.attrs).toMatchObject({ city: 'Pune', source: 'webhook' });
    // form-encoded + duplicate
    const r2 = await fetch(base + '/webhooks/leads?secret=lead-secret', { method: 'POST', body: 'name=Asha&phone=%2B919876543210', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    expect(await r2.json()).toEqual({ lead_id: j.lead_id, duplicate: true });
    expect((await post(base, '/webhooks/leads?secret=lead-secret', { name: 'X' })).status).toBe(422);
    expect((await post(base, '/webhooks/leads?secret=lead-secret', 'garbage')).status).toBe(400);
    await a.close();
  });
  it('operator test lead: unticked = existing_contact, ticked = inbound; needs the admin token', async () => {
    const { a, base } = await app();
    const adm = (body: any) => post(base, '/admin/leads/intake', body, { authorization: 'Bearer adm' });
    expect((await post(base, '/admin/leads/intake', { phone: '9876543210' })).status).toBe(401);
    const u: any = await (await adm({ name: 'Me', phone: '9876543210' })).json();
    expect(u).toMatchObject({ consent: 'existing_contact', duplicate: false });
    expect((await a.engine.getLead(u.lead_id))!.consent).toBe('existing_contact');
    const t: any = await (await adm({ name: 'Me2', phone: '9876543299', asked_to_be_contacted: true })).json();
    expect((await a.engine.getLead(t.lead_id))!.consent).toBe('inbound');
    expect((await adm({ name: 'x' })).status).toBe(422);
    const dash: any = await (await fetch(base + '/admin/dashboard?range=all', { headers: { authorization: 'Bearer adm' } })).json();
    expect(dash.inbound.leads).toBe(2);
    await a.settled();
    await a.close();
  });

  describe('Meta Lead Ads', () => {
    const MENV = { ...ENV, META_LEADS_VERIFY_TOKEN: 'vt', META_APP_SECRET: 'appsec', META_LEADS_TOKEN: 'tok' };
    const payload = JSON.stringify({ object: 'page', entry: [{ id: 'P1', time: 1, changes: [{ field: 'leadgen', value: { leadgen_id: 555, page_id: 'P1', form_id: 'F1', ad_id: 'A1', adgroup_id: 'G1', created_time: 1 } }] }] });
    const sig = (b: string, k = 'appsec') => 'sha256=' + createHmac('sha256', k).update(b).digest('hex');
    const graph = (calls: string[]) => async (url: any) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ id: '555', created_time: '2026-11-02T04:59:00+0000', ad_id: 'A1', form_id: 'F1', field_data: [
        { name: 'full_name', values: ['Meta Person'] }, { name: 'phone_number', values: ['+919876511111'] }, { name: 'email', values: ['mp@acme.in'] }, { name: 'city', values: ['Mumbai'] }] }), { status: 200 });
    };

    it('is 404 unless all three env vars are set', async () => {
      for (const miss of ['META_LEADS_VERIFY_TOKEN', 'META_APP_SECRET', 'META_LEADS_TOKEN']) {
        const { a, base } = await app({ ...MENV, [miss]: undefined });
        expect((await fetch(base + '/webhooks/meta-leads?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=1')).status).toBe(404);
        expect((await post(base, '/webhooks/meta-leads', payload, { 'x-hub-signature-256': sig(payload) })).status).toBe(404);
        await a.close();
      }
    });
    it('answers the verification challenge only with the right token', async () => {
      const { a, base } = await app(MENV);
      const ok = await fetch(base + '/webhooks/meta-leads?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=12345');
      expect([ok.status, await ok.text()]).toEqual([200, '12345']);
      expect((await fetch(base + '/webhooks/meta-leads?hub.mode=subscribe&hub.verify_token=bad&hub.challenge=1')).status).toBe(403);
      expect(verifyMetaChallenge(new URLSearchParams('hub.mode=subscribe&hub.verify_token=vt&hub.challenge=9'), MENV)).toBe('9');
      await a.close();
    });
    it('rejects bad signatures, ingests a good delivery once (replays are idempotent), stores consent evidence', async () => {
      const calls: string[] = [];
      const { a, base } = await app(MENV, graph(calls));
      expect((await post(base, '/webhooks/meta-leads', payload, { 'x-hub-signature-256': sig(payload, 'wrong') })).status).toBe(401);
      expect((await post(base, '/webhooks/meta-leads', payload)).status).toBe(401);
      expect(calls.length).toBe(0);
      expect((await post(base, '/webhooks/meta-leads', payload, { 'x-hub-signature-256': sig(payload) })).status).toBe(200);
      await a.settled();
      expect(calls[0]).toBe('https://graph.facebook.com/v25.0/555?access_token=tok');
      const rows = await a.db.query(`SELECT id FROM leads`);
      expect(rows.length).toBe(1);
      const l = (await a.engine.getLead(rows[0].id))!;
      expect(l).toMatchObject({ name: 'Meta Person', phone: '+919876511111', consent: 'inbound' });
      expect(l.attrs).toMatchObject({ source: 'meta_ad', external_id: '555', form_id: 'F1', meta_ad_id: 'A1', city: 'Mumbai', inbound: true });
      expect((l.attrs.consent_evidence as any).form_id).toBe('F1');
      await post(base, '/webhooks/meta-leads', payload, { 'x-hub-signature-256': sig(payload) }); // Meta retry
      await a.settled();
      expect((await a.db.query(`SELECT id FROM leads`)).length).toBe(1);
      await a.close();
    });
    it('a Graph failure is logged, not thrown, and does not create a lead', async () => {
      const { a, base } = await app(MENV, async () => new Response('{"error":{"message":"bad token"}}', { status: 400 }));
      expect((await post(base, '/webhooks/meta-leads', payload, { 'x-hub-signature-256': sig(payload) })).status).toBe(200);
      await a.settled();
      expect((await a.db.query(`SELECT id FROM leads`)).length).toBe(0);
      await a.close();
    });
    it('parsers', () => {
      expect(parseLeadgenChanges(payload)).toEqual([{ leadgenId: '555', pageId: 'P1', formId: 'F1', adId: 'A1', adgroupId: 'G1', createdTime: 1 }]);
      expect(parseLeadgenChanges('nope')).toEqual([]);
      expect(parseLeadgenChanges(JSON.stringify({ entry: [{ changes: [{ field: 'feed', value: {} }] }] }))).toEqual([]);
      expect(fieldDataToObject({ field_data: [{ name: 'a', values: ['x', 'y'] }, { name: 'b', values: [] }] })).toEqual({ a: 'x, y' });
      expect(verifyMetaSignature('x', sig('x'), 'appsec')).toBe(true);
      expect(verifyMetaSignature('x', 'sha256=00', 'appsec')).toBe(false);
      expect(verifyMetaSignature('x', sig('x'), undefined)).toBe(false);
      expect(graphLeadUrl({ META_LEADS_TOKEN: 't', META_GRAPH_VERSION: '24.0' }, '1')).toBe('https://graph.facebook.com/v24.0/1?access_token=t');
    });
  });
});
