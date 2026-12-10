/**
 * Unit 7.1 scenario through the REAL pieces: a profile configured by the CLI, a plan with a voice step made by Nimbus's tools, people enrolled, the scheduler
 * creating the campaign on the local mock Sarvam, webhook outcomes over HTTP mapped back, and the next step's timing from the outcome.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/db.js';
import { buildApp, type App } from '../src/server.js';
import { runVoiceCli } from '../src/cli/voice.js';
import { GtmRepo } from '../src/assistant/repo.js';
import { composePacks } from '../src/assistant/packs/index.js';
import { ApprovalGuard, buildTurnTools } from '../src/assistant/tools/registry.js';
import type { Block } from '../src/assistant/blocks.js';
import { callWebhook, startMockSarvam, type MockSarvam } from './helpers-sarvam-mock.js';
import { recordAck } from '../src/sending.js';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });

const KEY = 'ab'.repeat(32);
const T0 = new Date('2026-11-02T05:00:00Z').getTime(); // Mon 10:30 IST
const D = 86_400_000;
const WK = 'keyS_ssssssssssssssssssssss';
let mock: MockSarvam; let app: App; let clock = T0; let port = 0;
const { registry } = composePacks();

beforeEach(async () => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
  mock = await startMockSarvam();
  clock = T0;
  const db = await openDb();
  app = await buildApp({ DATABASE_PATH: 'memory', SETTINGS_ENCRYPTION_KEY: KEY, PUBLIC_URL: 'http://127.0.0.1', SARVAM_API_KEY: 'sk-platform-test', SARVAM_ORG_ID: 'org1', SARVAM_WORKSPACE_ID: 'sw1', SARVAM_WEBHOOK_SECRET: 'whsec-s', SARVAM_API_BASE: mock.url },
    { db, now: () => new Date(clock), dryRunOnly: false });
  for (let p = 18600; p < 18650 && !port; p++) { try { port = await app.listen(p, '127.0.0.1'); } catch { /* busy */ } }
  await db.query(`INSERT INTO workspaces (id, name, slug, webhook_key) VALUES ('ws_s','Salon','salon',$1)`, [WK]);
  // unit 6.10: a launch needs the owner's one-time responsibility acknowledgement, as in production
  await recordAck(db, 'ws_s', { userId: 'u1', role: 'owner', at: new Date(clock) });
});
afterEach(async () => { await app.close(); await mock.close(); port = 0; vi.restoreAllMocks(); });

function kit() {
  const blocks: Block[] = [];
  const repo = new GtmRepo(app.db, 'ws_s');
  const services = { guard: new ApprovalGuard(), env: { SARVAM_API_KEY: 'sk-platform-test', SARVAM_ORG_ID: 'org1', SARVAM_WORKSPACE_ID: 'sw1', SARVAM_WEBHOOK_SECRET: 'whsec-s', PUBLIC_URL: 'http://127.0.0.1', SETTINGS_ENCRYPTION_KEY: KEY } };
  const tools = buildTurnTools(registry, { db: app.db, workspaceId: 'ws_s', userId: 'u1', role: 'owner', repo, services, guard: services.guard, getEngine: async () => (await app.runtime.get('ws_s')).engine, getRuntime: () => app.runtime.get('ws_s'), onBlock: (b) => blocks.push(b) });
  const base = { db: app.db, repo, services, workspaceId: 'ws_s', userId: 'u1', role: 'owner', signal: new AbortController().signal, conversationId: 'c1', now: () => new Date(clock) };
  const run = async (name: string, args: unknown) => (tools.find((t) => t.name === name)!.execute(args, base as any)) as Promise<any>;
  return { run, blocks };
}

describe('voice end to end', () => {
  it('no profile: Nimbus says so; the operator configures one with the CLI; a plan with a voice step runs through a campaign and outcomes set the timing', async () => {
    const k = kit();
    // 1. truthful before setup
    const none = await k.run('voice_status', {});
    expect(none).toMatchObject({ state: 'none', ready: false });
    expect(none.note).toMatch(/Ask our team|not working|not set up/i);
    expect(k.blocks.some((b: any) => b.type === 'notice' && JSON.stringify(b).includes('Ask our team'))).toBe(true);
    const p0 = await k.run('propose_agent', { name: 'Reminders', template: 'custom', steps: [{ text: 'Call {{first_name}} about the appointment', kind: 'voice' }, { text: 'Send a WhatsApp reminder', kind: 'whatsapp', delayMinutes: 1440 }] });
    expect(p0.voice).toMatchObject({ ready: false });
    expect(p0.missing).not.toContain('voice'); // never blocks the plan

    // 2. the operator configures the profile with the CLI
    const lines: string[] = [];
    const args = ['set', '--workspace', 'salon', '--name', 'Hindi reminder', '--app-id', 'app_hi', '--app-version', '3', '--connection-id', 'conn_1', '--number', '+918012345678', '--platform-key', '--yes'];
    expect(await runVoiceCli(args, { db: app.db, env: { SETTINGS_ENCRYPTION_KEY: KEY, SARVAM_API_KEY: 'sk-platform-test', SARVAM_ORG_ID: 'org1', SARVAM_WORKSPACE_ID: 'sw1', SARVAM_WEBHOOK_SECRET: 'whsec-s', PUBLIC_URL: 'http://127.0.0.1' }, out: (s) => lines.push(s) })).toBe(0);
    const ready = await k.run('voice_status', {});
    expect(ready).toMatchObject({ state: 'ready', ready: true, profiles: [{ name: 'Hindi reminder', default: true, canCall: true }] });
    expect(JSON.stringify(ready)).not.toMatch(/app_hi|conn_1|sk-platform/);
    expect((await k.run('check_readiness', {})).channels.voice).toBe('live');

    // 3. a plan naming the profile, people, launch
    const eng = (await app.runtime.get('ws_s')).engine;
    const people = [];
    for (const [i, n] of ['Asha Rao', 'Ravi Nair', 'Meera Shah', 'Dev Patel'].entries()) people.push(await eng.createLead({ name: n, phone: `+91980011000${i}`, consent: 'existing_contact', wakeAt: null }));
    const plan = await k.run('propose_agent', { name: 'Reminders', template: 'custom', voiceProfile: 'hindi reminder', audienceLeadIds: people.map((p) => p.id), steps: [{ text: 'Call {{first_name}} about the appointment', kind: 'voice' }, { text: 'Send a WhatsApp reminder', kind: 'whatsapp', delayMinutes: 1440 }] });
    expect(plan.voice).toMatchObject({ ready: true });
    expect(plan.setup.find((s: any) => s.id === 'voice').detail).toMatch(/Hindi reminder/);
    const miss = await k.run('propose_agent', { name: 'Reminders 2', template: 'custom', voiceProfile: 'Ghost agent', steps: [{ text: 'Call {{first_name}}', kind: 'voice' }] });
    expect(miss.voice.detail).toMatch(/no voice agent called "Ghost agent".*Hindi reminder/);
    await k.run('propose_agent', { name: 'Reminders', template: 'custom', voiceProfile: 'hindi reminder', audienceLeadIds: people.map((p) => p.id), steps: [{ text: 'Call {{first_name}} about the appointment', kind: 'voice' }, { text: 'Send a WhatsApp reminder', kind: 'whatsapp', delayMinutes: 1440 }] });
    const draftId = (await app.db.query<any>(`SELECT id FROM assistant_agent_drafts WHERE workspace_id='ws_s' AND status='open'`))[0].id;
    const launched = await k.run('launch_agent', { draftId, overrideBlockers: ['channel_not_connected_whatsapp'] });
    expect(launched.agentId).toBeTruthy();
    const agentId = launched.agentId as string;
    expect((await app.db.query<any>(`SELECT stop_rules FROM agents WHERE id=$1`, [agentId]))[0].stop_rules.voice).toEqual({ profile: 'hindi reminder' });

    // 4. the scheduler creates the campaign and queues the cohort
    await app.runtime.tick();
    expect(mock.of('campaigns')).toHaveLength(1);
    expect(mock.of('cohorts/stream')[0]!.body.users).toHaveLength(4);
    expect(mock.of('campaigns')[0]!.body.app_config.app_id).toBe('app_hi');
    const refs = new Map<string, string>();
    for (const r of await app.db.query<any>(`SELECT lead_id, attempt_ref FROM voice_attempts WHERE workspace_id='ws_s'`)) refs.set(r.lead_id, r.attempt_ref);
    expect(refs.size).toBe(4);
    const st = await k.run('voice_status', {});
    expect(st.callsQueuedToday).toBe(4);

    // 5. outcomes arrive over HTTP, three hours later
    clock = T0 + 3 * 3_600_000;
    const send = (id: string, payload: object) => fetch(`http://127.0.0.1:${port}/webhooks/w/${WK}/sarvam?secret=whsec-s`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...callWebhook({ ref: refs.get(id)! }), ...payload }) }).then((r) => r.json() as Promise<any>);
    expect((await send(people[0]!.id, {})).status).toBe('processed'); // answered
    expect((await send(people[1]!.id, { connectivity_status: 'no_answer', completion_status: 'incomplete', interaction_transcript: [] })).status).toBe('processed');
    await send(people[2]!.id, { final_agent_variables: { booked_at: '2026-11-04T15:00:00+05:30' }, output_agent_variables: { booked_at: '2026-11-04T15:00:00+05:30' } });
    await send(people[3]!.id, { final_agent_variables: { do_not_contact: 'true' }, output_agent_variables: { do_not_contact: 'true' } });
    expect((await send(people[0]!.id, {})).status).toBe('duplicate');

    const enr = async (id: string) => (await app.db.query<any>(`SELECT * FROM agent_enrollments WHERE workspace_id='ws_s' AND agent_id=$1 AND lead_id=$2`, [agentId, id]))[0];
    for (const i of [0, 1]) {
      const e = await enr(people[i]!.id);
      expect(e).toMatchObject({ state: 'active', current_step: 1 });
      expect(new Date(e.next_run_at).getTime()).toBe(T0 + 3 * 3_600_000 + D); // the outcome time + 1 day
    }
    expect(await enr(people[2]!.id)).toMatchObject({ state: 'stopped', stop_reason: 'booked' });
    expect(await enr(people[3]!.id)).toMatchObject({ state: 'stopped', stop_reason: 'opted_out' });
    const ended = await app.db.query<any>(`SELECT payload FROM events WHERE workspace_id='ws_s' AND kind='call_ended' AND lead_id=$1`, [people[0]!.id]);
    expect(ended).toHaveLength(1);
    expect(ended[0].payload).toMatchObject({ outcome: 'answered', agentId, profile: 'Hindi reminder' });

    // 6. pausing the agent pauses the campaign at the next pass
    await app.db.query(`UPDATE agents SET status='paused' WHERE id=$1`, [agentId]);
    await app.runtime.tick();
    expect(mock.of('status').map((r) => r.body.action)).toEqual(['pause']);
  });
});
