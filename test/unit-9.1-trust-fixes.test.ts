/**
 * Unit 9.1: Trust fixes — TDD test suite.
 * Covers:
 *   A. Recover when Sarvam has ended the campaign (+ reconcile / window_end)
 *   B. False "nothing would send" block in preflight
 *   C. Plan versus request check + one-line timeline
 *   D. Stale state clean-up (pending approvals + assistant jobs)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { enrollLeads, runAgents } from '../src/agents/runner.js';
import { DEFAULT_SCHEDULE, normalizeSteps, type StepInput } from '../src/agents/model.js';
import { getAgent, getSteps, insertAgent } from '../src/agents/store.js';
import { preflight } from '../src/agents/preflight.js';
import { checkPlanAgainstRequest, computeTimelineLine, extractRequestIntent } from '../src/agents/plan-check.js';
import { JobStore } from '../src/assistant/jobs.js';
import { DbApprovalStore } from '../src/assistant/persist.js';
import { defaultPolicy } from '../src/policy.js';
import { createVoiceDelivery, type VoiceDelivery } from '../src/voice/delivery.js';
import { VoiceProfiles } from '../src/voice/profiles.js';
import { startMockSarvam, type MockSarvam } from './helpers-sarvam-mock.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const KEY = 'ab'.repeat(32);
const T0 = new Date('2026-11-02T05:00:00Z').getTime(); // Mon 10:30 IST

describe('Unit 9.1 Part A: Sarvam ended-campaign recovery & window lifetime', () => {
  let mock: MockSarvam;
  let db: Db;
  let clock = T0;
  let env: Record<string, string | undefined>;
  let delivery: VoiceDelivery;

  const engineFor = (ws: string) =>
    new Engine({
      db,
      workspaceId: ws,
      adapters: { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') },
      now: () => new Date(clock),
      approval: 'off',
    });

  beforeEach(async () => {
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
    mock = await startMockSarvam({ apiKeys: ['sk-platform-test'] });
    db = await openDb();
    clock = T0;
    env = {
      SETTINGS_ENCRYPTION_KEY: KEY,
      SARVAM_API_KEY: 'sk-platform-test',
      SARVAM_ORG_ID: 'org1',
      SARVAM_WORKSPACE_ID: 'sw1',
      SARVAM_WEBHOOK_SECRET: 'whsec-test',
      PUBLIC_URL: 'https://app.example.com',
      SARVAM_API_BASE: mock.url,
    };
    delivery = createVoiceDelivery({ db, env: () => env, dryRun: false });
    await db.query(`INSERT INTO workspaces (id, name, slug, webhook_key) VALUES ('ws_a','ws_a','ws_a','keyA_aaaaaaaaaaaaaaaaaaaaaa')`);
    await db.query(`INSERT INTO workspaces (id, name, slug, webhook_key) VALUES ('ws_b','ws_b','ws_b','keyB_bbbbbbbbbbbbbbbbbbbbbb')`);
    await new VoiceProfiles(db, KEY).upsert('ws_a', {
      name: 'Hindi reminder',
      appId: 'app_1',
      appVersion: 3,
      connectionId: 'conn_1',
      agentPhoneNumber: '+918012345678',
      isDefault: true,
    });
  });

  afterEach(async () => {
    await mock.close();
    await db.close();
    vi.restoreAllMocks();
  });

  async function setupAgentAndLead(engine: Engine, agentId = 'ag1', maxWaitHours = 24) {
    const st = normalizeSteps([{ text: 'Call {{first_name}}', kind: 'voice' }] as StepInput[]);
    if (!st.ok) throw new Error(st.error);
    await insertAgent(
      engine.sdb,
      {
        id: agentId,
        name: 'Laxmi test',
        template: 'custom',
        status: 'running',
        autonomy: 'acts_alone',
        goal: 'Call leads',
        schedule: { ...DEFAULT_SCHEDULE, from: '10:00', to: '18:00', tz: 'Asia/Kolkata' },
        channels: ['call'],
        allowedTools: [],
        stopRules: { booked: true, optedOut: true, replied: false, voice: { maxWaitHours } },
        budgetInr: 500,
      },
      st.steps,
      new Date(clock),
    );
    const lead = await engine.createLead({
      name: 'Asha',
      company: 'Acme',
      phone: '+919800010001',
      consent: 'existing_contact',
      wakeAt: null,
    });
    const ag = (await getAgent(engine.sdb, agentId))!;
    await enrollLeads(engine, ag, await getSteps(engine.sdb, agentId), [lead.id]);
    return { ag, lead };
  }

  it('recovers when Sarvam returns 422 ended state: marks old campaign ended, creates new campaign, retries chunk ONCE, no duplicate calls', async () => {
    const a = engineFor('ws_a');
    const { lead } = await setupAgentAndLead(a);

    // Seed an active local campaign from earlier today
    await a.sdb.query(
      `INSERT INTO voice_campaigns (workspace_id, id, agent_id, profile_name, day_key, sarvam_campaign_id, status, rate_per_second, window_start, window_end, dry_run, created_at, updated_at)
       VALUES ($WS, 'vc_old', 'ag1', 'Hindi reminder', '2026-11-02', 'cmp_old_ended', 'active', 0.1, $1::timestamptz, $2::timestamptz, false, $1::timestamptz, $1::timestamptz)`,
      [new Date(clock - 3_600_000).toISOString(), new Date(clock + 3_600_000).toISOString()],
    );

    mock.failNext('cohorts/stream', 422, {
      detail: "Campaign 'Laxmi test' is in 'ended' state and cannot accept new cohorts",
    });

    await runAgents(a, { voice: { delivery, wsEnv: {} } });

    // Should have created 1 new campaign at Sarvam and retried cohorts/stream once (2 total stream calls)
    expect(mock.of('campaigns')).toHaveLength(1);
    expect(mock.of('cohorts/stream')).toHaveLength(2);

    // Old campaign marked ended, new campaign active
    const camps = await a.sdb.query<any>(`SELECT id, status, day_key FROM voice_campaigns WHERE workspace_id=$WS ORDER BY created_at ASC`);
    expect(camps).toHaveLength(2);
    expect(camps[0].id).toBe('vc_old');
    expect(camps[0].status).toBe('ended');
    expect(camps[1].status).toBe('active');
    expect(camps[1].day_key).toBe('2026-11-02#2');

    // Exactly 1 queued attempt and 1 call_queued event (no duplicate calls)
    const attempts = await a.sdb.query<any>(`SELECT * FROM voice_attempts WHERE workspace_id=$WS`);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].status).toBe('queued');
    expect(attempts[0].campaign_id).toBe(camps[1].id);
    const queuedEvents = await a.sdb.query<any>(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='call_queued'`, [lead.id]);
    expect(queuedEvents).toHaveLength(1);
  });

  it('does not loop if the retry on the new campaign also fails: reports failed once with plain-English error', async () => {
    const a = engineFor('ws_a');
    const { lead } = await setupAgentAndLead(a);

    await a.sdb.query(
      `INSERT INTO voice_campaigns (workspace_id, id, agent_id, profile_name, day_key, sarvam_campaign_id, status, rate_per_second, window_start, window_end, dry_run, created_at, updated_at)
       VALUES ($WS, 'vc_old', 'ag1', 'Hindi reminder', '2026-11-02', 'cmp_old_ended', 'active', 0.1, $1::timestamptz, $2::timestamptz, false, $1::timestamptz, $1::timestamptz)`,
      [new Date(clock - 3_600_000).toISOString(), new Date(clock + 3_600_000).toISOString()],
    );

    mock.failNext('cohorts/stream', 422, { detail: "Campaign 'Laxmi test' is in 'ended' state" });
    mock.failNext('cohorts/stream', 422, { detail: "Campaign 'Laxmi test' is in 'ended' state" });

    await runAgents(a, { voice: { delivery, wsEnv: {} } });

    // Exactly 1 new campaign created and 2 stream attempts (initial + 1 retry, never loops)
    expect(mock.of('campaigns')).toHaveLength(1);
    expect(mock.of('cohorts/stream')).toHaveLength(2);

    const errEvents = await a.sdb.query<any>(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='error'`, [lead.id]);
    expect(errEvents).toHaveLength(1);
    const attempts = await a.sdb.query<any>(`SELECT * FROM voice_attempts WHERE workspace_id=$WS`);
    expect(attempts).toHaveLength(0);
  });

  it('campaign end_timestamp outlives schedule window plus outcome wait, and reconcile does not end it before maxWaitHours', async () => {
    const a = engineFor('ws_a');
    await setupAgentAndLead(a, 'ag1', 24);
    await runAgents(a, { voice: { delivery, wsEnv: {} } });

    const c = mock.of('campaigns')[0]!.body;
    // Schedule ends at 18:00 IST (12:30Z). With 24h outcome wait, end_timestamp must be >= 2026-11-03T12:30:00Z
    const endMs = new Date(c.end_timestamp).getTime();
    const expectedMinEnd = Date.parse('2026-11-03T12:30:00.000Z');
    expect(endMs).toBeGreaterThanOrEqual(expectedMinEnd);

    // Advance clock to 2 hours after schedule window (20:00 IST) — reconcile must NOT mark it ended
    clock = Date.parse('2026-11-02T14:30:00Z');
    const r = await delivery.reconcile(a);
    expect(r.ended).toBe(0);
  });

  it('isolation: ending campaign in ws_a does not affect ws_b campaigns', async () => {
    const a = engineFor('ws_a');
    const b = engineFor('ws_b');
    await setupAgentAndLead(a);
    await new VoiceProfiles(db, KEY).upsert('ws_b', {
      name: 'Sales B',
      appId: 'app_b',
      appVersion: 1,
      connectionId: 'conn_b',
      agentPhoneNumber: '+918012345679',
      isDefault: true,
    });
    await setupAgentAndLead(b, 'ag_b');

    await b.sdb.query(
      `INSERT INTO voice_campaigns (workspace_id, id, agent_id, profile_name, day_key, sarvam_campaign_id, status, rate_per_second, window_start, window_end, dry_run, created_at, updated_at)
       VALUES ($WS, 'vc_b', 'ag_b', 'Sales B', '2026-11-02', 'cmp_b', 'active', 0.1, $1::timestamptz, $2::timestamptz, false, $1::timestamptz, $1::timestamptz)`,
      [new Date(clock - 3_600_000).toISOString(), new Date(clock + 3_600_000).toISOString()],
    );
    await a.sdb.query(
      `INSERT INTO voice_campaigns (workspace_id, id, agent_id, profile_name, day_key, sarvam_campaign_id, status, rate_per_second, window_start, window_end, dry_run, created_at, updated_at)
       VALUES ($WS, 'vc_old', 'ag1', 'Hindi reminder', '2026-11-02', 'cmp_old_ended', 'active', 0.1, $1::timestamptz, $2::timestamptz, false, $1::timestamptz, $1::timestamptz)`,
      [new Date(clock - 3_600_000).toISOString(), new Date(clock + 3_600_000).toISOString()],
    );

    mock.failNext('cohorts/stream', 422, { detail: "Campaign 'Laxmi test' is in 'ended' state" });
    await runAgents(a, { voice: { delivery, wsEnv: {} } });

    const bCamps = await b.sdb.query<any>(`SELECT status FROM voice_campaigns WHERE workspace_id=$WS`);
    expect(bCamps[0].status).toBe('active');
  });
});

describe('Unit 9.1 Part B: Preflight false nothing_would_send block', () => {
  it('running voice agent with people mid-way (waiting on call outcome): edit changing delays/window is NOT blocked', async () => {
    const db = await openDb();
    try {
      await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('w_pf','PF','w-pf')`);
      const clock = T0;
      const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
      const engine = new Engine({ db, workspaceId: 'w_pf', adapters, policy: defaultPolicy, approval: 'off', sendingMode: 'free', paceBursts: true, honorOptOuts: true, now: () => new Date(clock) });
      const rt: any = { engine, policy: defaultPolicy, approval: 'off', channels: { dryRun: { whatsapp: false, email: false, voice: false } } };
      const ctx = { db, workspaceId: 'w_pf', now: () => new Date(clock), runtime: async () => rt };

      const st = normalizeSteps([
        { text: 'Call 1', kind: 'voice' },
        { text: 'Call 2', kind: 'voice', delayMinutes: 5 },
      ] as StepInput[]);
      if (!st.ok) throw new Error(st.error);

      await insertAgent(
        engine.sdb,
        {
          id: 'ag_voice_run',
          name: 'Laxmi voice',
          template: 'custom',
          status: 'running',
          autonomy: 'acts_alone',
          goal: 'Call leads',
          schedule: { ...DEFAULT_SCHEDULE, from: '10:00', to: '18:00' },
          channels: ['call'],
          allowedTools: [],
          stopRules: { booked: true, optedOut: true, replied: false },
          budgetInr: 500,
        },
        st.steps,
        new Date(clock),
      );

      const lead = await engine.createLead({ name: 'Ravi', company: 'Co', phone: '+919800020001', consent: 'existing_contact' });
      const ag = (await getAgent(engine.sdb, 'ag_voice_run'))!;
      await enrollLeads(engine, ag, st.steps, [lead.id]);

      // Simulate person mid-way: step 0 queued and waiting on call outcome (next_run_at = NULL, awaiting_attempt set)
      await engine.sdb.query(
        `UPDATE agent_enrollments SET awaiting_attempt='va_midway_1', awaiting_until=$2::timestamptz, next_run_at=NULL WHERE workspace_id=$WS AND agent_id='ag_voice_run' AND lead_id=$1`,
        [lead.id, new Date(clock + 12 * 3_600_000).toISOString()],
      );

      const res = await preflight(
        ctx,
        {
          kind: 'edit',
          agentId: 'ag_voice_run',
          patch: { schedule: { ...DEFAULT_SCHEDULE, from: '09:00', to: '20:00' } },
        },
        { capMs: 60_000 },
      );

      expect(res.blockers.some((b) => b.code === 'nothing_would_send')).toBe(false);
      expect(res.verdict).not.toBe('will_not_work');
      expect(res.headsUps.join(' ')).toMatch(/could not simulate|waiting on a call outcome/i);
    } finally {
      await db.close();
    }
  });
});

describe('Unit 9.1 Part C: Plan versus request check & one-line timeline', () => {
  const mkSteps = (delays: number[], kind: 'voice' | 'whatsapp' = 'voice') => {
    const r = normalizeSteps(delays.map((d, i) => ({ text: `Step ${i + 1}`, kind, delayMinutes: d })));
    if (!r.ok) throw new Error(r.error);
    return r.steps;
  };

  it('matching plan: no mismatch line, timeline line computed from data', () => {
    const steps = mkSteps([0, 5, 5, 5], 'voice');
    const intent = extractRequestIntent('call each person 4 times, every 5 minutes, from 10:00 to 18:00');
    const res = checkPlanAgainstRequest(intent, {
      steps,
      schedule: { ...DEFAULT_SCHEDULE, from: '10:00', to: '18:00' },
      channels: ['call'],
    });
    expect(res.mismatches).toHaveLength(0);
    expect(res.timeline).toMatch(/4 calls.*every 5 minutes/i);
  });

  it('cumulative gaps (0, 5, 10, 15) when owner asked for every 5 minutes: flags mismatch with safe fix', () => {
    const steps = mkSteps([0, 5, 10, 15], 'voice');
    const intent = extractRequestIntent('call them 4 times every 5 minutes');
    const res = checkPlanAgainstRequest(intent, {
      steps,
      schedule: { ...DEFAULT_SCHEDULE, from: '10:00', to: '18:00' },
      channels: ['call'],
    });
    expect(res.mismatches.length).toBeGreaterThanOrEqual(1);
    expect(res.mismatches[0]!.line).toMatch(/asked for 5 minutes/i);
    expect(res.mismatches[0]!.line).toMatch(/5, 10, 15|5, 10 and 15/);
    expect(res.fixes.length).toBeGreaterThanOrEqual(1);
  });

  it('window too short for the number of steps: flags mismatch with widen-window fix', () => {
    const steps = mkSteps([0, 15, 15, 15, 15], 'whatsapp'); // 60 min total
    const intent = extractRequestIntent('send 5 whatsapp messages every 15 minutes');
    const res = checkPlanAgainstRequest(intent, {
      steps,
      schedule: { ...DEFAULT_SCHEDULE, from: '10:00', to: '10:30' }, // only 30 min window
      channels: ['whatsapp'],
    });
    expect(res.mismatches.some((m) => /window|longer than/i.test(m.line))).toBe(true);
    expect(res.fixes.some((f) => f.id === 'widen_window')).toBe(true);
  });

  it('voice outcome wait: notes that each wait counts after the previous call ends', () => {
    const steps = mkSteps([0, 5, 5], 'voice');
    const intent = extractRequestIntent('call 3 times every 5 minutes');
    const res = checkPlanAgainstRequest(intent, {
      steps,
      schedule: { ...DEFAULT_SCHEDULE, from: '10:00', to: '18:00' },
      channels: ['call'],
    });
    expect(res.voiceOutcomeNote).toMatch(/after.*call ends|outcome/i);
  });

  it('cadence the owner never stated: no mismatch line', () => {
    const steps = mkSteps([0, 10, 25], 'whatsapp');
    const intent = extractRequestIntent('follow up with these leads on whatsapp');
    const res = checkPlanAgainstRequest(intent, {
      steps,
      schedule: { ...DEFAULT_SCHEDULE, from: '10:00', to: '18:00' },
      channels: ['whatsapp'],
    });
    expect(res.mismatches).toHaveLength(0);
    expect(computeTimelineLine(steps, { ...DEFAULT_SCHEDULE, from: '10:00', to: '18:00' })).toMatch(/3 WhatsApp messages/i);
  });
});

describe('Unit 9.1 Part D: Stale state clean-up', () => {
  it('expires stale pending approvals (>7d or past expires_at) and stale open jobs (>24h) with plain-English notes, leaving active ones intact', async () => {
    const db = await openDb();
    try {
      await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('w_st','Stale','w-st')`);
      await db.query(`INSERT INTO users (id, email, email_norm, name) VALUES ('u_st','u@st.test','u@st.test','Owner')`);
      await db.query(`INSERT INTO chat_conversations (id, workspace_id, user_id, title) VALUES ('c_st','w_st','u_st','Chat')`);

      let nowMs = T0;
      const now = () => new Date(nowMs);
      const approvals = new DbApprovalStore(db, now);
      const jobs = new JobStore(db, 'w_st', now);

      // 1. Create a stale pending approval (8 days ago) and an active one (1 hour ago)
      await approvals.park({
        workspaceId: 'w_st',
        conversationId: 'c_st',
        requestedBy: 'u_st',
        toolCallId: 'tc_stale',
        name: 'set_honor_opt_outs',
        args: { honor: true },
        summary: 'Turn safeguards on',
        risk: 'write-internal',
        createdAt: new Date(T0 - 8 * 24 * 3_600_000).toISOString(),
        expiresAt: new Date(T0 + 24 * 3_600_000).toISOString(), // even if expiresAt was far in future, 8d old createdAt is stale
      });
      await approvals.park({
        workspaceId: 'w_st',
        conversationId: 'c_st',
        requestedBy: 'u_st',
        toolCallId: 'tc_fresh',
        name: 'launch_agent',
        args: { draftId: 'd1' },
        summary: 'Start agent',
        risk: 'outbound',
        createdAt: new Date(T0 - 3_600_000).toISOString(),
        expiresAt: new Date(T0 + 23 * 3_600_000).toISOString(),
      });

      // 2. Create a stale job (26h ago) and an active job (2h ago)
      const staleJob = await jobs.create({ conversationId: 'c_st', userId: 'u_st', goal: 'Old 26 Nov task', status: 'working' });
      await db.query(`UPDATE assistant_jobs SET updated_at=$2::timestamptz WHERE id=$1`, [staleJob.id, new Date(T0 - 26 * 3_600_000).toISOString()]);
      const freshJob = await jobs.create({ conversationId: 'c_st', userId: 'u_st', goal: 'Current task', status: 'working' });
      await db.query(`UPDATE assistant_jobs SET updated_at=$2::timestamptz WHERE id=$1`, [freshJob.id, new Date(T0 - 2 * 3_600_000).toISOString()]);

      const expiredApprovals = await approvals.expireStale('w_st');
      expect(expiredApprovals.map((a) => a.toolCallId)).toEqual(['tc_stale']);

      const expiredJobs = await jobs.expireStale('c_st');
      expect(expiredJobs.map((j) => j.id)).toEqual([staleJob.id]);

      // Verify DB state & plain-English note on expired job
      const staleRow = await jobs.get(staleJob.id);
      expect(staleRow?.status).toBe('cancelled');
      expect(staleRow?.nextAction).toMatch(/expired/i);

      // Active ones are untouched
      expect((await approvals.get('w_st', 'tc_fresh'))?.status).toBe('pending');
      expect((await jobs.get(freshJob.id))?.status).toBe('working');

      // Second call is idempotent (nothing else expires)
      expect(await approvals.expireStale('w_st')).toHaveLength(0);
      expect(await jobs.expireStale('c_st')).toHaveLength(0);
    } finally {
      await db.close();
    }
  });
});
