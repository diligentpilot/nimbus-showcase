/**
 * Plan-driven pacing and account-level pacing (owner direction 2026-11-26): the plan decides one person's timing for agent sends outside the legacy
 * default workspace; protection lives at the account (WhatsApp ramp, gap, error pause, no-reply guard) and in a send queue that spreads due sends.
 * Engine level: PGlite, fake adapters, fake clock.
 */
import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { checkAction, defaultPolicy, type PlanPacing, type PolicyConfig } from '../src/policy.js';
import { runAgents, enrollLeads } from '../src/agents/runner.js';
import { DEFAULT_SCHEDULE, normalizeSteps, type StepInput } from '../src/agents/model.js';
import { insertAgent, getAgent, getSteps } from '../src/agents/store.js';
import { nextSendOf } from '../src/agents/schedule.js';
import { SendPacer, capacityLine, planPacingOf, safeCapacity, spreadNote } from '../src/agents/pacing.js';
import type { Action, Lead } from '../src/types.js';

const T0 = Date.parse('2026-11-02T05:00:00Z'); // Mon 10:30 IST, inside contact hours and the agent's 10:00-18:00 window
const MIN = 60_000; const H = 60 * MIN; const DAY = 24 * H;
const WA = (body = 'Hi'): Action => ({ type: 'send_message', channel: 'whatsapp', intent: 'hi', body });
const PLAN: PlanPacing = { agentId: 'ag1', outboundSteps: 3 };

async function world(o: { ws?: string; policy?: Partial<PolicyConfig>; steps?: StepInput[]; autonomy?: 'asks_first' | 'acts_alone'; rng?: () => number; withDb?: Awaited<ReturnType<typeof openDb>> } = {}) {
  const db = o.withDb ?? await openDb();
  const ws = o.ws ?? 'ws_a';
  if (ws !== 'default') await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ($1,$1,$1) ON CONFLICT DO NOTHING`, [ws]);
  let clock = T0;
  const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
  // unit 6.10: these tests are about the guarded rules (capacity deferral, DND, spacing), so their engines are explicitly guarded; free mode has its own tests in test/free-mode.test.ts
  const engine = new Engine({ db, workspaceId: ws, adapters, sendingMode: 'guarded', now: () => new Date(clock), approval: 'off', policy: { ...defaultPolicy, ...(o.policy ?? {}) } });
  let n = 0;
  const lead = async (name: string, o2: { consent?: 'cold' | 'existing_contact'; phone?: string; attrs?: Record<string, unknown> } = {}) => {
    n++;
    const l = await engine.createLead({ name, phone: o2.phone ?? `+9198765${String(10000 + n)}`, email: `p${n}-${ws}@example.com`, consent: o2.consent ?? 'existing_contact', attrs: o2.attrs ?? {}, wakeAt: null });
    return (await engine.getLead(l.id))!;
  };
  let acct: Lead | null = null; // account-level events (other people's sends, errors) need some lead to hang on
  const event = async (l: Lead | null, kind: string, channel: string, msAgo: number, payload: Record<string, unknown> = {}) => {
    if (!l) l = acct ??= await lead('Account Other');
    return engine.sdb.query(`INSERT INTO events (workspace_id, lead_id, ts, kind, channel, direction, payload) VALUES ($WS,$1,$2::timestamptz,$3,$4,'out',$5::jsonb)`, [l.id, new Date(clock - msAgo).toISOString(), kind, channel, JSON.stringify(payload)]);
  };
  const steps = o.steps ?? [{ text: 'Hi {first_name}', kind: 'whatsapp' }, { text: 'Hi {first_name}', kind: 'whatsapp', delayMinutes: 5 }, { text: 'Hi {first_name}', kind: 'whatsapp', delayMinutes: 5 }];
  const st = normalizeSteps(steps); if (!st.ok) throw new Error(st.error);
  const agent = async (leadIds: string[], id = 'ag1', extra: { pacing?: { maxPerPersonPerDay?: number } } = {}) => {
    await insertAgent(engine.sdb, { id, name: 'Say hi', template: 'custom', status: 'running', autonomy: o.autonomy ?? 'acts_alone', goal: '', schedule: DEFAULT_SCHEDULE, channels: ['whatsapp'], allowedTools: [], stopRules: { booked: true, optedOut: true, replied: false, onlyLeads: leadIds, ...extra }, budgetInr: 5000 }, st.steps, new Date(clock));
    await enrollLeads(engine, (await getAgent(engine.sdb, id))!, st.steps, leadIds);
  };
  const sent = async (leadId?: string) => (await engine.sdb.query<{ lead_id: string; ts: string }>(`SELECT lead_id, ts FROM events WHERE workspace_id=$WS AND kind='message_sent' ${leadId ? 'AND lead_id=$1' : ''} ORDER BY id`, leadId ? [leadId] : [])).map((r) => ({ lead: r.lead_id, at: new Date(r.ts).getTime() }));
  const reason = async (l: Lead, plan: PlanPacing | null = PLAN, a: Action = WA()) => { const v = await checkAction(engine.sdb, (await engine.getLead(l.id))!, a, new Date(clock), engine.policy, plan ? { plan } : {}); return v.ok ? 'ok' : v.reason; };
  const run = () => runAgents(engine, o.rng ? { rng: o.rng } : {});
  return { db, engine, adapters, lead, event, agent, sent, reason, run, at: (t: number) => (clock = t), advance: (ms: number) => (clock += ms), now: () => clock };
}

describe('plan-driven pacing for agent sends', () => {
  it('3 WhatsApp steps 5 minutes apart all send for an ordinary contact; the same plan in the legacy default workspace still holds step 2', async () => {
    const s = await world();
    const l = await s.lead('Normal Person');
    await s.agent([l.id]);
    await s.run(); expect((await s.sent(l.id)).length).toBe(1);
    s.advance(5 * MIN + 1000); await s.run(); expect((await s.sent(l.id)).length).toBe(2);
    s.advance(5 * MIN + 1000); await s.run(); expect((await s.sent(l.id)).length).toBe(3);
    expect(await s.engine.sdb.query(`SELECT 1 FROM events WHERE workspace_id=$WS AND kind='policy_block'`)).toHaveLength(0);
    expect((await nextSendOf(s.engine.sdb, 'ag1', await getSteps(s.engine.sdb, 'ag1'), new Date(s.now()), s.engine.policy)).holds).toEqual([]);

    // the legacy default workspace is exactly as before: message 2 is held by the 20-hour rule
    const d = await world({ ws: 'default' });
    const dl = await d.lead('Legacy Person');
    await d.agent([dl.id]);
    await d.run(); expect((await d.sent(dl.id)).length).toBe(1);
    d.advance(5 * MIN + 1000); await d.run(); expect((await d.sent(dl.id)).length).toBe(1);
    const blocks = await d.engine.sdb.query<{ payload: any }>(`SELECT payload FROM events WHERE workspace_id=$WS AND kind='policy_block'`);
    expect(blocks.map((b) => b.payload.reason).join(' ')).toMatch(/whatsapp spacing|too soon after last touch/);
  });

  it('the global per-person rules do not apply to a plan send, and still apply with no plan (strategist path, legacy default, replies)', async () => {
    const s = await world();
    const l = await s.lead('Many');
    // 14 earlier touches, 2 in the last day, 3 earlier WhatsApp: every old per-person rule would block
    for (let i = 0; i < 14; i++) await s.event(l, 'call_placed', 'voice', (2 + i) * H * 3);
    await s.event(l, 'message_sent', 'whatsapp', 2 * H); await s.event(l, 'message_sent', 'whatsapp', 90 * MIN); await s.event(l, 'message_sent', 'whatsapp', 40 * H);
    expect(await s.reason(l, null)).toMatch(/max total touches/); // no plan: unchanged
    expect(await s.reason(l, PLAN)).toBe('ok');
  });

  it('per-person caps come from the plan: steps plus a reply allowance, and the optional pacing.maxPerPersonPerDay', async () => {
    const s = await world();
    const l = await s.lead('Capped');
    const tag = { tag: 'agent:ag1' };
    for (let i = 0; i < 4; i++) await s.event(l, 'message_sent', 'whatsapp', (40 + i) * H, tag); // 3 steps + 2 allowance = 5
    expect(await s.reason(l, PLAN)).toBe('ok');
    await s.event(l, 'message_sent', 'whatsapp', 41 * H, tag);
    expect(await s.reason(l, PLAN)).toMatch(/plan pacing: the plan's limit for one person was reached \(5\)/);
    expect(planPacingOf({ id: 'ag1', stopRules: { pacing: { maxPerPersonPerDay: 2 } } }, (await getSteps(s.engine.sdb, 'ag1').catch(() => [])))).toMatchObject({ maxPerPersonPerDay: 2 });
    // optional per-agent daily cap
    const m = await s.lead('Daily');
    await s.event(m, 'message_sent', 'whatsapp', 3 * H, tag); await s.event(m, 'message_sent', 'whatsapp', 2 * H, tag);
    expect(await s.reason(m, { ...PLAN, maxPerPersonPerDay: 3 })).toBe('ok');
    expect(await s.reason(m, { ...PLAN, maxPerPersonPerDay: 2 })).toMatch(/limit of 2 a day to one person/);
    const v = await checkAction(s.engine.sdb, m, WA(), new Date(s.now()), s.engine.policy, { plan: { ...PLAN, maxPerPersonPerDay: 2 } });
    expect(v.ok === false && v.retryAt && new Date(v.retryAt).getTime()).toBe(s.now() - 3 * H + DAY + 1000); // the slot frees when the older message ages out
  });

  it('a 30-second same-person floor remains', async () => {
    const s = await world();
    const l = await s.lead('Floor');
    await s.event(l, 'message_sent', 'whatsapp', 10_000, { tag: 'agent:ag1' });
    expect(await s.reason(l)).toMatch(/plan pacing: this person was contacted a moment ago/);
    s.advance(25_000);
    expect(await s.reason(l)).toMatch(/whatsapp spacing/); // the account's own 2-minute gap still applies on top
  });

  it('account protections still hold for plan sends: ramp, minimum gap, error pause, no-reply guard', async () => {
    // ramp: a brand new number may send 5 in 24 hours
    let s = await world();
    const a = await s.lead('A');
    for (let i = 0; i < 5; i++) await s.event(null, 'message_sent', 'whatsapp', (3 + i * 2) * H);
    expect(await s.reason(a)).toMatch(/whatsapp daily cap for account age/);
    // minimum gap between ANY two sends, even to different people
    s = await world();
    const b = await s.lead('B');
    await s.event(null, 'message_sent', 'whatsapp', 60_000);
    expect(await s.reason(b)).toMatch(/whatsapp spacing between sends/);
    // error pause
    s = await world();
    const c = await s.lead('C');
    for (let i = 0; i < 3; i++) await s.event(null, 'error', 'whatsapp', (5 + i) * MIN);
    expect(await s.reason(c)).toMatch(/whatsapp paused: repeated send errors/);
    // no-reply guard: 15 sends in 7 days, no replies
    s = await world();
    const d = await s.lead('D');
    for (let i = 0; i < 15; i++) await s.event(null, 'message_sent', 'whatsapp', (30 + i * 5) * H);
    expect(await s.reason(d)).toMatch(/whatsapp paused: many sends and no replies/);
    // the account's real age lifts the ramp: 12 days old allows 20 a day, and 5 in the last day is fine
    s = await world({ policy: { whatsappWarmupStart: new Date(T0 - 12 * DAY).toISOString() } });
    const e = await s.lead('E');
    for (let i = 0; i < 6; i++) await s.event(null, 'message_sent', 'whatsapp', (3 + i * 2) * H);
    expect(await s.reason(e)).toBe('ok');
  });

  it('opt-out, suppression, DND, consent and contact hours are still enforced for plan sends', async () => {
    const s = await world();
    const dnc = await s.lead('Dnc'); await s.engine.markDnc(dnc.id, 'asked to stop');
    expect(await s.reason(dnc)).toMatch(/DNC/);
    const sup = await s.lead('Sup'); await s.engine.suppress(sup.phone, 'phone', 'asked');
    expect(await s.reason(sup)).toMatch(/suppression/);
    const dnd = await s.lead('Dnd'); await s.db.query(`INSERT INTO dnd_numbers (workspace_id, phone) VALUES ('ws_a', $1)`, [dnd.phone]);
    expect(await s.reason(dnd)).toMatch(/not usable/);
    const cold = await s.lead('Cold', { consent: 'cold' });
    expect(await s.reason(cold)).toMatch(/not usable/); // consent: the cold WhatsApp rule
    const night = await s.lead('Night'); s.at(Date.parse('2026-11-02T20:30:00Z'));
    expect(await s.reason(night)).toMatch(/outside contact window/);
    s.at(T0);
    // the runner stops a person who sent STOP mid-plan, before any further message
    const l = await s.lead('Stopper');
    await s.agent([l.id], 'ag_stop');
    await s.run(); expect((await s.sent(l.id)).length).toBe(1);
    await s.engine.handleInbound({ leadId: l.id, channel: 'whatsapp', text: 'STOP' });
    s.advance(6 * MIN); await s.run();
    expect((await s.sent(l.id)).length).toBe(1);
  });

  it('the email inbox cap and the test-contact flag still work; a test contact is not required for a normal plan', async () => {
    const s = await world({ policy: { emailDailyCapPerInbox: 2 } });
    const l = await s.lead('Mail');
    await s.event(null, 'message_sent', 'email', 3 * H); await s.event(null, 'message_sent', 'email', 2 * H);
    expect(await s.reason(l, PLAN, { type: 'send_message', channel: 'email', intent: 'x', body: 'x', subject: 's' })).toMatch(/email inbox daily cap/);
    const t = await s.lead('Test Person', { attrs: {} });
    await s.engine.sdb.query(`UPDATE leads SET attrs = attrs || '{"test_contact":true}'::jsonb WHERE workspace_id=$WS AND id=$1`, [t.id]);
    for (let i = 0; i < 6; i++) await s.event(t, 'message_sent', 'whatsapp', (50 + i) * H, { tag: 'agent:ag1' });
    expect(await s.reason(t)).toBe('ok'); // beyond the plan's own cap: a test contact skips it (superset)
  });

  it('isolation: one workspace\'s sends and capacity never touch another\'s', async () => {
    const db = await openDb();
    const a = await world({ ws: 'ws_a', withDb: db }); const b = await world({ ws: 'ws_b', withDb: db });
    for (let i = 0; i < 5; i++) await a.event(null, 'message_sent', 'whatsapp', (3 + i * 2) * H);
    expect((await safeCapacity(a.engine.sdb, a.engine.policy, new Date(T0))).whatsapp.remaining).toBe(0);
    expect((await safeCapacity(b.engine.sdb, b.engine.policy, new Date(T0))).whatsapp.remaining).toBe(5);
    const lb = await b.lead('Bee'); await b.agent([lb.id]);
    await b.run(); expect((await b.sent(lb.id)).length).toBe(1); // ws_b still sends while ws_a's number is used up
  });
});

describe('account-level send queue: spreading due sends', () => {
  const seq = (...v: number[]) => { let i = 0; return () => v[i++ % v.length]!; };

  it('20 people due at once with a cap of 5: 5 go out today with jitter and spacing, 15 move to the next windows, none dropped, stable order', async () => {
    const s = await world({ steps: [{ text: 'Hi {first_name}', kind: 'whatsapp' }], rng: seq(0.1, 0.9, 0.5, 0.3, 0.7) });
    const people: Lead[] = [];
    for (let i = 0; i < 20; i++) people.push(await s.lead(`Person ${String(i).padStart(2, '0')}`));
    await s.agent(people.map((p) => p.id));
    const order = (await s.engine.sdb.query<{ lead_id: string }>(`SELECT lead_id FROM agent_enrollments WHERE workspace_id=$WS AND agent_id='ag1' ORDER BY next_run_at NULLS LAST, lead_id`)).map((r) => r.lead_id);
    // one pass every 30 seconds for 20 minutes
    for (let t = 0; t < 40; t++) { await s.run(); s.advance(30_000); }
    const today = await s.sent();
    expect(today).toHaveLength(5);
    expect(today.map((x) => x.lead)).toEqual(order.slice(0, 5)); // in order
    const gaps = today.slice(1).map((x, i) => x.at - today[i]!.at);
    for (const g of gaps) expect(g).toBeGreaterThanOrEqual(defaultPolicy.whatsappMinGapSeconds * 1000); // never below the account's gap
    expect(new Set(gaps.map((g) => Math.round(g / 1000))).size).toBeGreaterThan(1); // jittered, not a fixed beat
    // the 15 others are still in the plan, with a real later time and a visible reason: nothing dropped, nothing hidden
    const rest = await s.engine.sdb.query<{ lead_id: string; state: string; next_run_at: string }>(`SELECT lead_id, state, next_run_at FROM agent_enrollments WHERE workspace_id=$WS AND agent_id='ag1' AND state='active' ORDER BY next_run_at, lead_id`);
    expect(rest).toHaveLength(15);
    expect(rest.every((r) => r.state === 'active' && new Date(r.next_run_at).getTime() > T0 + 20 * H)).toBe(true);
    expect(rest.map((r) => r.lead_id)).toEqual(order.slice(5)); // stable order carries over
    const next = await nextSendOf(s.engine.sdb, 'ag1', await getSteps(s.engine.sdb, 'ag1'), new Date(s.now()), s.engine.policy);
    expect(next.holds.length).toBeGreaterThan(0);
    expect(next.holds[0]!.text).toMatch(/is waiting until tomorrow \d\d:\d\d: your WhatsApp number can safely send 5 WhatsApp messages a day right now, so the rest are spread over the next days/);
    expect(next.holds[0]!.fix).toBeUndefined(); // no test-contact workaround for an account-level limit
    // tomorrow the next 5 go, in the same order, again spaced
    s.at(T0 + DAY - 1 * MIN);
    for (let t = 0; t < 80; t++) { await s.run(); s.advance(30_000); }
    const all = await s.sent();
    expect(all.length).toBe(10);
    expect(all.map((x) => x.lead)).toEqual(order.slice(0, 10));
    for (let i = 6; i < all.length; i++) expect(all[i]!.at - all[i - 1]!.at).toBeGreaterThanOrEqual(defaultPolicy.whatsappMinGapSeconds * 1000);
  });

  it('with a lower account gap, spacing is the 20-60 second jitter; with the default 120 s gap it is never below that', async () => {
    const lo = await world({ policy: { whatsappMinGapSeconds: 10 } });
    const p1 = new SendPacer(lo.engine, seq(0, 1));
    const sch = DEFAULT_SCHEDULE;
    expect((await p1.admit('whatsapp', sch)).go).toBe(true);
    const second = await p1.admit('whatsapp', sch);
    expect(second.go).toBe(false);
    if (!second.go) expect(second.at.getTime() - lo.now()).toBe(20_000); // rng 0 -> the 20 s end of the range
    const third = await p1.admit('whatsapp', sch);
    if (!third.go) expect(third.at.getTime() - lo.now()).toBe(20_000 + 60_000); // rng 1 -> 60 s after the previous slot
    const hi = await world();
    const p2 = new SendPacer(hi.engine, seq(0.5));
    await p2.admit('whatsapp', sch);
    const d = await p2.admit('whatsapp', sch);
    if (!d.go) expect(d.at.getTime() - hi.now()).toBeGreaterThanOrEqual(120_000);
  });

  it('capacity numbers: safe capacity today, the sentence, and the pre-launch spread note', async () => {
    const s = await world();
    for (let i = 0; i < 2; i++) await s.event(null, 'message_sent', 'whatsapp', (3 + i) * H);
    const cap = await safeCapacity(s.engine.sdb, s.engine.policy, new Date(T0));
    expect(cap.whatsapp).toMatchObject({ cap: 5, sent: 2, remaining: 3 });
    expect(cap.email).toMatchObject({ cap: null, remaining: null });
    expect(capacityLine(cap.whatsapp)).toBe('Your number can send up to 3 more today.');
    expect(spreadNote(42, 1, { cap: 5, sent: 0, remaining: 5 })).toMatch(/^42 people: 5 start today, the rest over the next 8 days\./);
    expect(spreadNote(3, 1, cap.whatsapp)).toBeNull(); // fits: nothing to say
    expect(spreadNote(3, 3, cap.whatsapp)).toMatch(/^3 people: 1 start today/); // 3 messages each within a day
    for (let i = 0; i < 3; i++) await s.event(null, 'error', 'whatsapp', (5 + i) * MIN);
    const paused = await safeCapacity(s.engine.sdb, s.engine.policy, new Date(T0));
    expect(paused.whatsapp.remaining).toBe(0);
    expect(capacityLine(paused.whatsapp)).toMatch(/paused for a while after repeated send errors/);
  });

  it('a queued approval of an "asks first" agent keeps the plan pacing when the owner approves it', async () => {
    const s = await world({ autonomy: 'asks_first' });
    const l = await s.lead('Approver');
    await s.event(l, 'message_sent', 'whatsapp', 10 * MIN, { tag: 'agent:ag1' }); // an earlier message from the plan, 10 minutes ago
    await s.agent([l.id]);
    await s.run();
    const ap = await s.engine.sdb.query<{ id: number }>(`SELECT id FROM approvals WHERE workspace_id=$WS AND status='pending'`);
    expect(ap).toHaveLength(1);
    expect(await s.engine.approve(Number(ap[0]!.id))).toBe(true);
    expect((await s.sent(l.id)).length).toBe(2); // not blocked by the old once-a-day rule
  });
});
