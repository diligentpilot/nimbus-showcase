/** Unit 6.11: preflight (the shadow world) predicts what the REAL runner then does. PGlite, fake adapters, fake clock, no network. */
import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { defaultPolicy } from '../src/policy.js';
import { runAgents, enrollLeadsDetailed } from '../src/agents/runner.js';
import { DEFAULT_SCHEDULE, normalizeSteps, type StepInput } from '../src/agents/model.js';
import { insertAgent, getAgent, getSteps } from '../src/agents/store.js';
import { preflight, type PreflightSpec } from '../src/agents/preflight.js';
import { applyAgentEdit } from '../src/agents/edit.js';

const T0 = Date.parse('2026-11-02T05:00:00Z'); // Mon 10:30 IST
const ANY = { ...DEFAULT_SCHEDULE, from: '00:00', to: '23:59' };

async function world(o: { connected?: boolean } = {}) {
  const db = await openDb();
  await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('w1','W1','w1')`);
  let clock = T0;
  const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
  const engine = new Engine({ db, workspaceId: 'w1', adapters, policy: defaultPolicy, approval: 'off', sendingMode: 'free', paceBursts: true, honorOptOuts: true, now: () => new Date(clock) });
  const off = o.connected === false;
  const rt: any = { engine, policy: defaultPolicy, approval: 'off', channels: { dryRun: { whatsapp: off, email: off, voice: off } } };
  const ctx = { db, workspaceId: 'w1', now: () => new Date(clock), runtime: async () => rt };
  const lead = (name = 'Prakhar', n = 1) => engine.createLead({ name, company: 'Own', email: `p${n}@own.in`, phone: `+91900000000${n}`, consent: 'owner_provided' });
  const steps = (inputs: StepInput[]) => { const r = normalizeSteps(inputs); if (!r.ok) throw new Error(r.error); return r.steps; };
  const spec = (ids: string[], inputs: StepInput[], extra: Partial<PreflightSpec> = {}): PreflightSpec => ({ name: 'Hi agent', template: 'custom', goal: 'hi', autonomy: 'acts_alone', schedule: ANY, channels: ['whatsapp'], stopRules: { booked: true, optedOut: true, replied: false }, budgetInr: 500, steps: steps(inputs), leadIds: ids, ...extra });
  const launch = async (s: PreflightSpec, id = 'ag_real') => {
    await insertAgent(engine.sdb, { id, name: s.name, template: s.template, status: 'running', autonomy: s.autonomy, goal: s.goal, schedule: s.schedule, channels: s.channels, allowedTools: [], stopRules: { ...s.stopRules, ...(s.leadIds?.length ? { onlyLeads: s.leadIds } : {}) }, budgetInr: s.budgetInr }, s.steps, new Date(clock));
    const row = (await getAgent(engine.sdb, id))!;
    return s.leadIds?.length ? enrollLeadsDetailed(engine, row, s.steps, s.leadIds) : null;
  };
  const realSends = async (id = 'ag_real') => (await db.query<any>(`SELECT ts, lead_id FROM events WHERE kind='message_sent' AND payload->>'tag'=$1 ORDER BY id`, [`agent:${id}`])).map((e) => new Date(e.ts).getTime());
  const runFor = async (minutes: number) => { for (let i = 0; i <= minutes * 2; i++) { clock = T0 + i * 30_000; await runAgents(engine); } };
  return { db, engine, ctx, adapters, lead, steps, spec, launch, realSends, runFor, set: (t: number) => (clock = t) };
}

const HI3: StepInput[] = [{ text: 'Hi {first_name}', kind: 'whatsapp' }, { text: 'Hi again', kind: 'whatsapp', delayMinutes: 5 }, { text: 'Hi once more', kind: 'whatsapp', delayMinutes: 5 }];

describe('preflight: the prediction is what really happens', () => {
  it('three hi messages five minutes apart: predicted sends equal the real sends (count and times)', async () => {
    const w = await world();
    const a = await w.lead();
    const spec = w.spec([a.id], HI3);
    const before = await w.db.query<any>(`SELECT count(*)::int AS n FROM agents`);
    const p = await preflight(w.ctx, { kind: 'launch', spec }, { capMs: 60_000 });
    expect(p.degraded ?? p.mode).toBe('shadow');
    expect(p.verdict).toBe('ready');
    expect(p.enrolled).toHaveLength(1);
    expect(p.sends).toHaveLength(3);
        // nothing was written to the real database
    expect((await w.db.query<any>(`SELECT count(*)::int AS n FROM agents`))[0].n).toBe(before[0].n);
    expect((await w.db.query<any>(`SELECT count(*)::int AS n FROM events WHERE kind='message_sent'`))[0].n).toBe(0);
    await w.launch(spec);
    await w.runFor(15);
    const real = await w.realSends();
    expect(real).toHaveLength(p.sends.length);
    real.forEach((t, i) => expect(Math.abs(t - new Date(p.sends[i]!.at).getTime())).toBeLessThan(31_000));
  });

  it('a channel that is not connected is a blocker with a connect fix', async () => {
    const w = await world({ connected: false });
    const a = await w.lead();
    const p = await preflight(w.ctx, { kind: 'launch', spec: w.spec([a.id], HI3) }, { capMs: 60_000 });
    expect(p.verdict).toBe('will_not_work');
    expect(p.blockers.some((b) => b.code === 'channel_not_connected_whatsapp')).toBe(true);
    expect(p.autoFixes.some((f) => f.id === 'connect_whatsapp')).toBe(true);
  });

  it('a window that is already closed is a heads-up with the real first time, and the real run agrees', async () => {
    const w = await world();
    const a = await w.lead();
    w.set(Date.parse('2026-11-02T15:30:00Z')); // 21:00 IST
    const spec = w.spec([a.id], [{ text: 'Hi', kind: 'whatsapp' }], { schedule: { ...DEFAULT_SCHEDULE, from: '10:00', to: '18:00' } });
    const p = await preflight(w.ctx, { kind: 'launch', spec }, { capMs: 60_000 });
    expect(p.verdict).toBe('ready_with_heads_up');
    expect(p.headsUps.join(' ')).toMatch(/closed right now/);
    expect(p.autoFixes.some((f) => f.id === 'open_window')).toBe(true);
    expect(p.firstSendAt).not.toBeNull();
    expect(new Date(p.firstSendAt!).toISOString()).toBe('2026-11-03T04:30:00.000Z'); // 10:00 IST next morning
  });

  it('a targeted audience that cannot be enrolled is will_not_work: nobody would be in it', async () => {
    const w = await world();
    const p = await preflight(w.ctx, { kind: 'launch', spec: w.spec(['ghost_id'], HI3) }, { capMs: 60_000 });
    expect(p.verdict).toBe('will_not_work');
    expect(p.blockers[0]!.code).toBe('nobody_enrolled');
    expect(p.notEnrolled[0]!.reason).toMatch(/not found/);
  });

  it('a later agent for a person whose first agent finished still enrolls and sends (the live failure)', async () => {
    const w = await world();
    const a = await w.lead();
    await w.launch(w.spec([a.id], [{ text: 'Hi', kind: 'whatsapp' }]), 'ag_first');
    await w.runFor(2);
    expect((await w.db.query<any>(`SELECT state FROM agent_enrollments WHERE agent_id='ag_first'`))[0].state).toBe('done');
    w.set(T0 + 3_600_000);
    const p = await preflight(w.ctx, { kind: 'launch', spec: w.spec([a.id], [{ text: 'Hi again later', kind: 'whatsapp' }], { name: 'Second' }) }, { capMs: 60_000 });
    expect(p.enrolled).toHaveLength(1);
    expect(p.sends.length).toBe(1);
    expect(p.verdict).not.toBe('will_not_work');
  });

  it('a placeholder with no name is a heads-up', async () => {
    const w = await world();
    const a = await w.engine.createLead({ name: '+919000000009', phone: '+919000000009', consent: 'owner_provided' });
    const p = await preflight(w.ctx, { kind: 'launch', spec: w.spec([a.id], [{ text: 'Hi {first_name}', kind: 'whatsapp' }]) }, { capMs: 60_000 });
    expect(p.headsUps.join(' ')).toMatch(/no real name/);
  });

  it('an edit is applied in place: same agent id, a new time recomputes the next send, and preflight predicted it', async () => {
    const w = await world();
    const a = await w.lead();
    const spec = w.spec([a.id], [{ text: 'Hi', kind: 'whatsapp' }], { schedule: { ...DEFAULT_SCHEDULE, from: '18:00', to: '21:00' } });
    await w.launch(spec);
    const row = (await getAgent(w.engine.sdb, 'ag_real'))!;
    const patch = { schedule: { ...DEFAULT_SCHEDULE, from: '10:30', to: '21:00' } };
    const p = await preflight(w.ctx, { kind: 'edit', agentId: 'ag_real', patch }, { capMs: 60_000 });
    expect(p.mode).toBe('shadow');
    expect(p.impact?.peopleInFlow).toBe(1);
    expect(p.sends).toHaveLength(1);
    expect(new Date(p.sends[0]!.at).getTime()).toBe(T0); // now: the window opens at 10:30 and it is 10:30
    // the real edit
    await applyAgentEdit(w.engine, row, patch);
    await runAgents(w.engine);
    expect(await w.realSends()).toHaveLength(1);
    expect((await w.db.query<any>(`SELECT count(*)::int AS n FROM agents`))[0].n).toBe(1);
    expect((await getSteps(w.engine.sdb, 'ag_real')).length).toBe(1);
  });

  it('degrades to the deterministic checks and says so when the shadow world cannot run', async () => {
    const w = await world();
    const a = await w.lead();
    const p = await preflight(w.ctx, { kind: 'launch', spec: w.spec([a.id], HI3) }, { capMs: -1 });
    expect(p.mode).toBe('deterministic');
    expect(p.degraded).toMatch(/basic checks/);
  });
});
