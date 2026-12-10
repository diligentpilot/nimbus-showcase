/**
 * Unit 7.1: voice steps through Sarvam CAMPAIGNS. Everything runs against the LOCAL mock Sarvam server (test/helpers-sarvam-mock.ts), a real engine on PGlite,
 * a fake clock and fake WhatsApp/email adapters. Sarvam's real behaviour is NOT verified by any of this (docs/team/VOICE.md).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { createChannelRegistry } from '../src/channels/registry.js';
import { enrollLeads, runAgents } from '../src/agents/runner.js';
import { DEFAULT_SCHEDULE, normalizeSteps, type StepInput, type StopRules } from '../src/agents/model.js';
import { deleteAgent, getAgent, getSteps, insertAgent, saveAgent } from '../src/agents/store.js';
import { createVoiceDelivery, type VoiceDelivery } from '../src/voice/delivery.js';
import { VoiceProfiles } from '../src/voice/profiles.js';
import { callWebhook, startMockSarvam, type MockSarvam } from './helpers-sarvam-mock.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const KEY = 'ab'.repeat(32);
const T0 = new Date('2026-11-02T05:00:00Z').getTime(); // Mon 10:30 IST: inside the agent window (10:00-18:00)
const H = 3_600_000, D = 24 * H;
const WH_KEY_A = 'keyA_aaaaaaaaaaaaaaaaaaaaaa', WH_KEY_B = 'keyB_bbbbbbbbbbbbbbbbbbbbbb';

let mock: MockSarvam;
let db: Db;
let clock = T0;
let env: Record<string, string | undefined>;
let delivery: VoiceDelivery;
const profiles = () => new VoiceProfiles(db, KEY);

async function workspace(id: string, key: string) { await db.query(`INSERT INTO workspaces (id, name, slug, webhook_key) VALUES ($1,$1,$1,$2)`, [id, key]); }
const engineFor = (ws: string) => new Engine({ db, workspaceId: ws, adapters: { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') }, now: () => new Date(clock), approval: 'off' });
async function profile(ws: string, name: string, o: Record<string, unknown> = {}) {
  const r = await profiles().upsert(ws, { name, appId: `app_${name.replace(/\W/g, '').toLowerCase()}`, appVersion: 3, connectionId: 'conn_1', agentPhoneNumber: '+918012345678', ...o } as any);
  if (!r.ok) throw new Error(r.errors.join(', '));
  return r.profile;
}

const PLAN: StepInput[] = [
  { text: 'Call {{first_name}} to remind about tomorrow appointment', kind: 'voice' },
  { text: 'Send a WhatsApp reminder to {{first_name}}', kind: 'whatsapp', delayMinutes: 1440 },
];

async function agentIn(engine: Engine, o: { id?: string; steps?: StepInput[]; stop?: Partial<StopRules>; schedule?: any; status?: 'running' | 'paused' } = {}) {
  const st = normalizeSteps(o.steps ?? PLAN);
  if (!st.ok) throw new Error(st.error);
  const id = o.id ?? 'ag1';
  await insertAgent(engine.sdb, { id, name: 'Reminders', template: 'custom', status: o.status ?? 'running', autonomy: 'acts_alone', goal: 'Remind', schedule: o.schedule ?? DEFAULT_SCHEDULE, channels: ['call', 'whatsapp'], allowedTools: [], stopRules: { booked: true, optedOut: true, replied: false, onlyLeads: [], ...o.stop }, budgetInr: 500 }, st.steps, new Date(clock));
  return (await getAgent(engine.sdb, id))!;
}
let phoneN = 0;
async function people(engine: Engine, n: number, o: { consent?: 'existing_contact' | 'cold'; prefix?: string } = {}) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(await engine.createLead({ name: `${o.prefix ?? 'Person'} ${++phoneN}`, company: 'Acme', phone: `+9198000${String(10000 + phoneN)}`, consent: o.consent ?? 'existing_contact', wakeAt: null }));
  return out;
}
async function enroll(engine: Engine, agentId: string, leadIds: string[]) {
  const a = (await getAgent(engine.sdb, agentId))!;
  return enrollLeads(engine, a, await getSteps(engine.sdb, agentId), leadIds);
}
const run = (engine: Engine, d: VoiceDelivery = delivery) => runAgents(engine, { voice: { delivery: d, wsEnv: {} } });
const enr = async (engine: Engine, leadId: string, agentId = 'ag1') => (await engine.sdb.query<any>(`SELECT * FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2`, [agentId, leadId]))[0];
const attempts = (engine: Engine) => engine.sdb.query<any>(`SELECT * FROM voice_attempts WHERE workspace_id=$WS ORDER BY created_at, attempt_ref`);
const events = (engine: Engine, leadId: string, kind: string) => engine.sdb.query<any>(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind=$2 ORDER BY id`, [leadId, kind]);
const refOf = async (engine: Engine, leadId: string) => (await engine.sdb.query<any>(`SELECT attempt_ref FROM voice_attempts WHERE workspace_id=$WS AND lead_id=$1`, [leadId]))[0]?.attempt_ref as string;
const hook = (engine: Engine, payload: unknown, d: VoiceDelivery = delivery) => d.handleWebhook(engine, JSON.stringify(payload));

beforeEach(async () => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
  mock = await startMockSarvam({ apiKeys: ['sk-platform-test', 'sk-own-sales'] });
  db = await openDb();
  clock = T0;
  env = { SETTINGS_ENCRYPTION_KEY: KEY, SARVAM_API_KEY: 'sk-platform-test', SARVAM_ORG_ID: 'org1', SARVAM_WORKSPACE_ID: 'sw1', SARVAM_WEBHOOK_SECRET: 'whsec-test', PUBLIC_URL: 'https://app.example.com', SARVAM_API_BASE: mock.url, CONTACT_WINDOW_START: '9', CONTACT_WINDOW_END: '21' };
  delivery = createVoiceDelivery({ db, env: () => env, dryRun: false });
  await workspace('ws_a', WH_KEY_A);
  await workspace('ws_b', WH_KEY_B);
});
afterEach(async () => { await mock.close(); await db.close(); vi.restoreAllMocks(); });

describe('campaign grouping', () => {
  it('creates ONE campaign for the agent and day, streams the due people as one cohort, and queues each step', async () => {
    const a = engineFor('ws_a');
    await profile('ws_a', 'Hindi reminder', { purpose: ['reminders'] });
    await agentIn(a);
    const ps = await people(a, 3);
    await enroll(a, 'ag1', ps.map((p) => p.id));
    await run(a);

    expect(mock.of('campaigns')).toHaveLength(1);
    const streams = mock.of('cohorts/stream');
    expect(streams).toHaveLength(1);
    expect(streams[0]!.body.users).toHaveLength(3);
    expect(streams[0]!.key).toBe('sk-platform-test');
    expect(mock.requests[0]!.path).toBe('/api/scheduling/v1/orgs/org1/workspaces/sw1/campaigns');

    // the campaign payload: this profile's app, the agent's own window, no vendor retries, our webhook with the workspace key
    const c = mock.of('campaigns')[0]!.body;
    expect(c.app_config).toMatchObject({ app_id: 'app_hindireminder', app_version: 3, app_type: 'agent', attempts_per_second: 0.1 });
    expect(c.app_config.connection_configs[0]).toMatchObject({ connection_id: 'conn_1', agent_phone_number: '+918012345678' });
    expect(c.app_config.retry_config.max_retries).toBe(0);
    expect(c.app_config.webhook_config.url).toBe(`https://app.example.com/webhooks/w/${WH_KEY_A}/sarvam?secret=whsec-test`);
    expect(c.app_config.webhook_config.metadata).toMatchObject({ workspace_id: 'ws_a', agent_id: 'ag1' });
    expect(c.allowed_schedule).toEqual({ allowed_start_time: '10:00', allowed_end_time: '18:00', allowed_days: expect.arrayContaining(['Monday', 'Sunday']), timezone: 'Asia/Kolkata' });

    // the rows carry the per-person variables and our attempt reference
    const row = streams[0]!.body.users[0];
    expect(row.user_phone_number).toMatch(/^\+91/);
    expect(row.user_identifier).toMatch(/^va_[0-9a-f]{16}$/);
    for (const k of ['name', 'first_name', 'step_text', 'agent_name', 'attempt_ref']) expect(row.app_variables).not.toHaveProperty(k); // only variables the Sarvam app defines
    expect(row.app_variables).toMatchObject({ user_name: expect.stringMatching(/^Person \d+/), lead_name: expect.stringMatching(/^Person \d+/), objective: 'Call Person to remind about tomorrow appointment', call_mode: 'outbound' });

    // queued, not done: attempt rows, call_queued events (not call_placed), the enrollment waits for the outcome
    const rows = await attempts(a);
    expect(rows).toHaveLength(3);
    expect(rows.every((r: any) => r.status === 'queued' && r.agent_id === 'ag1' && r.step_position === 0 && r.profile_name === 'Hindi reminder')).toBe(true);
    for (const p of ps) {
      const q = await events(a, p.id, 'call_queued');
      expect(q).toHaveLength(1);
      expect(q[0].payload).toMatchObject({ agentId: 'ag1', step: 0, profile: 'Hindi reminder', attemptRef: expect.stringMatching(/^va_/), sarvamCampaignId: expect.stringMatching(/^cmp_/), cohortId: expect.stringMatching(/^coh_/) });
      expect(await events(a, p.id, 'call_placed')).toHaveLength(0);
      const e = await enr(a, p.id);
      expect(e).toMatchObject({ state: 'active', current_step: 0, next_run_at: null, awaiting_attempt: expect.stringMatching(/^va_/) });
      expect(new Date(e.awaiting_until).getTime()).toBe(T0 + 24 * H); // queue time + the default max wait
    }
    expect((await a.sdb.query<any>(`SELECT people FROM voice_campaigns WHERE workspace_id=$WS`))[0].people).toBe(3);

    // a second pass in the same minute does nothing: the people are waiting for their outcome
    await run(a);
    expect(mock.of('cohorts/stream')).toHaveLength(1);
  });

  it('a person who becomes due later the same day joins the SAME campaign as a new cohort; the next day gets a new campaign', async () => {
    const a = engineFor('ws_a');
    await profile('ws_a', 'Hindi reminder');
    await agentIn(a);
    const [p1] = await people(a, 1);
    await enroll(a, 'ag1', [p1!.id]);
    await run(a);
    clock += 2 * H;
    const [p2] = await people(a, 1);
    await enroll(a, 'ag1', [p2!.id]);
    await run(a);
    expect(mock.of('campaigns')).toHaveLength(1);
    expect(mock.of('cohorts/stream').map((r) => r.body.users.length)).toEqual([1, 1]);
    expect(new Set(mock.of('cohorts/stream').map((r) => r.path)).size).toBe(1); // the same campaign id
    clock = T0 + D + H; // next day, inside the window
    const [p3] = await people(a, 1);
    await enroll(a, 'ag1', [p3!.id]);
    await run(a);
    expect(mock.of('campaigns')).toHaveLength(2);
    const days = (await a.sdb.query<any>(`SELECT day_key FROM voice_campaigns WHERE workspace_id=$WS ORDER BY created_at, day_key`)).map((r: any) => r.day_key);
    expect(days).toEqual(['2026-11-02', '2026-11-03']);
  });

  it('pace and window come from the agent, not from the global contact hours', async () => {
    const a = engineFor('ws_a');
    await profile('ws_a', 'Hindi reminder');
    await agentIn(a, { schedule: { days: 'weekdays', from: '11:00', to: '15:30', tz: 'Asia/Kolkata' }, stop: { voice: { callsPerMinute: 12 } } });
    const [p] = await people(a, 1);
    clock = T0 + 45 * 60_000; // 11:15 IST, inside the window
    await enroll(a, 'ag1', [p!.id]);
    await run(a);
    const c = mock.of('campaigns')[0]!.body;
    expect(c.allowed_schedule).toMatchObject({ allowed_start_time: '11:00', allowed_end_time: '15:30', allowed_days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'] });
    expect(c.app_config.attempts_per_second).toBe(0.2); // 12 a minute
    expect(new Date(c.end_timestamp).toISOString()).toBe('2026-11-03T10:00:00.000Z'); // 15:30 IST + 24h outcome wait
    // the server's CONTACT_WINDOW_START/END (9 and 21) are not what the campaign uses
    expect(c.allowed_schedule.allowed_start_time).not.toBe('09:00');
  });
});

describe('free mode: warnings, never blocks', () => {
  it('uploads a cold contact and a number on the DND list with warnings recorded and counted; opt-outs and missing numbers are still honoured', async () => {
    const a = engineFor('ws_a');
    await profile('ws_a', 'Hindi reminder');
    await agentIn(a);
    const [cold] = await people(a, 1, { consent: 'cold' });
    const [dnd] = await people(a, 1);
    const [gone] = await people(a, 1);
    const nophone = await a.createLead({ name: 'No Phone', email: 'np@acme.in', consent: 'existing_contact', wakeAt: null });
    await a.sdb.query(`INSERT INTO dnd_numbers (workspace_id, phone) VALUES ($WS,$1)`, [dnd!.phone]);
    await enroll(a, 'ag1', [cold!.id, dnd!.id, gone!.id, nophone.id]);
    await a.markDnc(gone!.id, 'asked to stop'); // the person's own opt-out
    await run(a);

    const users = mock.of('cohorts/stream')[0]!.body.users as any[];
    expect(users.map((u) => u.user_phone_number).sort()).toEqual([cold!.phone, dnd!.phone].sort());
    const qc = (await events(a, cold!.id, 'call_queued'))[0].payload;
    expect(qc.warnings).toEqual([expect.stringMatching(/cold contact/)]);
    expect((await events(a, dnd!.id, 'call_queued'))[0].payload.warnings).toEqual([expect.stringMatching(/do-not-disturb/)]);
    expect((await a.sdb.query<any>(`SELECT warnings FROM voice_campaigns WHERE workspace_id=$WS`))[0].warnings).toBe(2);
    expect((await attempts(a)).find((r: any) => r.lead_id === cold!.id).warnings).toHaveLength(1);
    expect((await events(a, cold!.id, 'note')).some((n: any) => n.payload.warning === true)).toBe(true);
    // hard lines
    expect(await enr(a, gone!.id)).toMatchObject({ state: 'stopped', stop_reason: 'opted_out' });
    expect(await events(a, gone!.id, 'call_queued')).toHaveLength(0);
    const np = await enr(a, nophone.id);
    expect(np).toMatchObject({ state: 'active', current_step: 1 }); // skipped with a note, the plan went on
    expect((await events(a, nophone.id, 'note')).some((n: any) => /skipped a call: no phone/.test(n.payload.text))).toBe(true);
  });
});

describe('outcomes by webhook', () => {
  async function queued(n = 1, o: { stop?: Partial<StopRules> } = {}) {
    const a = engineFor('ws_a');
    await profile('ws_a', 'Hindi reminder');
    await agentIn(a, o);
    const ps = await people(a, n);
    await enroll(a, 'ag1', ps.map((p) => p.id));
    await run(a);
    return { a, ps };
  }

  it('a call length with decimals (what Sarvam really sends) is saved, rounded to whole seconds', async () => {
    const { a, ps } = await queued();
    const ref = await refOf(a, ps[0]!.id);
    clock = T0 + 3 * H;
    const r = await hook(a, { ...(callWebhook({ ref, attemptId: 'att_dec' }) as Record<string, unknown>), duration: 40.5678 });
    expect(r).toMatchObject({ status: 'processed' });
    expect((await attempts(a))[0]).toMatchObject({ status: 'done', duration_sec: 41 });
  });

  it('answered: writes call_ended with the outcome and extracted variables, and the next step counts from the OUTCOME', async () => {
    const { a, ps } = await queued();
    const ref = await refOf(a, ps[0]!.id);
    clock = T0 + 3 * H;
    const r = await hook(a, callWebhook({ ref, attemptId: 'att_777', vars: { interest: 'high', notes: 'wants Friday' } }));
    expect(r).toMatchObject({ status: 'processed', outcome: 'answered' });
    const ended = (await events(a, ps[0]!.id, 'call_ended'))[0].payload;
    expect(ended).toMatchObject({ answered: true, outcome: 'answered', attemptRef: ref, agentId: 'ag1', step: 0, profile: 'Hindi reminder', sarvamAttemptId: 'att_777', variables: { interest: 'high', notes: 'wants Friday' } });
    expect(ended.transcript).toMatch(/user: Yes, tomorrow works/);
    const e = await enr(a, ps[0]!.id);
    expect(e).toMatchObject({ state: 'active', current_step: 1, awaiting_attempt: null, awaiting_until: null });
    expect(new Date(e.next_run_at).getTime()).toBe(T0 + 3 * H + D); // webhook time + the next step's 1 day, not queue time + 1 day
    expect((await attempts(a))[0]).toMatchObject({ status: 'done', outcome: 'answered', sarvam_attempt_id: 'att_777' });
  });

  it('a profile that lists its app variables sends ONLY those (Sarvam rejects a variable the app does not define)', async () => {
    const a = engineFor('ws_a');
    await profile('ws_a', 'Laxmi', { inputVariables: ['user_name'] });
    await agentIn(a);
    const ps = await people(a, 2);
    await enroll(a, 'ag1', ps.map((p) => p.id));
    await run(a);
    const users = mock.of('cohorts/stream')[0]!.body.users;
    expect(users).toHaveLength(2);
    for (const u of users) expect(Object.keys(u.app_variables)).toEqual(['user_name']);
    expect(users[0]!.app_variables.user_name).toMatch(/^Person \d+/);
  });

  it('matches by Sarvam campaign id and the dialled number when Sarvam does not echo our reference (it hashes user_identifier)', async () => {
    const { a, ps } = await queued();
    clock = T0 + 3 * H;
    const camp = (await a.sdb.query<any>(`SELECT sarvam_campaign_id FROM voice_campaigns WHERE workspace_id=$WS`))[0].sarvam_campaign_id;
    const lead = (await a.sdb.query<any>(`SELECT phone FROM leads WHERE workspace_id=$WS AND id=$1`, [ps[0]!.id]))[0];
    const raw = callWebhook({ ref: 'unused', attemptId: 'att_888' }) as any;
    raw.user_identifier = 'a009f9a491e5d7e5b35f50380bbf16f4f968fe472b9f1d9a3056ffbd2739444a'; // hashed, as Sarvam really sends it
    delete raw.final_agent_variables; delete raw.output_agent_variables; delete raw.initial_agent_variables;
    raw.campaign_id = camp; raw.user_phone_number = lead.phone;
    expect(await hook(a, raw)).toMatchObject({ status: 'processed', leadId: ps[0]!.id });
    expect((await events(a, ps[0]!.id, 'call_ended')).length).toBe(1);
    // a different campaign id does not match anyone
    expect(await hook(a, { ...raw, attempt_id: 'att_889', campaign_id: 'cmp_other' })).toMatchObject({ status: 'ignored' });
  });

  it.each([
    ['no answer', { status: 'no_answer', completion: 'incomplete', lines: [] as [any, string][] }, 'no_answer'],
    ['busy', { status: 'busy', completion: 'incomplete', lines: [] as [any, string][] }, 'busy'],
    ['failed', { status: 'failed', completion: 'failed', lines: [] as [any, string][] }, 'failed'],
  ])('%s is a final outcome: the step is done and the plan moves on', async (_n, payload, outcome) => {
    const { a, ps } = await queued();
    const ref = await refOf(a, ps[0]!.id);
    clock = T0 + H;
    expect(await hook(a, callWebhook({ ref, ...payload }))).toMatchObject({ status: 'processed', outcome });
    expect((await events(a, ps[0]!.id, 'call_ended'))[0].payload).toMatchObject({ outcome, answered: false });
    expect(await enr(a, ps[0]!.id)).toMatchObject({ current_step: 1, awaiting_attempt: null });
  });

  it('a call that is still ringing is not final: nothing changes', async () => {
    const { a, ps } = await queued();
    const ref = await refOf(a, ps[0]!.id);
    expect(await hook(a, callWebhook({ ref, status: 'ringing', completion: '' }))).toMatchObject({ status: 'ignored' });
    expect((await attempts(a))[0].status).toBe('queued');
    expect(await events(a, ps[0]!.id, 'call_ended')).toHaveLength(0);
  });

  it('is idempotent across redelivery and restarts (attempts live in the database, not in memory)', async () => {
    const { a, ps } = await queued();
    const ref = await refOf(a, ps[0]!.id);
    const payload = callWebhook({ ref, attemptId: 'att_1' });
    expect((await hook(a, payload)).status).toBe('processed');
    expect((await hook(a, payload)).status).toBe('duplicate');
    // a brand-new delivery service on a brand-new engine (a restart) sees the same database
    const restarted = createVoiceDelivery({ db, env: () => env, dryRun: false });
    expect((await hook(engineFor('ws_a'), payload, restarted)).status).toBe('duplicate');
    expect(await events(a, ps[0]!.id, 'call_ended')).toHaveLength(1);
    expect((await enr(a, ps[0]!.id)).current_step).toBe(1);
  });

  it('a webhook that carries only Sarvam\'s attempt id maps through the stored id; a concurrent double delivery processes once', async () => {
    const { a, ps } = await queued();
    const ref = await refOf(a, ps[0]!.id);
    await hook(a, callWebhook({ ref, attemptId: 'att_9', status: 'ringing', completion: '' })); // not final: the id is not learned yet
    await a.sdb.query(`UPDATE voice_attempts SET sarvam_attempt_id='att_9' WHERE workspace_id=$WS AND attempt_ref=$1`, [ref]);
    const p = callWebhook({ attemptId: 'att_9' }); // no user_identifier
    const [x, y] = await Promise.all([hook(a, p), hook(a, p)]);
    expect([x.status, y.status].sort()).toEqual(['duplicate', 'processed']);
    expect(await events(a, ps[0]!.id, 'call_ended')).toHaveLength(1);
  });

  it('an unknown reference, or one that belongs to ANOTHER workspace, touches nothing', async () => {
    const { a, ps } = await queued();
    const b = engineFor('ws_b');
    await profile('ws_b', 'Sales');
    const ref = await refOf(a, ps[0]!.id);
    expect(await hook(b, callWebhook({ ref }))).toMatchObject({ status: 'ignored', reason: 'unknown attempt' });
    expect(await hook(a, callWebhook({ ref: 'va_00000000deadbeef' }))).toMatchObject({ status: 'ignored' });
    expect((await attempts(a))[0].status).toBe('queued');
    expect(await b.sdb.query(`SELECT 1 FROM events WHERE workspace_id=$WS`)).toHaveLength(0);
    expect(await events(a, ps[0]!.id, 'call_ended')).toHaveLength(0);
    expect(await hook(a, 'not json' as any)).toMatchObject({ status: 'ignored', reason: 'unparseable' });
  });

  describe('stop rules', () => {
    it('booked: the person is booked, the enrollment stops, no later step runs', async () => {
      const { a, ps } = await queued();
      const ref = await refOf(a, ps[0]!.id);
      await hook(a, callWebhook({ ref, vars: { booked_at: '2026-11-04T15:00:00+05:30' } }));
      expect((await a.getLead(ps[0]!.id))!.status).toBe('BOOKED');
      expect(await enr(a, ps[0]!.id)).toMatchObject({ state: 'stopped', stop_reason: 'booked', awaiting_attempt: null });
      clock += 2 * D; await run(a);
      expect((a as any).d.adapters.whatsapp.sent).toHaveLength(0);
    });
    it('do not contact: the person is marked DNC, the enrollment stops as opted out', async () => {
      const { a, ps } = await queued();
      const ref = await refOf(a, ps[0]!.id);
      await hook(a, callWebhook({ ref, vars: { do_not_contact: 'true' } }));
      expect((await a.getLead(ps[0]!.id))!.status).toBe('DNC');
      expect(await enr(a, ps[0]!.id)).toMatchObject({ state: 'stopped', stop_reason: 'opted_out' });
    });
    it('a user who says stop calling on the call is an opt-out even without the extracted variable', async () => {
      const { a, ps } = await queued();
      await hook(a, callWebhook({ ref: await refOf(a, ps[0]!.id), lines: [['agent', 'Hello'], ['user', 'Please stop calling me, I am not interested']] }));
      expect((await a.getLead(ps[0]!.id))!.status).toBe('DNC');
      expect(await enr(a, ps[0]!.id)).toMatchObject({ state: 'stopped', stop_reason: 'opted_out' });
    });
    it('replied: an agent that stops on replies stops when a person actually spoke; a call nobody answered does not', async () => {
      const { a, ps } = await queued(2, { stop: { replied: true } });
      await hook(a, callWebhook({ ref: await refOf(a, ps[0]!.id) }));
      expect(await enr(a, ps[0]!.id)).toMatchObject({ state: 'stopped', stop_reason: 'replied' });
      await hook(a, callWebhook({ ref: await refOf(a, ps[1]!.id), status: 'no_answer', completion: 'incomplete', lines: [] }));
      expect(await enr(a, ps[1]!.id)).toMatchObject({ state: 'active', current_step: 1 });
    });
  });

  it('no outcome in time: the step moves on after the max wait, counted from queue time + max wait; a late webhook is still recorded', async () => {
    const { a, ps } = await queued();
    clock = T0 + 25 * H; // Tue 11:30 IST, window open, max wait (24h) passed
    await run(a);
    const e = await enr(a, ps[0]!.id);
    expect(e).toMatchObject({ current_step: 1, awaiting_attempt: null });
    expect(new Date(e.next_run_at).getTime()).toBe(T0 + 24 * H + D);
    expect((await events(a, ps[0]!.id, 'note')).some((n: any) => n.payload.agentEvent === 'call_timeout')).toBe(true);
    expect((await attempts(a))[0].status).toBe('queued');
    clock += H;
    expect((await hook(a, callWebhook({ ref: await refOf(a, ps[0]!.id) }))).status).toBe('processed');
    expect(await events(a, ps[0]!.id, 'call_ended')).toHaveLength(1);
    expect((await enr(a, ps[0]!.id)).current_step).toBe(1); // not advanced twice
  });

  it('the agent can set its own max wait', async () => {
    const a = engineFor('ws_a');
    await profile('ws_a', 'Hindi reminder');
    await agentIn(a, { stop: { voice: { maxWaitHours: 2 } } });
    const [p] = await people(a, 1);
    await enroll(a, 'ag1', [p!.id]);
    await run(a);
    expect(new Date((await enr(a, p!.id)).awaiting_until).getTime()).toBe(T0 + 2 * H);
  });
});

describe('pause and cancel', () => {
  async function live() {
    const a = engineFor('ws_a');
    await profile('ws_a', 'Hindi reminder');
    await agentIn(a);
    const [p] = await people(a, 1);
    await enroll(a, 'ag1', [p!.id]);
    await run(a);
    return { a, p: p! };
  }
  const camp = async (a: Engine) => (await a.sdb.query<any>(`SELECT * FROM voice_campaigns WHERE workspace_id=$WS`))[0];

  it('pauses the campaign when the agent is paused, resumes it when the agent runs again', async () => {
    const { a } = await live();
    const id = (await camp(a)).sarvam_campaign_id;
    await saveAgent(a.sdb, { ...(await getAgent(a.sdb, 'ag1'))!, status: 'paused' }, new Date(clock));
    await run(a);
    expect(mock.of('status')).toHaveLength(1);
    expect(mock.of('status')[0]!).toMatchObject({ method: 'PUT', body: { action: 'pause' }, path: expect.stringContaining(`/campaigns/${id}/status`) });
    expect((await camp(a)).status).toBe('paused');
    await run(a); // nothing more to do
    expect(mock.of('status')).toHaveLength(1);
    await saveAgent(a.sdb, { ...(await getAgent(a.sdb, 'ag1'))!, status: 'running' }, new Date(clock));
    await run(a);
    expect(mock.of('status')[1]!.body).toEqual({ action: 'resume' });
    expect((await camp(a)).status).toBe('active');
  });

  it('cancels the campaign when the agent is deleted; a Sarvam failure keeps the status so the next pass retries', async () => {
    const { a } = await live();
    await deleteAgent(a.sdb, 'ag1');
    mock.failNext('status', 500);
    await delivery.reconcile(a);
    expect((await camp(a)).status).toBe('active'); // Sarvam did not confirm
    await delivery.reconcile(a);
    expect(mock.of('status').map((r) => r.body.action)).toEqual(['cancel', 'cancel']);
    expect((await camp(a)).status).toBe('cancelled');
  });

  it('a paused workspace pauses its live campaigns', async () => {
    const { a } = await live();
    const r = await delivery.reconcile(a, { workspacePaused: true });
    expect(r.paused).toBe(1);
    expect((await camp(a)).status).toBe('paused');
  });

  it('once the agent is paused again a new cohort goes into a NEW campaign only if the old one was cancelled', async () => {
    const { a } = await live();
    await delivery.cancelAgent(a, 'ag1');
    expect((await camp(a)).status).toBe('cancelled');
    const [p2] = await people(a, 1);
    await enroll(a, 'ag1', [p2!.id]);
    await run(a);
    expect(mock.of('campaigns')).toHaveLength(2);
    expect((await a.sdb.query<any>(`SELECT day_key FROM voice_campaigns WHERE workspace_id=$WS ORDER BY created_at, day_key`)).map((r: any) => r.day_key)).toEqual(['2026-11-02', '2026-11-02#2']);
  });
});

describe('failures are plain and retried', () => {
  it('a campaign that cannot be created leaves the people due and retries in 30 minutes, three times, then moves on', async () => {
    const a = engineFor('ws_a');
    await profile('ws_a', 'Hindi reminder');
    await agentIn(a);
    const [p] = await people(a, 1);
    await enroll(a, 'ag1', [p!.id]);
    mock.failNext('campaigns', 500);
    await run(a);
    expect(await attempts(a)).toHaveLength(0);
    let e = await enr(a, p!.id);
    expect(e).toMatchObject({ attempts: 1, awaiting_attempt: null });
    expect(new Date(e.next_run_at).getTime()).toBe(T0 + 30 * 60_000);
    expect((await events(a, p!.id, 'error'))[0].payload).toMatchObject({ where: 'voice_campaign' });
    clock += 31 * 60_000;
    await run(a); // mock recovered
    expect(await attempts(a)).toHaveLength(1);
    expect((await enr(a, p!.id)).awaiting_attempt).toMatch(/^va_/);
  });

  it('a rejected cohort deletes the staged rows; a number Sarvam rejects is skipped while the others are queued', async () => {
    const a = engineFor('ws_a');
    await profile('ws_a', 'Hindi reminder');
    await agentIn(a);
    const ps = await people(a, 2);
    await enroll(a, 'ag1', ps.map((p) => p.id));
    mock.failNext('cohorts/stream', 422);
    await run(a);
    expect(await attempts(a)).toHaveLength(0); // nothing staged is left behind
    expect((await enr(a, ps[0]!.id)).attempts).toBe(1);
    clock += 31 * 60_000;
    await run(a); // Sarvam recovered: the same campaign, both people
    expect(mock.of('campaigns')).toHaveLength(1);
    const sent = mock.of('cohorts/stream');
    expect(sent).toHaveLength(2); // the failed attempt and the good one
    expect(sent[1]!.body.users).toHaveLength(2);
    expect(await attempts(a)).toHaveLength(2);
  });

  it('Sarvam rejecting one row skips that person with a note and queues the rest', async () => {
    const a = engineFor('ws_a');
    await profile('ws_a', 'Hindi reminder');
    await agentIn(a);
    const ps = await people(a, 2);
    await enroll(a, 'ag1', ps.map((p) => p.id));
    // the refs are not known in advance: a fetch wrapper makes the mock answer as if it rejected the first row of the cohort
    const live = createVoiceDelivery({ db, env: () => env, dryRun: false, fetch: (async (url: any, init: any) => {
      const r = await fetch(url, init);
      if (String(url).endsWith('cohorts/stream')) {
        const users = JSON.parse(init.body).users as any[];
        const body = (await r.json()) as any;
        return new Response(JSON.stringify({ ...body, rejected_users: [{ user_identifier: users[0].user_identifier }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return r;
    }) as any });
    await run(a, live);
    const rows = await attempts(a);
    expect(rows.filter((r: any) => r.status === 'queued')).toHaveLength(1);
    expect(rows.filter((r: any) => r.outcome === 'rejected')).toHaveLength(1);
    const skipped = (await Promise.all(ps.map(async (p) => ({ p, e: await enr(a, p.id) })))).filter((x) => x.e.current_step === 1);
    expect(skipped).toHaveLength(1);
    expect((await events(a, skipped[0]!.p.id, 'note')).some((n: any) => /did not accept this number/.test(n.payload.text))).toBe(true);
  });

  it('when voice setup is unfinished (no platform key) calls are held, not dialled, and nothing reaches Sarvam', async () => {
    const a = engineFor('ws_a');
    await profile('ws_a', 'Hindi reminder');
    await agentIn(a);
    const [p] = await people(a, 1);
    await enroll(a, 'ag1', [p!.id]);
    delete env.SARVAM_API_KEY;
    await run(a);
    expect(mock.requests).toHaveLength(0);
    const e = await enr(a, p!.id);
    expect(e).toMatchObject({ current_step: 0, awaiting_attempt: null });
    expect(new Date(e.next_run_at).getTime()).toBe(T0 + H);
    expect((await events(a, p!.id, 'note')).some((n: any) => /voice setup is not finished/.test(n.payload.text))).toBe(true);
    env.SARVAM_API_KEY = 'sk-platform-test';
    clock += 61 * 60_000;
    await run(a);
    expect(mock.of('campaigns')).toHaveLength(1);
  });
});

describe('profiles per agent', () => {
  it('an agent that names a profile uses ITS app, number and own key; another agent uses the default', async () => {
    const a = engineFor('ws_a');
    await profile('ws_a', 'Hindi reminder');
    await profile('ws_a', 'Sales', { appId: 'app_sales', agentPhoneNumber: '+918099999999', apiKeyRef: 'own', apiKey: 'sk-own-sales' });
    await agentIn(a, { id: 'ag_sales', stop: { voice: { profile: 'sales' } } });
    await agentIn(a, { id: 'ag_def' });
    const [p1] = await people(a, 1);
    const [p2] = await people(a, 1);
    await enroll(a, 'ag_sales', [p1!.id]);
    await enroll(a, 'ag_def', [p2!.id]);
    await run(a);
    const creates = mock.of('campaigns');
    expect(creates).toHaveLength(2);
    const byApp = Object.fromEntries(creates.map((r) => [r.body.app_config.app_id, r]));
    expect(byApp.app_sales!.key).toBe('sk-own-sales');
    expect(byApp.app_sales!.body.app_config.connection_configs[0].agent_phone_number).toBe('+918099999999');
    expect(byApp.app_hindireminder!.key).toBe('sk-platform-test');
    expect((await a.sdb.query<any>(`SELECT agent_id, profile_name FROM voice_campaigns WHERE workspace_id=$WS ORDER BY agent_id`)).map((r: any) => [r.agent_id, r.profile_name])).toEqual([['ag_def', 'Hindi reminder'], ['ag_sales', 'Sales']]);
  });

  it('workspace A never uses B\'s profile: the same profile name in two workspaces is two different apps', async () => {
    const a = engineFor('ws_a'), b = engineFor('ws_b');
    await profile('ws_a', 'Support', { appId: 'app_of_a' });
    await profile('ws_b', 'Support', { appId: 'app_of_b', agentPhoneNumber: '+918077777777' });
    await agentIn(a); await agentIn(b);
    const [pa] = await people(a, 1); const [pb] = await people(b, 1);
    await enroll(a, 'ag1', [pa!.id]); await enroll(b, 'ag1', [pb!.id]);
    await run(a); await run(b);
    const apps = mock.of('campaigns').map((r) => r.body.app_config.app_id).sort();
    expect(apps).toEqual(['app_of_a', 'app_of_b']);
    // A's cohort has only A's person
    const phones = mock.of('cohorts/stream').flatMap((r) => r.body.users.map((u: any) => u.user_phone_number));
    expect(phones.sort()).toEqual([pa!.phone, pb!.phone].sort());
    expect(await a.sdb.query(`SELECT 1 FROM voice_attempts WHERE workspace_id=$WS AND lead_id=$1`, [pb!.id])).toHaveLength(0);
  });
});

describe('unchanged behaviour', () => {
  it('a workspace WITHOUT a voice profile keeps the old path (an adapter call, no campaign); the default workspace never uses campaigns', async () => {
    const a = engineFor('ws_a'); // no profile
    await agentIn(a);
    const [p] = await people(a, 1);
    await enroll(a, 'ag1', [p!.id]);
    await run(a);
    expect(mock.requests).toHaveLength(0);
    expect(await events(a, p!.id, 'call_placed')).toHaveLength(1);
    expect(await attempts(a)).toHaveLength(0);

    const d = engineFor('default');
    await profile('ws_a', 'Hindi reminder');
    await agentIn(d);
    const [q] = await people(d, 1);
    await enroll(d, 'ag1', [q!.id]);
    await run(d); // the default workspace is handed the delivery service too and must ignore it
    expect(mock.requests).toHaveLength(0);
    expect(await events(d, q!.id, 'call_placed')).toHaveLength(1);
  });

  it('dry-run delivery (test mode) records the queued call but never calls Sarvam', async () => {
    const a = engineFor('ws_a');
    await profile('ws_a', 'Hindi reminder');
    await agentIn(a);
    const [p] = await people(a, 1);
    await enroll(a, 'ag1', [p!.id]);
    await run(a, createVoiceDelivery({ db, env: () => env, dryRun: true }));
    expect(mock.requests).toHaveLength(0);
    const q = (await events(a, p!.id, 'call_queued'))[0].payload;
    expect(q).toMatchObject({ dryRun: true, sarvamCampaignId: expect.stringMatching(/^dry_/) });
  });
});

describe('one-off calls (instant outbound) through the workspace profile', () => {
  it('the registry builds the adapter from the default profile, caches it and rebuilds when the profile changes; webhooks map back by reference', async () => {
    const registry = createChannelRegistry({ db, env: env as any, dryRunOnly: false });
    expect((await registry.forWorkspace('ws_b')).dryRun.voice).toBe(true); // no profile: only records
    await profile('ws_a', 'Hindi reminder');
    const ch = await registry.forWorkspace('ws_a');
    expect(ch.dryRun.voice).toBe(false);
    expect(await registry.forWorkspace('ws_a')).toBe(ch); // cached
    await profile('ws_a', 'Sales', { appId: 'app_sales', isDefault: true });
    const ch2 = await registry.forWorkspace('ws_a');
    expect(ch2).not.toBe(ch); // invalidated by the change

    const a = engineFor('ws_a');
    const [p] = await people(a, 1);
    const lead = (await a.getLead(p!.id))!;
    const r = await ch2.adapters.voice.placeCall!(lead, 'Say hello', await a.buildContext(lead));
    expect(r).toMatchObject({ ok: true, externalId: expect.stringMatching(/^att_/) });
    const req = mock.of('outbounds')[0]!;
    expect(req.path).toBe('/api/outbounds/v1/orgs/org1/workspaces/sw1/outbounds');
    expect(req.body.app_config).toMatchObject({ app_id: 'app_sales', app_version: 3, connection_config: { agent_phone_number: '+918012345678' } });
    expect(req.body.webhook_config.url).toBe(`https://app.example.com/webhooks/w/${WH_KEY_A}/sarvam?secret=whsec-test`);
    const ref = req.body.webhook_config.metadata.attempt_ref as string;
    expect(ref).toMatch(/^va_/);
    expect((await attempts(a))[0]).toMatchObject({ kind: 'instant', status: 'queued', lead_id: p!.id, profile_name: 'Sales' });
    // the outcome comes back with the reference in the webhook metadata
    expect(await hook(a, callWebhook({ attemptId: 'att_x', metadata: { attempt_ref: ref } }))).toMatchObject({ status: 'processed', outcome: 'answered' });
    expect(await events(a, p!.id, 'call_ended')).toHaveLength(1);
    // and a profile that cannot call yet (no platform key) leaves the workspace in test mode
    const reg2 = createChannelRegistry({ db, env: { ...env, SARVAM_API_KEY: undefined } as any, dryRunOnly: false });
    expect((await reg2.forWorkspace('ws_a')).dryRun.voice).toBe(true);
  });

});
