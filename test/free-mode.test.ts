/**
 * Unit 6.10: sending modes ("inform, never obstruct"). Engine level (PGlite, fake adapters, fake clock) plus the HTTP routes for the
 * mode, the one-time acknowledgement and the circuit-breaker resume.
 */
import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { checkAction, defaultPolicy, type PolicyConfig, type SendingMode } from '../src/policy.js';
import { runAgents, enrollLeads } from '../src/agents/runner.js';
import { DEFAULT_SCHEDULE, normalizeSteps, type StepInput } from '../src/agents/model.js';
import { insertAgent, getAgent } from '../src/agents/store.js';
import { BURST_JITTER_SECONDS, SendPacer, safeCapacity } from '../src/agents/pacing.js';
import { ACK_VERSION, readSending, recentWarnings, resumeWhatsapp, setHonorOptOuts, setSendingMode } from '../src/sending.js';
import { buildWorld, type World, type Tenant } from './helpers-isolation.js';
import type { Action, Lead } from '../src/types.js';

const T0 = Date.parse('2026-11-02T05:00:00Z'); // Mon 10:30 IST
const MIN = 60_000; const H = 60 * MIN; const DAY = 24 * H;
const WA = (): Action => ({ type: 'send_message', channel: 'whatsapp', intent: 'hi', body: 'Hi' });
const EM = (): Action => ({ type: 'send_message', channel: 'email', intent: 'hi', subject: 's', body: 'Hi' });

async function world(o: { ws?: string; mode?: SendingMode; policy?: Partial<PolicyConfig>; at?: number } = {}) {
  const db = await openDb();
  const ws = o.ws ?? 'ws_f';
  if (ws !== 'default') await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ($1,$1,$1) ON CONFLICT DO NOTHING`, [ws]);
  let clock = o.at ?? T0;
  const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
  const engine = new Engine({ db, workspaceId: ws, adapters, ...(o.mode ? { sendingMode: o.mode } : {}), now: () => new Date(clock), approval: 'off', policy: { ...defaultPolicy, ...(o.policy ?? {}) } });
  let n = 0;
  const lead = async (name: string, x: { consent?: Lead['consent']; phone?: string | null; email?: string | null } = {}) => {
    n++;
    const l = await engine.createLead({ name, phone: x.phone === null ? undefined : x.phone ?? `+9198765${String(10000 + n)}`, email: x.email === null ? undefined : x.email ?? `p${n}@example.com`, consent: x.consent ?? 'cold', wakeAt: null });
    return (await engine.getLead(l.id))!;
  };
  const event = async (l: Lead, kind: string, channel: string, msAgo: number, payload: Record<string, unknown> = {}) =>
    engine.sdb.query(`INSERT INTO events (workspace_id, lead_id, ts, kind, channel, direction, payload) VALUES ($WS,$1,$2::timestamptz,$3,$4,'out',$5::jsonb)`, [l.id, new Date(clock - msAgo).toISOString(), kind, channel, JSON.stringify(payload)]);
  const verdict = async (l: Lead, a: Action, mode: SendingMode) => checkAction(engine.sdb, (await engine.getLead(l.id))!, a, new Date(clock), engine.policy, { mode });
  const sent = async () => Number((await engine.sdb.query(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_sent'`))[0].n);
  return { db, engine, adapters, lead, event, verdict, sent, at: (t: number) => (clock = t), advance: (ms: number) => (clock += ms), now: () => clock };
}
const codes = (v: Awaited<ReturnType<Awaited<ReturnType<typeof world>>['verdict']>>) => (v.ok ? (v.warnings ?? []).map((w) => w.code) : []);
const why = (v: Awaited<ReturnType<Awaited<ReturnType<typeof world>>['verdict']>>) => (v.ok ? 'ok' : v.reason);

describe('policy matrix: each soft rule in free vs guarded', () => {
  it('cold WhatsApp', async () => {
    const s = await world(); const l = await s.lead('Cold Person');
    expect(why(await s.verdict(l, WA(), 'guarded'))).toMatch(/not usable/);
    const v = await s.verdict(l, WA(), 'free');
    expect(v.ok).toBe(true); expect(codes(v)).toEqual(['cold_whatsapp']);
    // an owner_provided person raises no cold warning in free mode, and counts as cold again if safeguards are switched on
    const o = await s.lead('Owner Said So', { consent: 'owner_provided' });
    expect(codes(await s.verdict(o, WA(), 'free'))).toEqual([]);
    expect(why(await s.verdict(o, WA(), 'guarded'))).toMatch(/not usable/);
  });
  it('do-not-disturb registry numbers', async () => {
    const s = await world(); const l = await s.lead('On Registry', { consent: 'existing_contact', phone: '+919800000001' });
    await s.db.query(`INSERT INTO dnd_numbers (workspace_id, phone) VALUES ('ws_f','+919800000001')`);
    expect(why(await s.verdict(l, WA(), 'guarded'))).toMatch(/not usable/);
    expect(codes(await s.verdict(l, WA(), 'free'))).toEqual(['dnd_registry']);
  });
  it('the global contact-hours window', async () => {
    const s = await world({ at: Date.parse('2026-11-02T22:00:00Z') }); // 03:30 IST
    const l = await s.lead('Night', { consent: 'existing_contact' });
    expect(why(await s.verdict(l, WA(), 'guarded'))).toBe('outside contact window');
    const v = await s.verdict(l, WA(), 'free');
    expect(codes(v)).toEqual(['outside_hours']);
    expect(v.ok && v.warnings![0]!.message).toBe('This is outside 9am-9pm.');
  });
  it('per-person spacing, daily cap and total cap (no plan: the owner\'s own sends)', async () => {
    const s = await world(); const l = await s.lead('Many', { consent: 'existing_contact' });
    for (let i = 0; i < 12; i++) await s.event(l, 'call_placed', 'voice', (30 + i) * H);
    await s.event(l, 'message_sent', 'email', 3 * H); await s.event(l, 'message_sent', 'email', 2 * H);
    expect(why(await s.verdict(l, EM(), 'guarded'))).toMatch(/max total touches/);
    const v = await s.verdict(l, EM(), 'free');
    expect(v.ok).toBe(true);
    expect(codes(v)).toEqual(expect.arrayContaining(['total_touch', 'daily_touch', 'spacing']));
  });
  it('email inbox cap', async () => {
    const s = await world({ policy: { emailDailyCapPerInbox: 2 } });
    const a = await s.lead('A', { consent: 'existing_contact' }); const b = await s.lead('B', { consent: 'existing_contact' });
    await s.event(a, 'message_sent', 'email', 5 * H); await s.event(a, 'message_sent', 'email', 6 * H);
    expect(why(await s.verdict(b, EM(), 'guarded'))).toBe('email inbox daily cap');
    expect(codes(await s.verdict(b, EM(), 'free'))).toEqual(['email_inbox_cap']);
  });
  it('WhatsApp ramp, no-reply guard and per-person cap', async () => {
    const s = await world(); const x = await s.lead('Other', { consent: 'existing_contact' });
    for (let i = 0; i < 5; i++) await s.event(x, 'message_sent', 'whatsapp', (4 + i) * H);
    const l = await s.lead('Target', { consent: 'existing_contact' });
    expect(why(await s.verdict(l, WA(), 'guarded'))).toBe('whatsapp daily cap for account age');
    const v = await s.verdict(l, WA(), 'free');
    expect(codes(v)).toContain('wa_ramp');
    expect(v.ok && v.warnings!.find((w) => w.code === 'wa_ramp')!.message).toMatch(/it has sent 5 so far and a safe level is about 5/);
    const t = await world(); const y = await t.lead('Quiet', { consent: 'existing_contact' });
    for (let i = 0; i < 15; i++) await t.event(y, 'message_sent', 'whatsapp', (30 + i) * H);
    const z = await t.lead('Z', { consent: 'existing_contact' });
    expect(why(await t.verdict(z, WA(), 'guarded'))).toMatch(/many sends and no replies/);
    expect(codes(await t.verdict(z, WA(), 'free'))).toContain('wa_no_reply');
  });
  it('the legacy default workspace ignores the mode: always guarded, even when asked for free', async () => {
    const s = await world({ ws: 'default' });
    expect(await s.engine.sendingMode()).toBe('guarded');
    await expect(setSendingMode(s.db, 'default', 'free')).rejects.toThrow();
    const l = await s.lead('Cold Legacy'); // default workspace, cold
    const r = await s.engine.humanReply(l.id, 'whatsapp', { body: 'hello' });
    expect(r.ok).toBe(false);
    expect((await readSending(s.db, 'default')).mode).toBe('guarded');
  });
  it('technical impossibility still blocks in free mode: no phone, no email, circuit breaker until Resume', async () => {
    const s = await world(); const l = await s.lead('No Phone', { phone: null, consent: 'existing_contact' });
    expect(why(await s.verdict(l, WA(), 'free'))).toMatch(/no phone number on record/);
    const e = await s.lead('No Email', { email: null, consent: 'existing_contact' });
    expect(why(await s.verdict(e, EM(), 'free'))).toMatch(/no email address on record/);
    const ok = await s.lead('Fine', { consent: 'existing_contact' });
    for (let i = 0; i < 3; i++) await s.event(ok, 'error', 'whatsapp', (5 + i) * MIN);
    expect(why(await s.verdict(ok, WA(), 'free'))).toMatch(/whatsapp paused: repeated send errors/);
    await resumeWhatsapp(s.db, 'ws_f', new Date(s.now()));
    s.advance(1000);
    expect(why(await s.verdict(ok, WA(), 'free'))).toBe('ok');
  });
});

describe("a person's own opt-out (honorOptOuts)", () => {
  it('is honoured by default in both modes; with honorOptOuts off it is recorded and warned about, not blocking; the default workspace never changes', async () => {
    const s = await world({ mode: 'free' });
    const l = await s.lead('Stopper', { consent: 'existing_contact' }); const m = await s.lead('Stopper Two', { consent: 'existing_contact' });
    await s.engine.markDnc(l.id, 'STOP'); await s.engine.markDnc(m.id, 'STOP');
    expect(why(await s.verdict(l, WA(), 'free'))).toBe('lead is DNC');
    expect(why(await s.verdict(l, WA(), 'guarded'))).toBe('lead is DNC');
    const off = await checkAction(s.engine.sdb, (await s.engine.getLead(l.id))!, WA(), new Date(s.now()), s.engine.policy, { mode: 'free', honorOptOuts: false });
    expect(off.ok).toBe(true);
    expect(off.ok && off.warnings!.map((w) => w.code)).toEqual(['opted_out']);
    expect(off.ok && off.warnings![0]!.message).toMatch(/2 people have asked to stop/);
    // through the engine: honoured until the owner turns it off in the workspace setting
    expect((await s.engine.humanReply(l.id, 'whatsapp', { body: 'hello' })).ok).toBe(false);
    await setHonorOptOuts(s.db, 'ws_f', false);
    const free = new Engine({ db: s.db, workspaceId: 'ws_f', adapters: s.adapters, now: () => new Date(s.now()), approval: 'off' });
    const sentTo = await free.humanReply(l.id, 'whatsapp', { body: 'hello' });
    expect(sentTo.ok).toBe(true);
    expect(await recentWarnings(s.db, 'ws_f', new Date(s.now()))).toHaveLength(1);
    // the default workspace: setHonorOptOuts is refused and opt-outs always block
    await expect(setHonorOptOuts(s.db, 'default', false)).rejects.toThrow();
  });
});

describe('engine: free vs guarded for a cold contact on the DND registry', () => {
  it('free: the message goes out and ONE warning is logged per rule per day with a count; guarded: held', async () => {
    const run = async (mode: SendingMode) => {
      const s = await world({ mode });
      const a = await s.lead('Reg One', { phone: '+919800000011' }); const b = await s.lead('Reg Two', { phone: '+919800000012' });
      await s.db.query(`INSERT INTO dnd_numbers (workspace_id, phone) VALUES ('ws_f','+919800000011'),('ws_f','+919800000012')`);
      const out = [];
      for (const l of [a, b]) { out.push(await s.engine.agentSend(l, { ...WA(), tag: 'agent:ag1' } as Action as never, { forceApproval: false, useWriter: false, extra: {}, plan: { agentId: 'ag1', outboundSteps: 1 } })); s.advance(2 * MIN); }
      return { s, out };
    };
    const free = await run('free');
    expect(free.out.map((o) => o.result)).toEqual(['sent', 'sent']);
    expect(await free.s.sent()).toBe(2);
    const ev = await free.s.engine.sdb.query<{ payload: any }>(`SELECT payload FROM events WHERE workspace_id=$WS AND kind='policy_warning' ORDER BY id`);
    const byCode = Object.fromEntries(ev.map((e) => [e.payload.code, e.payload.count]));
    expect(byCode.dnd_registry).toBe(2); expect(byCode.cold_whatsapp).toBe(2); // one row per rule, count of messages
    expect(ev.filter((e) => e.payload.code === 'dnd_registry')).toHaveLength(1);
    // a day later the warning is raised again (once per day)
    free.s.advance(DAY);
    await free.s.engine.agentSend((await free.s.engine.getLead((await free.s.engine.sdb.query<{ id: string }>(`SELECT id FROM leads WHERE workspace_id=$WS ORDER BY id LIMIT 1`))[0]!.id))!, { ...WA(), tag: 'agent:ag1' } as never, { forceApproval: false, useWriter: false, extra: {}, plan: { agentId: 'ag1', outboundSteps: 5 } });
    expect(Number((await free.s.engine.sdb.query(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='policy_warning' AND payload->>'code'='dnd_registry'`))[0].n)).toBe(2);
    const guarded = await run('guarded');
    expect(guarded.out.map((o) => o.result)).toEqual(['blocked', 'blocked']);
    expect(await guarded.s.sent()).toBe(0);
  });
  it("the owner's own sends (humanReply) get warnings in free mode and holds in guarded mode", async () => {
    for (const mode of ['free', 'guarded'] as const) {
      const s = await world({ mode }); const l = await s.lead('Twice', { consent: 'existing_contact' });
      expect((await s.engine.humanReply(l.id, 'email', { body: 'one' })).ok).toBe(true);
      const second = await s.engine.humanReply(l.id, 'email', { body: 'two' });
      expect(second.ok).toBe(mode === 'free');
      if (second.ok) expect(second.warnings!.map((w) => w.code)).toContain('spacing');
    }
  });
  it('isolation: one business in free mode does not change another in guarded mode', async () => {
    const db = await openDb();
    for (const ws of ['ws_x', 'ws_y']) await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ($1,$1,$1)`, [ws]);
    await setSendingMode(db, 'ws_y', 'guarded');
    expect((await readSending(db, 'ws_x')).mode).toBe('free'); // the default for a non-default business
    expect((await readSending(db, 'ws_y')).mode).toBe('guarded');
    expect((await readSending(db, 'default')).mode).toBe('guarded');
    const mk = (ws: string) => new Engine({ db, workspaceId: ws, adapters: { whatsapp: new FakeAdapter('whatsapp') }, now: () => new Date(T0), approval: 'off' });
    expect(await mk('ws_x').sendingMode()).toBe('free'); expect(await mk('ws_y').sendingMode()).toBe('guarded');
  });
});

describe('capacity numbers in free mode', () => {
  it('are marked as information, so no screen words them as a limit', async () => {
    const s = await world();
    const free = await safeCapacity(s.engine.sdb, s.engine.policy, new Date(T0), { mode: 'free' });
    expect([free.whatsapp.informational, free.email.informational]).toEqual([true, true]);
    const guarded = await safeCapacity(s.engine.sdb, s.engine.policy, new Date(T0), { mode: 'guarded' });
    expect([guarded.whatsapp.informational, guarded.email.informational]).toEqual([undefined, undefined]);
  });
});

describe('burst pacing in free mode', () => {
  it('spaces WhatsApp sends 4 to 12 seconds apart with jitter, never defers for a daily cap, and can be turned off', async () => {
    const s = await world({ mode: 'free' });
    let r = 0.0; const rng = () => { r = (r + 0.37) % 1; return r; };
    const pacer = new SendPacer(s.engine, rng, { mode: 'free', paceBursts: true });
    const times: number[] = []; let goes = 0;
    for (let i = 0; i < 200; i++) {
      const d = await pacer.admit('whatsapp', { ...DEFAULT_SCHEDULE, from: '00:00', to: '23:59' });
      if (d.go) goes++; else { expect(d.kind).toBe('spacing'); times.push(d.at.getTime()); }
    }
    expect(goes).toBe(1); // only the first goes now; hundreds are never fired in one second, and none is deferred to tomorrow by a cap
    expect(times).toHaveLength(199);
    const gaps = times.slice(1).map((t, i) => t - times[i]!);
    for (const g of gaps) { expect(g).toBeGreaterThanOrEqual(BURST_JITTER_SECONDS[0] * 1000); expect(g).toBeLessThanOrEqual(BURST_JITTER_SECONDS[1] * 1000); }
    expect(new Set(gaps.map((g) => Math.round(g / 1000))).size).toBeGreaterThan(2);
    expect(times[times.length - 1]! - s.now()).toBeLessThan(DAY); // 200 messages inside a day, with no capacity wall
    const off = new SendPacer(s.engine, rng, { mode: 'free', paceBursts: false });
    for (let i = 0; i < 20; i++) expect((await off.admit('whatsapp', DEFAULT_SCHEDULE)).go).toBe(true);
    const email = new SendPacer(s.engine, rng, { mode: 'free', paceBursts: true });
    for (let i = 0; i < 20; i++) expect((await email.admit('email', DEFAULT_SCHEDULE)).go).toBe(true);
  });
});

describe('scenarios through the runner (free mode)', () => {
  async function campaign(people: number, steps: StepInput[], o: { stopIndex?: number } = {}) {
    const s = await world({ mode: 'free', policy: {} });
    const st = normalizeSteps(steps); if (!st.ok) throw new Error(st.error);
    const leads: Lead[] = [];
    for (let i = 0; i < people; i++) leads.push(await s.lead(`Person ${String(i).padStart(2, '0')}`));
    if (o.stopIndex !== undefined) await s.engine.markDnc(leads[o.stopIndex]!.id, 'STOP');
    await insertAgent(s.engine.sdb, { id: 'ag1', name: 'Hi', template: 'custom', status: 'running', autonomy: 'acts_alone', goal: '', schedule: { ...DEFAULT_SCHEDULE, from: '00:00', to: '23:59' }, channels: ['whatsapp'], allowedTools: [], stopRules: { booked: true, optedOut: true, replied: false, onlyLeads: leads.map((l) => l.id) }, budgetInr: 100000 }, st.steps, new Date(s.now()));
    await enrollLeads(s.engine, (await getAgent(s.engine.sdb, 'ag1'))!, st.steps, leads.map((l) => l.id));
    return { s, leads };
  }
  it('"send hi to my own number three times 5 minutes apart": all three go out, no hold, no cold question', async () => {
    const { s, leads } = await campaign(1, [{ text: 'Hi {first_name}', kind: 'whatsapp' }, { text: 'Hi {first_name}', kind: 'whatsapp', delayMinutes: 5 }, { text: 'Hi {first_name}', kind: 'whatsapp', delayMinutes: 5 }]);
    for (let t = 0; t < 40; t++) { await runAgents(s.engine, { rng: () => 0.5 }); s.advance(MIN); }
    expect(await s.sent()).toBe(3);
    expect(await s.engine.sdb.query(`SELECT 1 FROM events WHERE workspace_id=$WS AND kind='policy_block'`)).toHaveLength(0);
    const w = await recentWarnings(s.db, 'ws_f', new Date(s.now()));
    expect(w.map((x) => x.code)).toEqual(['cold_whatsapp']); // one heads-up, count 3
    expect(w[0]!.count).toBe(3); expect(leads).toHaveLength(1);
  });
  it('a cold-list campaign of 20: all sent, warnings shown once, nothing deferred by a daily cap, STOP respected', async () => {
    const { s, leads } = await campaign(20, [{ text: 'Hello {first_name}', kind: 'whatsapp' }], { stopIndex: 7 });
    for (let t = 0; t < 40; t++) { await runAgents(s.engine, { rng: () => 0.5 }); s.advance(MIN); }
    expect(await s.sent()).toBe(19); // everyone but the person who asked to stop (far beyond the new number's ramp of 5, none held by a cap)
    const to = (await s.engine.sdb.query<{ lead_id: string }>(`SELECT lead_id FROM events WHERE workspace_id=$WS AND kind='message_sent'`)).map((r) => r.lead_id);
    expect(to).not.toContain(leads[7]!.id);
    const w = await recentWarnings(s.db, 'ws_f', new Date(s.now()));
    expect(w.filter((x) => x.code === 'cold_whatsapp')).toHaveLength(1); // once, with a count
    expect(w.find((x) => x.code === 'cold_whatsapp')!.count).toBe(19);
    expect(w.find((x) => x.code === 'wa_ramp')).toBeTruthy();
    expect(await s.engine.sdb.query(`SELECT 1 FROM events WHERE workspace_id=$WS AND kind='policy_block'`)).toHaveLength(0);
  });
});

describe('the one-time acknowledgement, the mode setting and Resume (HTTP)', () => {
  let w: World; let A: Tenant;
  const WS = (p = '') => `/api/v1/workspaces/${A.wsId}${p}`;
  it('is required once, records who/when/version, re-shows when the text version changes; roles and audit', async () => {
    w = await buildWorld({ sending: 'free', ack: false }); A = w.A;
    try {
      const agent = A.agentId;
      // before the acknowledgement: starting an agent and an owner reply answer 409 with the text; nothing else is blocked
      const start = await w.call('POST', WS(`/agents/${agent}/start`), A.users.member, {});
      expect(start.status).toBe(409);
      const body = await start.json() as any;
      expect(body.error).toBe('acknowledgement_required'); expect(body.text).toMatch(/You decide who you message and when/); expect(body.text).toMatch(/I will show warnings but I will not block you/);
      expect((await w.call('POST', WS(`/threads/${A.leads[0]!.id}/messages`), A.users.member, { text: 'hi', channel: 'email' })).status).toBe(409);
      // tamper-proof: an API key cannot accept for a person; a stale version is refused; a viewer cannot
      expect((await w.call('POST', WS('/sending/acknowledge'), { bearer: A.keys.admin }, { version: ACK_VERSION })).status).toBe(403);
      expect((await w.call('POST', WS('/sending/acknowledge'), A.users.member, { version: 999 })).status).toBe(409);
      expect((await w.call('POST', WS('/sending/acknowledge'), A.users.viewer, { version: ACK_VERSION })).status).toBe(403);
      const ok = await w.call('POST', WS('/sending/acknowledge'), A.users.member, { version: ACK_VERSION });
      expect(ok.status).toBe(200);
      const st = (await ok.json()) as any;
      expect(st.ackRequired).toBe(false); expect(st.ack).toMatchObject({ by: A.users.member.id, role: 'member', version: ACK_VERSION });
      expect(await w.app.db.query(`SELECT 1 FROM audit_log WHERE workspace_id=$1 AND action='sending.acknowledge'`, [A.wsId])).toHaveLength(1);
      expect((await w.call('POST', WS(`/agents/${agent}/start`), A.users.member, {})).status).toBe(200);
      // the generic settings route cannot write the acknowledgement or the mode
      const smuggle = await w.call('PUT', WS('/settings'), A.users.owner, { values: { SENDING_ACK: '{"by":"x","at":"2026-01-01T00:00:00Z","version":1}', SENDING_MODE: 'free' } });
      expect(smuggle.status).toBe(400);
      // a new wording version shows the card again
      await w.app.db.query(`UPDATE settings SET value=$2 WHERE workspace_id=$1 AND key='SENDING_ACK'`, [A.wsId, JSON.stringify({ by: 'u', role: 'owner', at: '2026-01-01T00:00:00Z', version: ACK_VERSION - 1 })]);
      expect(((await (await w.call('GET', WS('/sending'), A.users.viewer)).json()) as any).ackRequired).toBe(true);
      // mode: owner/admin only, audited
      expect((await w.call('PUT', WS('/sending'), A.users.member, { mode: 'guarded' })).status).toBe(403);
      expect((await w.call('PUT', WS('/sending'), A.users.viewer, { mode: 'guarded' })).status).toBe(403);
      const g = await w.call('PUT', WS('/sending'), A.users.admin, { mode: 'guarded', paceBursts: false });
      expect(g.status).toBe(200);
      const gs = (await g.json()) as any; expect(gs).toMatchObject({ mode: 'guarded', paceBursts: false, ackRequired: false });
      expect(await w.app.db.query(`SELECT 1 FROM audit_log WHERE workspace_id=$1 AND action='sending.mode'`, [A.wsId])).toHaveLength(1);
      expect((await w.call('PUT', WS('/sending'), A.users.owner, { honorOptOuts: false })).status).toBe(200);
      expect((await w.call('PUT', WS('/sending'), A.users.owner, { mode: 'nonsense' })).status).toBe(400);
      // the other business is untouched, and the default workspace cannot be switched
      expect(((await (await w.call('GET', `/api/v1/workspaces/${w.B.wsId}/sending`, w.B.users.owner)).json()) as any).mode).toBe('free');
      expect((await w.call('PUT', `/api/v1/workspaces/${w.B.wsId}/sending`, A.users.owner, { mode: 'guarded' })).status).toBe(404);
      // Resume: logged and audited
      expect((await w.call('POST', WS('/sending/resume'), A.users.member, {})).status).toBe(200);
      expect(await w.app.db.query(`SELECT 1 FROM audit_log WHERE workspace_id=$1 AND action='sending.resume_whatsapp'`, [A.wsId])).toHaveLength(1);
    } finally { await w.close(); }
  });
});

describe('Nimbus prompt and card rules', () => {
  it('free mode tells Nimbus to stop asking consent questions and to mention a heads-up once; guarded keeps the old flow', async () => {
    const { buildSystemPrompt } = await import('../src/assistant/prompt.js');
    const free = buildSystemPrompt({ packs: [], role: 'owner', sendingMode: 'free' });
    const guarded = buildSystemPrompt({ packs: [], role: 'owner', sendingMode: 'guarded' });
    expect(free).toMatch(/Never ask permission-like questions about consent, relationship/);
    expect(free).toMatch(/mention it ONCE/);
    expect(free).toMatch(/set_honor_opt_outs/);
    expect(guarded).not.toMatch(/SENDING MODE IS FREE/);
  });
  it('the heads-up lines are computed from the real audience, max 3, with numbers', async () => {
    const { headsUpFor } = await import('../src/assistant/tools/heads-up.js');
    const s = await world({ mode: 'free' });
    for (let i = 0; i < 4; i++) {
      await s.lead(`Reg ${i}`, { phone: `+91980000010${i}`, consent: 'cold' });
      await s.db.query(`INSERT INTO dnd_numbers (workspace_id, phone) VALUES ('ws_f', $1)`, [`+91980000010${i}`]);
    }
    const h = await headsUpFor(s.engine.sdb, { cfg: s.engine.policy, now: new Date(s.now()), channels: ['whatsapp'], audienceCount: 200, whatsappPerPerson: 1, honorOptOuts: true, window: { from: '00:00', to: '23:59' } });
    expect(h!.lines.length).toBeLessThanOrEqual(3);
    expect(h!.lines[0]).toBe('4 of these numbers are on the do-not-disturb registry.');
    expect(h!.lines.join(' ')).toMatch(/200 messages today is likely to be restricted by WhatsApp; it has sent 0 so far/);
    expect(h!.detail.length).toBeGreaterThan(0);
  });
});
