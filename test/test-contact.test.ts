/** Unit 6.8: test contacts (the owner's own number), truthful scheduling, queue release on autonomy change, message quality. Engine level: PGlite, fake adapters, fake clock. */
import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { checkAction, defaultPolicy, isTestContact } from '../src/policy.js';
import { runAgents } from '../src/agents/runner.js';
import { DEFAULT_SCHEDULE, normalizeSteps, renderTemplate, type StepInput } from '../src/agents/model.js';
import { insertAgent, getAgent, getSteps } from '../src/agents/store.js';
import { nextSendOf, whenWords } from '../src/agents/schedule.js';
import { changeAutonomy } from '../src/agents/autonomy.js';
import { setTestContact } from '../src/ops/test-contact.js';
import { withStop } from '../src/inbound.js';
import { interpretOwnerReply, interpretReply } from '../src/assistant/wire/confirm.js';
import type { Action, Lead } from '../src/types.js';

const T0 = Date.parse('2026-11-02T05:00:00Z'); // Mon 10:30 IST
const MIN = 60_000; const H = 60 * MIN;
const WA = (body = 'Hi'): Action => ({ type: 'send_message', channel: 'whatsapp', intent: 'hi', body });

async function world(o: { autonomy?: 'asks_first' | 'acts_alone'; steps?: StepInput[]; budget?: number } = {}) {
  const db = await openDb();
  let clock = T0;
  const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
  const engine = new Engine({ db, adapters, now: () => new Date(clock), approval: 'off' });
  // test_contact in `attrs` is how a test says "this person was marked by the owner": createLead drops it (as it must for a CSV), so it is set the way the owner does
  const lead = async (name: string, n: number, attrs: Record<string, unknown> = {}, consent: 'cold' | 'existing_contact' = 'existing_contact') => {
    const { test_contact, ...rest } = attrs;
    const l = await engine.createLead({ name, phone: `+9198765432${String(n).padStart(2, '0')}`, email: `p${n}@example.com`, consent, attrs: rest, wakeAt: null });
    if (test_contact === true) await setTestContact(engine, l.id, true);
    else if (test_contact !== undefined) await engine.sdb.query(`UPDATE leads SET attrs = attrs || jsonb_build_object('test_contact', $2::jsonb) WHERE workspace_id=$WS AND id=$1`, [l.id, JSON.stringify(test_contact)]);
    return (await engine.getLead(l.id))!;
  };
  const touch = (l: Lead, minsAgo: number, kind: 'message_sent' | 'call_placed' = 'message_sent') =>
    engine.sdb.query(`INSERT INTO events (workspace_id, lead_id, ts, kind, channel, direction, payload) VALUES ($WS,$1,$2::timestamptz,$3,$4,'out','{}'::jsonb)`, [l.id, new Date(clock - minsAgo * MIN).toISOString(), kind, kind === 'call_placed' ? 'voice' : 'whatsapp']);
  const hiSteps: StepInput[] = o.steps ?? [{ text: 'Hi {first_name}', kind: 'whatsapp' }, { text: 'Hi {first_name}', kind: 'whatsapp', delayMinutes: 5 }, { text: 'Hi {first_name}', kind: 'whatsapp', delayMinutes: 5 }];
  const st = normalizeSteps(hiSteps); if (!st.ok) throw new Error(st.error);
  const agent = async (leadIds: string[], id = 'ag1') => {
    await insertAgent(engine.sdb, { id, name: 'Say hi', template: 'custom', status: 'running', autonomy: o.autonomy ?? 'acts_alone', goal: '', schedule: DEFAULT_SCHEDULE, channels: ['whatsapp'], allowedTools: [], stopRules: { booked: true, optedOut: true, replied: false, onlyLeads: leadIds }, budgetInr: o.budget ?? 500 }, st.steps, new Date(clock));
    const { enrollLeads } = await import('../src/agents/runner.js');
    await enrollLeads(engine, (await getAgent(engine.sdb, id))!, st.steps, leadIds);
  };
  const reason = async (l: Lead, a: Action = WA()) => { const v = await checkAction(engine.sdb, (await engine.getLead(l.id))!, a, new Date(clock), engine.policy); return v.ok ? 'ok' : v.reason; };
  return { db, engine, adapters, lead, touch, agent, reason, run: () => runAgents(engine), at: (t: number) => (clock = t), advance: (ms: number) => (clock += ms), now: () => clock };
}

describe('policy gate: test contacts', () => {
  it('a test contact skips spacing, daily cap, total cap and the WhatsApp gap; a normal contact keeps every rule', async () => {
    const s = await world();
    const normal = await s.lead('Normal Person', 1);
    const test = await s.lead('Test Person', 2, { test_contact: true });
    expect(isTestContact(await s.engine.getLead(test.id))).toBe(true);
    for (const l of [normal, test]) { await s.touch(l, 1); } // one WhatsApp message a minute ago
    expect(await s.reason(normal)).toMatch(/whatsapp spacing|too soon/);
    expect(await s.reason(test)).toBe('ok');
    // daily cap (2) and same-channel spacing
    for (const l of [normal, test]) await s.touch(l, 30);
    expect(await s.reason(test)).toBe('ok');
    expect(await s.reason(normal)).toMatch(/daily touch cap/);
    // total-touch cap (12) and the lifetime WhatsApp limit per person
    for (let i = 0; i < 12; i++) await s.touch(test, 100 + i, 'call_placed'); // calls count toward the total cap without tripping the account's no-reply guard
    expect(await s.reason(test)).toBe('ok');
    const l3 = await s.lead('Many Touches', 3);
    for (let i = 0; i < 12; i++) await s.touch(l3, 2000 + i, 'call_placed');
    expect(await s.reason(l3)).toMatch(/max total touches/);
  });

  it('a test contact is still blocked by opt-out, suppression, DND, consent, contact hours; the flag is strictly boolean true', async () => {
    const s = await world();
    const t = (n: number, attrs: Record<string, unknown> = { test_contact: true }, consent: 'cold' | 'existing_contact' = 'existing_contact') => s.lead(`T${n}`, n, attrs, consent);
    const dnc = await t(10); await s.engine.markDnc(dnc.id, 'asked to stop');
    expect(await s.reason(dnc)).toMatch(/DNC/);
    const sup = await t(11); await s.engine.suppress(sup.email, 'email', 'asked'); await s.engine.suppress(sup.phone, 'phone', 'asked');
    expect(await s.reason(sup)).toMatch(/suppression/);
    const dnd = await t(12); await s.db.query(`INSERT INTO dnd_numbers (workspace_id, phone) VALUES ('default', $1)`, [dnd.phone]);
    expect(await s.reason(dnd)).toMatch(/not usable/);
    const cold = await t(13, {}, 'cold'); // flag set behind the owner's back on a cold contact: consent is still enforced
    await s.db.query(`UPDATE leads SET attrs = attrs || '{"test_contact":true}'::jsonb WHERE id=$1`, [cold.id]);
    expect(await s.reason(cold)).toMatch(/not usable/);
    const night = await t(14);
    s.at(Date.parse('2026-11-02T20:30:00Z')); // 02:00 IST, outside contact hours
    expect(await s.reason(night)).toMatch(/outside contact window/);
    s.at(T0);
    // "true" (a string, e.g. from a CSV cell) and 1 are not the flag
    for (const [i, v] of [[15, 'true'], [16, 1], [17, 'yes']] as const) {
      const l = await t(i, { test_contact: v }); await s.touch(l, 1);
      expect(isTestContact(await s.engine.getLead(l.id))).toBe(false);
    }
  });

  it('createLead drops test_contact from imported or model-supplied attrs; only setTestContact (a human decision) sets it', async () => {
    const s = await world();
    const l = await s.engine.createLead({ name: 'Csv Row', phone: '+919876543299', consent: 'existing_contact', attrs: { test_contact: true, city: 'Pune' }, wakeAt: null });
    expect((await s.engine.getLead(l.id))!.attrs).toEqual({ city: 'Pune' });
    const r = await setTestContact(s.engine, l.id, true, 'drawer');
    expect(r).toMatchObject({ testContact: true, changed: true });
    expect((await s.engine.getLead(l.id))!.attrs.test_contact).toBe(true);
    expect((await setTestContact(s.engine, l.id, true))!.changed).toBe(false);
    expect((await setTestContact(s.engine, l.id, false))!.testContact).toBe(false);
    expect((await s.engine.getLead(l.id))!.attrs.test_contact).toBeUndefined();
    expect(await setTestContact(s.engine, 'nobody', true)).toBeNull();
  });

  it('marking a cold contact as a test number also settles consent, so WhatsApp can be used', async () => {
    const s = await world();
    const l = await s.lead('Own Number', 20, {}, 'cold');
    expect(await s.reason(l)).toMatch(/not usable/);
    await setTestContact(s.engine, l.id, true);
    expect(await s.reason(l)).toBe('ok');
  });
});

describe('the story: hi, three times, five minutes apart', () => {
  it('a test contact gets all three at +0, +5 and +10 minutes with its name and the footer on its own line; no approvals, no holds', async () => {
    const s = await world();
    const l = await s.lead('Prakhar Verma', 1, { test_contact: true });
    await s.agent([l.id]);
    await s.run();
    expect(s.adapters.whatsapp.sent.map((m) => m.body)).toEqual(['Hi Prakhar\n\nReply STOP to opt out.']);
    // truthful: the next send is five minutes out and nothing holds it
    const a = (await getAgent(s.engine.sdb, 'ag1'))!;
    let next = await nextSendOf(s.engine.sdb, 'ag1', await getSteps(s.engine.sdb, 'ag1'), new Date(s.now()), { ...s.engine.policy, tz: a.schedule.tz });
    expect(next.holds).toEqual([]);
    expect(new Date(next.at!).getTime()).toBe(T0 + 5 * MIN);
    expect(next.text).toBe('Next message today 10:35');
    s.advance(5 * MIN + 1000); await s.run();
    s.advance(5 * MIN + 1000); await s.run();
    expect(s.adapters.whatsapp.sent.map((m) => m.body)).toEqual(['Hi Prakhar\n\nReply STOP to opt out.', 'Hi Prakhar', 'Hi Prakhar']);
    expect(Number((await s.db.query<any>(`SELECT count(*)::int AS n FROM events WHERE kind='policy_block'`))[0].n)).toBe(0);
    expect(Number((await s.db.query<any>(`SELECT count(*)::int AS n FROM approvals`))[0].n)).toBe(0);
    next = await nextSendOf(s.engine.sdb, 'ag1', await getSteps(s.engine.sdb, 'ag1'), new Date(s.now()), { ...s.engine.policy, tz: a.schedule.tz });
    expect(next.at).toBeNull();
  });

  it('a normal contact is held at message 2 with the specific reason and the real time; marking them as a test contact releases it at once', async () => {
    const s = await world();
    const l = await s.lead('Meera Shah', 2);
    await s.agent([l.id]);
    await s.run();
    s.advance(5 * MIN + 1000); await s.run();
    expect(s.adapters.whatsapp.sent).toHaveLength(1); // message 2 did NOT go out
    const a = (await getAgent(s.engine.sdb, 'ag1'))!;
    const next = await nextSendOf(s.engine.sdb, 'ag1', await getSteps(s.engine.sdb, 'ag1'), new Date(s.now()), { ...s.engine.policy, tz: a.schedule.tz });
    expect(next.holds).toHaveLength(1);
    expect(next.holds[0]).toMatchObject({ person: 'Meera Shah', messageNumber: 2, fix: 'test_contact' });
    expect(next.holds[0]!.text).toBe('Message 2 to Meera Shah is waiting until tomorrow 06:30: too soon after the last WhatsApp message (rule: 20 hours between messages to one person)');
    expect(next.text).toBe(next.holds[0]!.text);
    expect(await whenWords(new Date(T0 + 20 * H), new Date(s.now()), 'Asia/Kolkata')).toBe('tomorrow 06:30');
    const r = await setTestContact(s.engine, l.id, true);
    expect(r!.retried).toBe(1);
    await s.run();
    expect(s.adapters.whatsapp.sent).toHaveLength(2);
    s.advance(5 * MIN + 1000); await s.run();
    expect(s.adapters.whatsapp.sent).toHaveLength(3);
  });

  it('the daily budget still applies to a test contact', async () => {
    const s = await world({ budget: 1 }); // a WhatsApp message is estimated at 1 rupee
    const l = await s.lead('Prakhar', 3, { test_contact: true });
    await s.agent([l.id]);
    await s.run();
    s.advance(5 * MIN + 1000); await s.run();
    expect(s.adapters.whatsapp.sent).toHaveLength(1);
    const next = await nextSendOf(s.engine.sdb, 'ag1', await getSteps(s.engine.sdb, 'ag1'), new Date(s.now()), { ...s.engine.policy, tz: 'Asia/Kolkata' });
    expect(next.holds[0]).toMatchObject({ reason: "the agent's daily budget is used up" });
  });
});

describe('switching to "Send on its own" releases the queue', () => {
  it('queued approvals go through the normal gate: the free one is sent, the one a rule holds is reported with its reason; going back to asking never touches sent messages', async () => {
    const s = await world({ autonomy: 'asks_first' });
    const free = await s.lead('Free Person', 1);
    const recent = await s.lead('Recent Person', 2);
    await s.agent([free.id, recent.id]);
    await s.run();
    expect(s.adapters.whatsapp.sent).toHaveLength(0);
    expect(Number((await s.db.query<any>(`SELECT count(*)::int AS n FROM approvals WHERE status='pending'`))[0].n)).toBe(2);
    await s.touch(recent, 60); // they got a message an hour ago (from somewhere else), so the spacing rule holds this one
    const r = (await changeAutonomy(s.engine, 'ag1', 'acts_alone'))!;
    expect(r).toMatchObject({ changed: true, autonomy: 'acts_alone', released: 2, sent: 1 });
    expect(r.held).toHaveLength(1);
    expect(r.held[0]!.reason).toMatch(/short gap between sends|too soon after the last WhatsApp message/); // two sends at once: whichever goes second meets a rule
    expect(r.text).toMatch(/released 2 waiting messages: 1 sent, 1 held/);
    expect(s.adapters.whatsapp.sent).toHaveLength(1);
    expect(Number((await s.db.query<any>(`SELECT count(*)::int AS n FROM approvals WHERE status='pending'`))[0].n)).toBe(0);
    expect((await getAgent(s.engine.sdb, 'ag1'))!.autonomy).toBe('acts_alone');
    const back = (await changeAutonomy(s.engine, 'ag1', 'asks_first'))!;
    expect(back).toMatchObject({ released: 0, autonomy: 'asks_first' });
    expect(s.adapters.whatsapp.sent).toHaveLength(1);
    expect((await changeAutonomy(s.engine, 'ag1', 'asks_first'))!.changed).toBe(false);
    expect(await changeAutonomy(s.engine, 'nope', 'acts_alone')).toBeNull();
  });
});

describe('message quality', () => {
  it('templates take {first_name}, {name} and {{first_name}}; the opt-out footer is one helper on its own line', () => {
    const p = { name: 'Prakhar Verma', company: 'Acme' };
    expect(renderTemplate('Hi {first_name}', p)).toBe('Hi Prakhar');
    expect(renderTemplate('Hello {name} at {company}', p)).toBe('Hello Prakhar Verma at Acme');
    expect(renderTemplate('Hi {{first_name}}', p)).toBe('Hi Prakhar');
    expect(renderTemplate('Hi {unknown}there', p)).toBe('Hi there');
    expect(withStop('Hi Prakhar')).toBe('Hi Prakhar\n\nReply STOP to opt out.');
    expect(withStop('Hi, reply STOP to quit')).toBe('Hi, reply STOP to quit');
  });
});

describe('plain owner replies (one thing waiting)', () => {
  it('approves or declines clear short messages, also with a setting change; anything ambiguous is left to buttons', () => {
    expect(interpretOwnerReply('approve it and let the agent send it without my approval')).toEqual({ decision: 'yes', autonomy: 'acts_alone' });
    expect(interpretOwnerReply('yes please approve it')).toEqual({ decision: 'yes' });
    expect(interpretOwnerReply('go ahead and send it')).toEqual({ decision: 'yes' });
    expect(interpretOwnerReply('no, do not send that')).toEqual({ decision: 'no' });
    expect(interpretOwnerReply('cancel it')).toEqual({ decision: 'no' });
    for (const m of ['send hi to Prakhar every 5 minutes', 'draft and send', 'yes and also change the time to 3pm', 'what does this do', 'is it ok to approve this?', 'approve it but not for Ravi', 'yes send it to everyone including the people from the old list please thanks', 'ok', 'let the agent send without my approval']) {
      const r = interpretOwnerReply(m);
      // "ok" alone is a bare yes (handled by interpretReply, which the draft rule then limits); a settings request on its own is for the model
      expect(r === null || (m === 'ok' && r.decision === 'yes')).toBe(true);
    }
    expect(interpretReply('ok')).toBe('yes');
  });
});
