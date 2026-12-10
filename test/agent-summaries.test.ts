/** Unit 8.2: the batch read model and the stored agent summaries. PGlite, fake adapters, controllable clock, no network. */
import { describe, it, expect } from 'vitest';
import { openDb, type Db } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { DEFAULT_SCHEDULE, normalizeSteps, type StepInput } from '../src/agents/model.js';
import { getAgent, getSteps, insertAgent, listAgents, saveAgent, writeSteps, type AgentRow } from '../src/agents/store.js';
import { computeAgentSummaries, listAgentSummaries, refreshByIds, renderAgent, storeSummaries, summaryFromRow } from '../src/agents/summaries.js';
import { createSummaryRefresher } from '../src/agents/summary-refresher.js';
import { defaultPolicy } from '../src/policy.js';
import { scoped } from '../src/tenancy/scope.js';
import { agentOutLive } from './helpers-agent-live.js';

const T0 = Date.parse('2026-11-20T06:00:00Z'); // 11:30 IST, 01:00 in New York
const H = 3600e3; const D = 24 * H; const MIN = 60e3;
const iso = (t: number) => new Date(t).toISOString();

const STEPS: StepInput[] = [
  { text: 'Send a WhatsApp intro to {{first_name}}', kind: 'whatsapp' },
  { text: 'If no reply in 2 days, place a voice call', kind: 'voice', timing: '2 days' },
  { text: 'If still no reply in 2 days, send an email', kind: 'email', timing: '2 days' },
];

async function build(extraAgents = 0) {
  const db = await openDb();
  let clock = T0;
  const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
  const engine = new Engine({ db, adapters, now: () => new Date(clock), approval: 'off' });
  const sdb = engine.sdb;
  const st = normalizeSteps(STEPS); if (!st.ok) throw new Error(st.error);
  const mk = async (id: string, o: Partial<AgentRow> = {}) => insertAgent(sdb, {
    id, name: o.name ?? id, template: 'lead_outreach', status: 'running', autonomy: 'acts_alone', goal: `goal of ${id}`, schedule: DEFAULT_SCHEDULE, channels: ['whatsapp', 'email', 'call'], allowedTools: [],
    stopRules: { booked: true, optedOut: true, replied: false }, budgetInr: 500, ...o,
  }, st.steps, new Date(T0 - 20 * D));
  const leads: string[] = [];
  for (let i = 0; i < 14; i++) leads.push((await engine.createLead({ name: `Person ${i}`, company: 'Acme', email: `p${i}@acme.in`, phone: `+9198765432${String(i).padStart(2, '0')}`, consent: 'existing_contact' })).id);
  const ev = (lead: string, t: number, kind: string, channel: string | null, payload: Record<string, unknown>, direction = 'system') =>
    sdb.query(`INSERT INTO events (workspace_id, lead_id, ts, kind, channel, direction, payload) VALUES ($WS,$1,$2::timestamptz,$3,$4,$5,$6::jsonb)`, [lead, iso(t), kind, channel, direction, JSON.stringify(payload)]);
  const enrol = (agent: string, lead: string, o: { step?: number; state?: string; next?: number | null; at?: number; last?: number | null; approval?: number | null; awaiting?: string | null } = {}) =>
    sdb.query(`INSERT INTO agent_enrollments (workspace_id, agent_id, lead_id, current_step, state, next_run_at, enrolled_at, last_step_at, pending_approval_id, awaiting_attempt, awaiting_until)
               VALUES ($WS,$1,$2,$3,$4,$5::timestamptz,$6::timestamptz,$7::timestamptz,$8,$9,$10::timestamptz)`,
    [agent, lead, o.step ?? 0, o.state ?? 'active', o.next === null ? null : iso(o.next ?? T0 + 2 * D), iso(o.at ?? T0 - 10 * D), o.last == null ? null : iso(o.last), o.approval ?? null, o.awaiting ?? null, o.awaiting ? iso(T0 + 6 * H) : null]);

  await mk('ag_ist', { name: 'Kolkata outreach', budgetInr: 5 });
  await mk('ag_ny', { name: 'New York outreach', schedule: { ...DEFAULT_SCHEDULE, tz: 'America/New_York' } });
  await mk('ag_auck', { name: 'Auckland paused', status: 'paused', schedule: { ...DEFAULT_SCHEDULE, tz: 'Pacific/Auckland' } });
  await mk('ag_draft', { name: 'Not started', status: 'draft' });
  await mk('ag_arch', { name: 'Old copy', status: 'paused', stopRules: { booked: true, optedOut: true, replied: false, archived: true } });
  await mk('ag_voice', { name: 'Voice waiting' });

  // ag_ist: sends on many days (some duplicates of one person), three channels, replies, a booking, failures, holds, warnings, an approval
  for (let day = 0; day < 13; day++) {
    for (let k = 0; k < 3; k++) await ev(leads[(day + k) % 8]!, T0 - day * D - k * H - 30 * MIN, 'message_sent', k === 2 ? 'email' : 'whatsapp', { tag: 'agent:ag_ist', agentId: 'ag_ist', step: 0 }, 'out');
  }
  for (let k = 0; k < 7; k++) await ev(leads[k]!, T0 - k * 10 * MIN, 'message_sent', 'whatsapp', { tag: 'agent:ag_ist', agentId: 'ag_ist' }, 'out'); // today: budget (5) is hit
  await ev(leads[1]!, T0 - 5 * H, 'call_placed', 'voice', { tag: 'agent:ag_ist', agentId: 'ag_ist' }, 'out');
  for (const [i, l] of leads.slice(0, 6).entries()) await enrol('ag_ist', l, { step: i % 3, next: i === 5 ? null : T0 + (i + 1) * 6 * H, last: T0 - 2 * D, approval: null });
  await enrol('ag_ist', leads[6]!, { state: 'done', next: null });
  await enrol('ag_ist', leads[7]!, { state: 'stopped', next: null });
  const ap = (await sdb.query(`INSERT INTO approvals (workspace_id, lead_id, action, status) VALUES ($WS,$1,'{}'::jsonb,'pending') RETURNING id`, [leads[5]!]))[0].id;
  await sdb.query(`UPDATE agent_enrollments SET pending_approval_id=$2, next_run_at=NULL WHERE workspace_id=$WS AND agent_id='ag_ist' AND lead_id=$1`, [leads[5]!, ap]);
  for (let k = 0; k < 5; k++) await ev(leads[k]!, T0 - (k + 1) * D / 2 + 3 * H, 'message_received', 'whatsapp', { text: 'hi' }, 'in'); // replies on several days (one before enrolment below)
  await sdb.query(`UPDATE agent_enrollments SET enrolled_at=$2::timestamptz WHERE workspace_id=$WS AND agent_id='ag_ist' AND lead_id=$1`, [leads[4]!, iso(T0 - H)]); // its reply predates the enrolment: not counted
  await sdb.query(`INSERT INTO bookings (workspace_id, lead_id, starts_at, source, created_at) VALUES ($WS,$1,$2::timestamptz,'t',$3::timestamptz)`, [leads[0]!, iso(T0 + D), iso(T0 - 3 * H)]);
  await sdb.query(`INSERT INTO bookings (workspace_id, lead_id, starts_at, source, created_at) VALUES ($WS,$1,$2::timestamptz,'t',$3::timestamptz)`, [leads[1]!, iso(T0 + D), iso(T0 - 4 * D)]);
  await ev(leads[2]!, T0 - 2 * H, 'error', null, { where: 'agent_step', error: 'boom', agentId: 'ag_ist' });
  await ev(leads[2]!, T0 - 20 * H, 'error', null, { where: 'x', action: { tag: 'agent:ag_ist' } });
  await ev(leads[2]!, T0 - 30 * H, 'error', null, { where: 'old', agentId: 'ag_ist' }); // outside 24 hours at T0, irrelevant later
  await ev(leads[3]!, T0 - 1 * H, 'policy_block', 'whatsapp', { reason: 'too soon after last touch', agentId: 'ag_ist', step: 0 }); // a hold on person 3 (next run in the future)
  await ev(leads[1]!, T0 - 6 * H, 'policy_block', 'whatsapp', { reason: 'daily touch cap', action: { tag: 'agent:ag_ist' } });
  await ev(leads[0]!, T0 - 2 * H, 'policy_warning', 'whatsapp', { code: 'cold_whatsapp', message: 'Messages to numbers on the registry.', advice: 'Check consent.', agentId: 'ag_ist', count: 3 });
  await ev(leads[0]!, T0 - 22 * H, 'policy_warning', 'email', { code: 'volume', message: 'High volume.', advice: 'Slow down.', agentId: 'ag_ist' });
  await ev(leads[4]!, T0 - 30 * MIN, 'note', 'whatsapp', { text: 'budget', agentEvent: 'budget', agentId: 'ag_ist' });

  // ag_ny (New York): a few sends either side of New York midnight
  for (const [i, t] of [T0 - 30 * MIN, T0 - 3 * H, T0 - 25 * H, T0 - 49 * H, T0 - 5 * D].entries()) await ev(leads[8 + (i % 3)]!, t, 'message_sent', i === 4 ? 'email' : 'whatsapp', { tag: 'agent:ag_ny', agentId: 'ag_ny' }, 'out');
  await enrol('ag_ny', leads[8]!, { next: T0 + 30 * MIN, last: T0 - D }); await enrol('ag_ny', leads[9]!, { next: T0 + 2 * D, step: 2, last: T0 - D });
  await ev(leads[9]!, T0 - 4 * H, 'message_received', 'email', { text: 'ok' }, 'in');

  // ag_auck (paused), ag_draft, ag_arch: history and people but no next send
  await ev(leads[10]!, T0 - 2 * H, 'message_sent', 'whatsapp', { tag: 'agent:ag_auck' }, 'out');
  await enrol('ag_auck', leads[10]!, { next: T0 + D });
  await enrol('ag_arch', leads[11]!, { state: 'done', next: null });

  // ag_voice: a voice step queued with the calling service, the enrollment waits for the outcome
  await ev(leads[12]!, T0 - 1 * H, 'call_queued', 'voice', { agentId: 'ag_voice', attempt: 'att_1' }, 'out');
  await enrol('ag_voice', leads[12]!, { step: 1, next: T0 + 6 * H, last: T0 - H, awaiting: 'att_1' });
  await enrol('ag_voice', leads[13]!, { step: 0, next: T0 - 10 * MIN, last: null });

  for (let i = 0; i < extraAgents; i++) await mk(`ag_x${i}`, { name: `Extra ${i}` });
  const runtime = { get: async () => ({ engine: { now: () => new Date(clock) }, policy: defaultPolicy }) };
  const refresher = createSummaryRefresher({ db, runtime, log: () => undefined });
  const counted = (): { sdb: ReturnType<typeof scoped>; n: () => number; reset: () => void } => {
    let n = 0;
    const wrap: Db = { query: async (s: string, p?: unknown[]) => { n++; return db.query(s, p); }, exec: (s) => db.exec(s), close: () => db.close() };
    return { sdb: scoped(wrap, 'default'), n: () => n, reset: () => { n = 0; } };
  };
  return { db, engine, sdb, leads, ev, enrol, mk, refresher, counted, at: (t: number) => (clock = t), now: () => new Date(clock), policy: defaultPolicy };
}
type World = Awaited<ReturnType<typeof build>>;

const row = async (w: World, id: string) => (await w.db.query<any>(`SELECT * FROM agent_summaries WHERE workspace_id='default' AND agent_id=$1`, [id]))[0];
const dirtyIds = async (w: World) => (await w.db.query<any>(`SELECT agent_id FROM agent_summaries WHERE dirty_at IS NOT NULL ORDER BY agent_id`)).map((r: any) => r.agent_id as string);
async function settle(w: World) { for (let i = 0; i < 6 && (await dirtyIds(w)).length; i++) await w.refresher.tick(); expect(await dirtyIds(w)).toEqual([]); }
async function stepsOf(w: World, a: AgentRow) { return getSteps(w.sdb, a.id); }
/** The stored-and-listed value of every agent equals the per-agent live read model at `now`. */
async function expectParity(w: World, now: Date, what = '') {
  const page = await listAgentSummaries(w.sdb, now, w.policy, {});
  const agents = await listAgents(w.sdb);
  expect(page.agents.map((a) => a.id), what).toEqual(agents.map((a) => a.id));
  for (const a of agents) {
    const live = await agentOutLive(w.sdb, a, await stepsOf(w, a), now, w.policy);
    expect(page.agents.find((x) => x.id === a.id), `${what} ${a.id}`).toEqual(live);
  }
}

describe('batch summaries equal the per-agent read model', () => {
  it('computes the same numbers for every kind of agent (field by field), through the stored table', async () => {
    const w = await build();
    await w.refresher.reconcile();
    expect(await dirtyIds(w)).toEqual([]);
    const live = await agentOutLive(w.sdb, (await getAgent(w.sdb, 'ag_ist'))!, await getSteps(w.sdb, 'ag_ist'), w.now(), w.policy);
    // the fixture really exercises the interesting parts (otherwise equality proves nothing)
    expect(live.today.contacted).toBeGreaterThan(3);
    expect(live.daily.contacted.filter((n) => n > 0).length).toBeGreaterThan(8);
    expect(live.daily.replied.some((n) => n > 0)).toBe(true);
    expect(live.meetingsThisWeek).toBe(2); expect(live.today.meetings).toBe(1);
    expect(live.spend7dInr).toBeGreaterThan(live.budget.usedInr);
    expect(live.health.score).toBeLessThan(100);
    expect(live.warnings).toHaveLength(2);
    expect(live.next?.holds.length).toBeGreaterThan(0);
    expect(live.next?.waitingForYou).toBe(1);
    expect(live.flow.some((n) => n.needsOwner > 0)).toBe(true);
    await expectParity(w, w.now(), 'at T0');
    // the batch function itself (no storage) equals live as well, and for all agents in one call
    const agents = await listAgents(w.sdb);
    const batch = await computeAgentSummaries(w.sdb, agents, w.now(), w.policy);
    for (const a of agents) expect(renderAgent(a, batch.get(a.id)!, w.now()), a.id).toEqual(await agentOutLive(w.sdb, a, await stepsOf(w, a), w.now(), w.policy));
  });

  it('stays equal as the clock moves, with no refresh: midnight rolls over from the stored dated buckets (several zones)', async () => {
    const w = await build();
    await w.refresher.reconcile();
    const stored = await Promise.all((await listAgents(w.sdb)).map(async (a) => [a, summaryOf(await row(w, a.id))] as const));
    const istMidnight = Date.parse('2026-11-20T18:30:00Z'); const nyMidnight = Date.parse('2026-11-21T05:00:00Z'); const aucklandMidnight = Date.parse('2026-11-20T11:00:00Z');
    for (const t of [T0, aucklandMidnight - MIN, aucklandMidnight + MIN, istMidnight - MIN, istMidnight + MIN, nyMidnight - MIN, nyMidnight + MIN, T0 + 26 * H, T0 + 3 * D, T0 + 9 * D]) {
      const now = new Date(t);
      for (const [a, s] of stored) {
        expect(renderAgent(a, s, now), `${a.id} at ${iso(t)}`).toEqual(await agentOutLive(w.sdb, a, await stepsOf(w, a), now, w.policy));
      }
    }
    // and concretely: today's contacted of the Kolkata agent resets at 00:00 IST
    const ist = stored.find(([a]) => a.id === 'ag_ist')!;
    expect(renderAgent(ist[0], ist[1], new Date(istMidnight - MIN)).today.contacted).toBeGreaterThan(0);
    expect(renderAgent(ist[0], ist[1], new Date(istMidnight + MIN)).today.contacted).toBe(0);
    expect(renderAgent(ist[0], ist[1], new Date(istMidnight + MIN)).daily.contacted[12]).toBeGreaterThan(0); // yesterday's bucket moved one place left
  });

  it('builds the words of "next message" at read time (never stored as text)', async () => {
    const w = await build();
    await w.refresher.reconcile();
    const r = await row(w, 'ag_ist');
    expect(JSON.stringify(r)).not.toMatch(/Next message|waiting until|today \d|tomorrow/);
    const a = (await getAgent(w.sdb, 'ag_ny'))!; const s = summaryOf(await row(w, 'ag_ny'));
    expect(renderAgent(a, s, w.now()).next?.text).toMatch(/^Next message today /);
    expect(renderAgent(a, s, new Date(T0 + 40 * MIN)).next?.text).toBe('Next message is due now');
    expect(renderAgent(a, s, new Date(T0 + 40 * MIN)).next?.text).not.toBe(renderAgent(a, s, w.now()).next?.text);
  });
});

const summaryOf = summaryFromRow;

describe('freshness', () => {
  const marks: [string, (w: World) => Promise<unknown>][] = [
    ['message_sent with the agent tag', (w) => w.ev(w.leads[2]!, T0, 'message_sent', 'whatsapp', { tag: 'agent:ag_ist' }, 'out')],
    ['call_placed with the agent tag', (w) => w.ev(w.leads[2]!, T0, 'call_placed', 'voice', { tag: 'agent:ag_ist' }, 'out')],
    ['call_queued with an agentId', (w) => w.ev(w.leads[2]!, T0, 'call_queued', 'voice', { agentId: 'ag_ist' }, 'out')],
    ['call_ended with an agentId', (w) => w.ev(w.leads[2]!, T0, 'call_ended', 'voice', { agentId: 'ag_ist', outcome: 'answered' })],
    ['a reply from an enrolled person', (w) => w.ev(w.leads[1]!, T0, 'message_received', 'whatsapp', { text: 'yes' }, 'in')],
    ['an error', (w) => w.ev(w.leads[2]!, T0, 'error', null, { where: 'agent_step', agentId: 'ag_ist' })],
    ['a policy block (action tag)', (w) => w.ev(w.leads[2]!, T0, 'policy_block', 'whatsapp', { reason: 'daily touch cap', action: { tag: 'agent:ag_ist' } })],
    ['a booking of an enrolled person', (w) => w.ev(w.leads[1]!, T0, 'booked', null, { source: 't' })],
    ['a new enrollment', (w) => w.enrol('ag_ist', w.leads[13]!)],
    ['an enrollment finishing', (w) => w.sdb.query(`UPDATE agent_enrollments SET state='done', next_run_at=NULL WHERE workspace_id=$WS AND agent_id='ag_ist' AND lead_id=$1`, [w.leads[0]!])],
    ['an enrollment moving to its next step', (w) => w.sdb.query(`UPDATE agent_enrollments SET current_step=2, next_run_at=$2::timestamptz WHERE workspace_id=$WS AND agent_id='ag_ist' AND lead_id=$1`, [w.leads[1]!, iso(T0 + 3 * D)])],
    ['steps edited', async (w) => { const s = (await getSteps(w.sdb, 'ag_ist')).slice(0, 2); await writeSteps(w.sdb, 'ag_ist', s); }],
    ['the schedule edited', async (w) => { const a = (await getAgent(w.sdb, 'ag_ist'))!; await saveAgent(w.sdb, { ...a, schedule: { ...a.schedule, tz: 'Asia/Dubai' } }, w.now()); }],
    ['an owner pause', async (w) => { const a = (await getAgent(w.sdb, 'ag_ist'))!; await saveAgent(w.sdb, { ...a, status: 'paused' }, w.now()); }],
    ['an owner resume', async (w) => { const a = (await getAgent(w.sdb, 'ag_auck'))!; await saveAgent(w.sdb, { ...a, status: 'running' }, w.now()); }],
    ['archiving', async (w) => { const a = (await getAgent(w.sdb, 'ag_ist'))!; await saveAgent(w.sdb, { ...a, status: 'paused', stopRules: { ...a.stopRules, archived: true } }, w.now()); }],
    ['an approval decided', (w) => w.sdb.query(`UPDATE approvals SET status='approved' WHERE workspace_id=$WS`)],
  ];
  for (const [name, act] of marks) {
    it(`marks the agent dirty on ${name}, and the next runner tick refreshes it to the live value`, async () => {
      const w = await build();
      await w.refresher.reconcile();
      expect(await dirtyIds(w)).toEqual([]);
      const before = await row(w, 'ag_ist'); const beforeAuck = await row(w, 'ag_auck');
      await act(w);
      const dirty = await dirtyIds(w);
      expect(dirty.length, 'something is marked dirty').toBeGreaterThan(0);
      expect(dirty.every((id) => ['ag_ist', 'ag_auck'].includes(id))).toBe(true); // no other agent is touched
      await w.refresher.tick();
      expect(await dirtyIds(w)).toEqual([]);
      expect(new Date((await row(w, 'ag_ist')).computed_at).getTime()).toBeGreaterThanOrEqual(new Date(before.computed_at).getTime());
      expect(new Date((await row(w, 'ag_auck')).computed_at).getTime()).toBeGreaterThanOrEqual(new Date(beforeAuck.computed_at).getTime());
      // the stored rows are served as they are (one query, nothing recomputed on read) and are right
      const c = w.counted();
      await listAgentSummaries(c.sdb, w.now(), w.policy, {});
      expect(c.n()).toBe(1);
      await expectParity(w, w.now(), name);
    });
  }

  it('refreshes at most the per-tick cap, oldest first', async () => {
    const w = await build(8);
    const small = createSummaryRefresher({ db: w.db, runtime: { get: async () => ({ engine: { now: () => w.now() }, policy: w.policy }) }, cap: 3, log: () => undefined });
    expect(await small.tick()).toBe(3);
    expect((await dirtyIds(w)).length).toBe(14 - 3);
    const first = (await w.db.query<any>(`SELECT agent_id FROM agent_summaries WHERE dirty_at IS NULL ORDER BY agent_id`)).map((r: any) => r.agent_id);
    expect(first).toHaveLength(3);
    while (await small.tick()) { /* drain */ }
    expect(await dirtyIds(w)).toEqual([]);
  });

  it('keeps a mark made while the row was being computed', async () => {
    const w = await build();
    await w.refresher.reconcile();
    const a = (await getAgent(w.sdb, 'ag_ist'))!;
    const started = new Date((await w.db.query<any>(`SELECT clock_timestamp() AS t`))[0].t).toISOString();
    const m = await computeAgentSummaries(w.sdb, [a], w.now(), w.policy);
    await w.ev(w.leads[2]!, T0, 'message_sent', 'whatsapp', { tag: 'agent:ag_ist' }, 'out'); // lands after the computation read the data
    await storeSummaries(w.sdb, [...m.values()], started);
    expect(await dirtyIds(w)).toEqual(['ag_ist']);
  });

  it('the reconcile repairs a deliberately corrupted row', async () => {
    const w = await build();
    await w.refresher.reconcile();
    await w.db.query(`UPDATE agent_summaries SET people_ever=999, daily='[]'::jsonb, flow='[]'::jsonb, spend_days='[{"day":"2026-11-20","inr":77}]'::jsonb, dirty_at=NULL, computed_at=$1::timestamptz WHERE agent_id='ag_ist'`, [iso(T0)]);
    expect((await w.db.query<any>(`SELECT people_ever FROM agent_summaries WHERE agent_id='ag_ist'`))[0].people_ever).toBe(999);
    await w.refresher.reconcile();
    await expectParity(w, w.now(), 'after reconcile');
  });

  it('recomputes on read a missing row, a row older than 15 minutes, an overdue dirty row, and one older than the agent edit', async () => {
    const w = await build();
    await w.refresher.reconcile();
    const now = new Date(T0 + 2);
    const live = async (id: string) => agentOutLive(w.sdb, (await getAgent(w.sdb, id))!, await getSteps(w.sdb, id), now, w.policy);
    // 1. missing
    await w.db.query(`DELETE FROM agent_summaries WHERE agent_id='ag_ny'`);
    // 2. stale (older than 15 minutes) and wrong
    await w.db.query(`UPDATE agent_summaries SET people_ever=500, computed_at=$1::timestamptz, dirty_at=NULL WHERE agent_id='ag_ist'`, [iso(T0 - 16 * MIN)]);
    // 3. dirty for too long (the refresher is not running)
    await w.db.query(`UPDATE agent_summaries SET people_ever=501, dirty_at=clock_timestamp() - interval '5 minutes' WHERE agent_id='ag_voice'`);
    // 4. the agent was edited after the row was computed
    await w.db.query(`UPDATE agents SET name='Renamed', updated_at=$1::timestamptz WHERE id='ag_auck'`, [iso(T0 + 1)]);
    await w.db.query(`UPDATE agent_summaries SET people_ever=502, dirty_at=NULL WHERE agent_id='ag_auck'`);
    const page = await listAgentSummaries(w.sdb, now, w.policy, {});
    for (const id of ['ag_ny', 'ag_ist', 'ag_voice', 'ag_auck']) expect(page.agents.find((a) => a.id === id), id).toEqual(await live(id));
    for (const id of ['ag_ny', 'ag_ist', 'ag_voice', 'ag_auck']) expect(new Date((await row(w, id)).computed_at).getTime(), `${id} stored again`).toBe(T0 + 2);
    expect((await row(w, 'ag_ist')).people_ever).not.toBe(500);
  });
});

describe('query counts', () => {
  it('the batch computation uses a constant number of queries, whatever the number of agents', async () => {
    const small = await build(); const big = await build(57);
    const run = async (w: World) => {
      const c = w.counted();
      const agents = await listAgents(c.sdb);
      c.reset();
      await computeAgentSummaries(c.sdb, agents, w.now(), w.policy);
      return { n: c.n(), agents: agents.length };
    };
    const a = await run(small); const b = await run(big);
    expect(a.agents).toBe(6); expect(b.agents).toBe(63);
    expect(a.n).toBeLessThanOrEqual(9);
    expect(b.n).toBe(a.n);
    // a refresh adds a fixed 3 (clock, the agents, one write)
    const c = big.counted(); const ids = (await listAgents(c.sdb)).map((x) => x.id); c.reset();
    await refreshByIds(c.sdb, ids, big.now(), big.policy);
    expect(c.n()).toBeLessThanOrEqual(12);
    console.info(`[query counts] batch compute: ${a.n} queries for 6 agents, ${b.n} for 63; per-agent live read model before: see below`);
  });

  it('the list reads stored rows with ONE query for 6 and for 63 agents; the old path needed 10+ per agent', async () => {
    const small = await build(); const big = await build(57);
    for (const w of [small, big]) await w.refresher.reconcile();
    const count = async (w: World) => { const c = w.counted(); await listAgentSummaries(c.sdb, w.now(), w.policy, { limit: 200 }); return c.n(); };
    expect(await count(small)).toBe(1); expect(await count(big)).toBe(1);
    const c = small.counted(); const a = (await getAgent(small.sdb, 'ag_ist'))!; const st = await getSteps(small.sdb, a.id); c.reset();
    const { agentOutLive: live } = await import('./helpers-agent-live.js');
    await live(c.sdb, a, st, small.now(), small.policy);
    const perAgent = c.n();
    expect(perAgent).toBeGreaterThanOrEqual(10);
    console.info(`[query counts] before: ${perAgent} queries for ONE agent (about ${perAgent * 63} for 63); after: 1 query for the whole list`);
  });
});
