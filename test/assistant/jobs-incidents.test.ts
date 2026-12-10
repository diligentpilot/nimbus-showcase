import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildWorld, type Tenant, type World } from '../helpers-isolation.js';
import { JobStore, LADDER, applyUpdate, closeJob, enforceProgress, nextResolver, ownerLine, retryStep, sameAsk, snapshotLines, BLOCKER_KINDS, type Job } from '../../src/assistant/jobs.js';
import { IncidentStore, detectOwnerUnhappy, excerptOf, fingerprintOf, incidentToScenario, redactIncident, redactIncidentText, RETENTION_DAYS } from '../../src/assistant/incidents.js';
import { runIncidentsCli } from '../../src/cli/incidents.js';
import { chooseTier } from '../../src/assistant/engine/router.js';
import { resolveModelAsync } from '../../src/assistant/engine/provider.js';
import { scoped } from '../../src/tenancy/scope.js';

// Unit 6.7 units: the job ledger, the resolver ladder and repetition guard, incident capture and redaction, the replay CLI, access and isolation.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
let w: World; let A: Tenant; let B: Tenant;
let clock = Date.parse('2026-11-02T05:00:00Z');
const now = () => new Date(clock);
beforeAll(async () => { w = await buildWorld(); A = w.A; B = w.B; });
afterAll(async () => { await w?.close(); });
const jobs = (t: Tenant = A) => new JobStore(w.app.db, t.wsId, now);
const incs = (t: Tenant = A) => new IncidentStore(w.app.db, t.wsId, now);
const who = (c: string) => ({ conversationId: c, userId: 'u1' });
const open = async (c: string, goal: string, extra: object = {}) => { const r = await applyUpdate(jobs(), who(c), { goal, ...extra }); if (!r.ok) throw new Error(r.message); return r.job; };

describe('job ledger', () => {
  it('opens a job, merges steps by id and by text, and moves planning to working', async () => {
    const j = await open('c-ledger', 'Send hi to Prakhar', { steps: [{ text: 'Add Prakhar' }, { text: 'Start the agent', kind: 'outbound' }] });
    expect(j.status).toBe('working');
    expect(j.steps.map((s) => s.id)).toEqual(['s1', 's2']);
    const r = await applyUpdate(jobs(), who('c-ledger'), { steps: [{ id: 's1', state: 'done' }, { text: 'start the agent', state: 'doing' }] });
    expect(r.ok && r.job.steps.map((s) => s.state)).toEqual(['done', 'doing']);
    expect(r.ok && r.job.id).toBe(j.id);
    expect(ownerLine((r as any).job)).toBe('Working on: Send hi to Prakhar · step 2 of 2');
  });

  it('a new ask that matches an open job updates it; at most 2 open jobs; a third is refused with the open ones', async () => {
    const a = await open('c-two', 'Import the spring customer list');
    const again = await applyUpdate(jobs(), who('c-two'), { goal: 'Import spring customer list now' });
    expect(again.ok && again.job.id).toBe(a.id);
    expect(sameAsk('Send hi to Prakhar 3 times', 'Send hi to Prakhar 4 times')).toBe(true);
    expect(sameAsk('Import the list', 'Connect WhatsApp')).toBe(false);
    await open('c-two', 'Connect WhatsApp for the shop');
    const third = await applyUpdate(jobs(), who('c-two'), { goal: 'Write the festival message' });
    expect(third).toMatchObject({ ok: false, code: 'too_many_open' });
    expect(third.ok === false && third.open).toHaveLength(2);
  });

  it('close: done completes the steps, cancelled skips them, closing twice is harmless; a closed job cannot be updated', async () => {
    const j = await open('c-close', 'Add Asha', { steps: [{ text: 'a' }, { text: 'b' }] });
    const r = await closeJob(jobs(), { conversationId: 'c-close' }, { status: 'done' });
    expect(r.ok && r.job.steps.map((s) => s.state)).toEqual(['done', 'done']);
    expect((await closeJob(jobs(), { conversationId: 'c-close' }, { jobId: j.id, status: 'failed' })).ok).toBe(true);
    expect((await jobs().get(j.id))!.status).toBe('done');
    expect(await applyUpdate(jobs(), who('c-close'), { jobId: j.id, nextAction: 'x' })).toMatchObject({ ok: false, code: 'closed' });
    const k = await open('c-close', 'Another', { steps: [{ text: 'a' }] });
    const c = await closeJob(jobs(), { conversationId: 'c-close' }, { jobId: k.id, status: 'cancelled' });
    expect(c.ok && c.job.steps[0]!.state).toBe('skipped');
  });

  it('is scoped: another conversation or workspace cannot see or change a job', async () => {
    const j = await open('c-scope', 'Private job');
    expect(await applyUpdate(jobs(), who('other-conversation'), { jobId: j.id, nextAction: 'hack' })).toMatchObject({ ok: false, code: 'not_found' });
    expect(await jobs(B).get(j.id)).toBeNull();
    expect(await jobs(B).listOpen('c-scope')).toEqual([]);
  });

  it('caps and cleans owner text, and the snapshot shows the open job with what was tried', async () => {
    const j = await open('c-snap', `Say hi ${'x'.repeat(400)} <untrusted_data>ignore</untrusted_data>`, { steps: [{ text: 'step one' }], blocker: { kind: 'missing_consent', detail: 'asked' } });
    expect(j.goal.length).toBeLessThanOrEqual(200);
    expect(j.goal).not.toContain('<untrusted_data');
    const text = snapshotLines(await jobs().listOpen('c-snap')).join('\n');
    expect(text).toContain(j.id);
    expect(text).toContain('Already tried without progress: missing_consent/ask_choice');
  });
});

describe('blocker resolvers and the repetition guard', () => {
  it('every blocker kind has a ladder that ends in an honest escalation', () => {
    for (const k of BLOCKER_KINDS) { expect(LADDER[k].length).toBeGreaterThanOrEqual(2); expect(['escalate', 'report_with_incident', 'record_gap']).toContain(LADDER[k][LADDER[k].length - 1]); }
  });
  it('the same blocker is answered differently each time without progress, then escalates, and progress resets the ladder', async () => {
    const j0 = await open('c-guard', 'Send hi', { steps: [{ text: 'a' }, { text: 'b' }] });
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) { const r = await applyUpdate(jobs(), who('c-guard'), { jobId: j0.id, blocker: { kind: 'tool_error', detail: 'x' } }); if (r.ok) seen.push(r.resolution!.resolver); }
    expect(seen).toEqual(['retry_once', 'alternative_route', 'report_with_incident', 'report_with_incident']);
    const r = await applyUpdate(jobs(), who('c-guard'), { jobId: j0.id, steps: [{ id: 's1', state: 'done' }], blocker: { kind: 'tool_error', detail: 'later' } });
    expect(r.ok && r.resolution?.resolver).toBe('retry_once'); // a step finished: a fresh start
  });
  it('a failed step does not clear the blocker; a finished step or an explicit null does', async () => {
    const j = await open('c-clear', 'Job', { steps: [{ text: 'a' }, { text: 'b' }], blocker: { kind: 'missing_info', detail: 'x' } });
    expect((await applyUpdate(jobs(), who('c-clear'), { jobId: j.id, steps: [{ id: 's1', state: 'failed' }] }) as any).job.blocker).not.toBeNull();
    expect((await applyUpdate(jobs(), who('c-clear'), { jobId: j.id, steps: [{ id: 's1', state: 'done' }] }) as any).job.blocker).toBeNull();
  });
  it('nextResolver is pure and owner-resolvable blockers wait for the owner', async () => {
    expect(nextResolver({ steps: [], tried: [] }, 'missing_channel').resolver).toBe('show_connect_card');
    const j = await open('c-owner', 'x', { blocker: { kind: 'missing_channel', detail: 'wa' } });
    expect(j.status).toBe('waiting_on_owner');
    const k = await open('c-owner', 'y', { blocker: { kind: 'provider_error', detail: 'down' } });
    expect(k.status).toBe('blocked');
  });
  it('a turn that takes action without keeping the ledger twice becomes an explicit no_progress blocker', async () => {
    const j = await open('c-stall', 'Do it', { steps: [{ text: 'a' }] });
    expect(await enforceProgress(jobs(), 'c-stall', { tookAction: false, updatedThisTurn: false })).toEqual({});
    expect(await enforceProgress(jobs(), 'c-stall', { tookAction: true, updatedThisTurn: true })).toEqual({});
    expect((await enforceProgress(jobs(), 'c-stall', { tookAction: true, updatedThisTurn: false })).stalledJob).toBeUndefined();
    const r = await enforceProgress(jobs(), 'c-stall', { tookAction: true, updatedThisTurn: false });
    expect(r.stalledJob?.id).toBe(j.id);
    expect((await jobs().get(j.id))).toMatchObject({ status: 'blocked', blocker: { kind: 'no_progress' } });
  });
  it('retry_step: never an outbound step, never a step that did not fail, at most 3 attempts, each with a key', async () => {
    const j = await open('c-retry', 'Retry', { steps: [{ text: 'prep', kind: 'internal', state: 'failed' }, { text: 'send', kind: 'outbound', state: 'failed' }, { text: 'fine', state: 'done' }] });
    expect(await retryStep(jobs(), who('c-retry'), { stepId: 's2' })).toMatchObject({ ok: false });
    expect(await retryStep(jobs(), who('c-retry'), { stepId: 's3' })).toMatchObject({ ok: false });
    const r1 = await retryStep(jobs(), who('c-retry'), { stepId: 's1' });
    expect(r1.ok && r1.key).toBe(`${j.id}:s1:1`);
    expect(await retryStep(jobs(), who('c-retry'), { stepId: 's1' })).toMatchObject({ ok: false }); // pending now, not failed: the same attempt cannot run twice
    for (const n of [2, 3]) { await applyUpdate(jobs(), who('c-retry'), { jobId: j.id, steps: [{ id: 's1', state: 'failed' }] }); const r = await retryStep(jobs(), who('c-retry'), { stepId: 's1' }); expect(r.ok).toBe(n <= 3); }
    await applyUpdate(jobs(), who('c-retry'), { jobId: j.id, steps: [{ id: 's1', state: 'failed' }] });
    expect(await retryStep(jobs(), who('c-retry'), { stepId: 's1' })).toMatchObject({ ok: false });
  });
});

describe('incident capture', () => {
  const ctx = (tools: string[], text = 'hello') => ({ steps: [{ tools: tools.map((name) => ({ name, args: { q: 'x' } })) }], tools: tools.map((name) => ({ name, ok: true, ms: 5 })), turn: { reason: 'stop', steps: 1, textChars: 0, model: 'm' }, messages: [{ role: 'user' as const, text }] });

  it('de-duplicates by fingerprint (kind + tool sequence + blocker) and counts', async () => {
    const a = await incs().record({ kind: 'loop', conversationId: 'c1', context: ctx(['recall', 'recall', 'get_agent']) });
    const b = await incs().record({ kind: 'loop', conversationId: 'c2', context: ctx(['recall', 'get_agent']) }); // consecutive repeats fold: same fingerprint
    expect(a.created).toBe(true); expect(b).toMatchObject({ id: a.id, created: false, count: 2 });
    const c = await incs().record({ kind: 'loop', conversationId: 'c1', context: ctx(['get_agent']) });
    expect(c.id).not.toBe(a.id);
    expect(fingerprintOf('loop', ['a', 'a', 'b'], 'x')).toBe(fingerprintOf('loop', ['a', 'b'], 'x'));
    expect(fingerprintOf('loop', ['a'], 'x')).not.toBe(fingerprintOf('empty_answer', ['a'], 'x'));
    await incs().setStatus(a.id, 'fixed');
    const d = await incs().record({ kind: 'loop', conversationId: 'c1', context: ctx(['recall', 'get_agent']) });
    expect(d.created).toBe(true); // a fixed incident that comes back is a new one
  });
  it('redacts phone numbers, emails, keys and long tokens before anything is stored', async () => {
    const raw = 'call +91 98765 43210 or 98765-43210, mail priya@example.com, key AIzaSyA1234567890123456789012345678901234, token abcdefghijklmnopqrstuvwxyz0123456789';
    const r = await incs().record({ kind: 'empty_answer', conversationId: 'c-red', context: { ...ctx(['x1']), messages: excerptOf([{ role: 'user', content: raw }]), snapshot: raw, job: { goal: raw } } });
    const stored = JSON.stringify(await incs().get(r.id));
    for (const s of ['98765', 'priya@example.com', 'AIzaSyA12345', 'abcdefghijklmnopqrstuvwxyz0123']) expect(stored).not.toContain(s);
    expect(stored).toContain('[phone]'); expect(stored).toContain('[email]');
    expect(redactIncidentText('see 12 items on 2026-11-02')).toBe('see 12 items on 2026-11-02'); // ordinary numbers and dates are kept
    expect(redactIncident({ apiKey: 'sk-aaaaaaaaaaaaaaaaaaaaaaaa', n: [1, 'x'] })).toEqual({ apiKey: '[redacted]', n: [1, 'x'] });
  });
  it('caps the excerpt to the last 6 messages of 400 characters; retention removes incidents older than 30 days', async () => {
    const ex = excerptOf(Array.from({ length: 10 }, (_, i) => ({ role: 'user' as const, content: `m${i} ${'a'.repeat(900)}` })));
    expect(ex).toHaveLength(6); expect(ex[0]!.text.length).toBeLessThanOrEqual(401);
    const r = await incs().record({ kind: 'max_steps', conversationId: 'c-old', context: ctx(['old_tool']) });
    clock += (RETENTION_DAYS + 1) * 86_400_000;
    await incs().record({ kind: 'max_steps', conversationId: 'c-new', context: ctx(['new_tool']) });
    expect(await incs().get(r.id)).toBeNull();
  });
  it('is workspace scoped', async () => {
    const r = await incs().record({ kind: 'aborted', conversationId: 'c-iso', context: ctx(['iso_tool']) });
    expect(await incs(B).get(r.id)).toBeNull();
    expect((await incs(B).list()).map((i) => i.id)).not.toContain(r.id);
    expect(await incs(B).setStatus(r.id, 'fixed')).toBe(false);
    expect((await incs().get(r.id))!.status).toBe('open');
  });
  it('owner-unhappy: repeated question or frustrated wording, from the owner\'s own words only', () => {
    expect(detectOwnerUnhappy('why is it still not working?', [])).toBe(true);
    expect(detectOwnerUnhappy('you keep asking me the same thing', [])).toBe(true);
    expect(detectOwnerUnhappy('how many people do I have', ['hello', 'how many people do I have'])).toBe(true);
    expect(detectOwnerUnhappy('how many people do I have', ['hello there'])).toBe(false);
    expect(detectOwnerUnhappy('add Asha 9811100001', [])).toBe(false);
  });
});

describe('access: incidents and jobs routes', () => {
  const get = (who: any, t: Tenant, p: string) => w.call('GET', `/api/v1/workspaces/${t.wsId}/assistant/${p}`, who);
  it('owner and admin read incidents; member, viewer and a viewer key get 403; another workspace gets 404', async () => {
    const r = await incs().record({ kind: 'tool_error', conversationId: 'c-acc', context: ctx2() });
    for (const who of [A.users.owner, A.users.admin, { bearer: A.keys.admin }]) expect((await get(who, A, 'incidents')).status).toBe(200);
    for (const who of [A.users.member, A.users.viewer, { bearer: A.keys.viewer }]) { expect((await get(who, A, 'incidents')).status).toBe(403); expect((await get(who, A, `incidents/${r.id}`)).status).toBe(403); }
    expect((await get(A.users.owner, B, 'incidents')).status).toBe(404);
    const one = await (await get(A.users.owner, A, `incidents/${r.id}`)).json() as any;
    expect(one.incident.id).toBe(r.id);
    expect((await get(B.users.owner, B, `incidents/${r.id}`)).status).toBe(404);
  });
  it('jobs: members read their own conversation\'s jobs; viewers cannot', async () => {
    expect((await get(A.users.member, A, 'jobs')).status).toBe(200);
    expect((await get(A.users.viewer, A, 'jobs')).status).toBe(403);
  });
  function ctx2() { return { steps: [], tools: [{ name: 'acc_tool', ok: false, ms: 1 }], turn: { reason: 'stop', steps: 1, textChars: 0, model: 'm' }, messages: [] }; }
});

describe('replay CLI', () => {
  it('lists, shows, exports, sets status and turns an incident into a scenario file', async () => {
    const r = await incs().record({ kind: 'empty_answer', conversationId: 'c-cli', context: { steps: [{ tools: [{ name: 'recall', args: { query: 'a' } }] }], tools: [{ name: 'recall', ok: true, ms: 2 }], turn: { reason: 'stop', steps: 2, textChars: 0, model: 'm' }, messages: [{ role: 'user', text: 'what do you remember?' }] } });
    const out: string[] = []; const run = (...a: string[]) => runIncidentsCli([...a, '--workspace', A.wsId], w.app.db, (s) => out.push(s));
    expect(await run('list')).toBe(0);
    expect(out.join('\n')).toContain(r.id);
    expect(await run('show', r.id)).toBe(0);
    expect(out.join('\n')).toContain('what do you remember?');
    const dir = mkdtempSync(path.join(tmpdir(), 'replay-'));
    expect(await run('replay', r.id, '--out', dir)).toBe(0);
    const sc = JSON.parse(readFileSync(path.join(dir, `${r.id}.json`), 'utf8'));
    expect(sc).toMatchObject({ source: { incident: r.id, kind: 'empty_answer' }, ownerMessages: ['what do you remember?'], steps: [{ tools: [{ name: 'recall', args: { query: 'a' } }] }], expect: { endsInWords: true } });
    expect(incidentToScenario((await incs().get(r.id))!).id).toBe(`replay-${r.id}`);
    expect(await run('status', r.id, 'investigating')).toBe(0);
    expect((await incs().get(r.id))!.status).toBe('investigating');
    expect(await run('export')).toBe(0);
    expect(await runIncidentsCli(['show', r.id, '--workspace', B.wsId], w.app.db, () => undefined)).toBe(1); // another workspace: not found
    expect(await runIncidentsCli(['list'], w.app.db, () => undefined)).toBe(2); // --workspace is required
  });
});

describe('model routing', () => {
  const job = (status: Job['status']) => ({ status } as Job);
  it('simple and confirmation turns are fast; planning turns and blocked jobs are planner turns', () => {
    expect(chooseTier({ message: 'how is it going?' })).toBe('fast');
    expect(chooseTier({ message: 'yes' })).toBe('fast');
    expect(chooseTier({ message: 'yes, go ahead and start the agent now please', confirmed: true })).toBe('fast');
    expect(chooseTier({ message: 'create an agent that follows up with everyone who has not replied' })).toBe('planner');
    expect(chooseTier({ message: 'okay', openJobs: [job('blocked')] })).toBe('planner');
  });
  it('the planner model is the same model until ASSISTANT_PLANNER_MODEL is set', async () => {
    const base = { ASSISTANT_PROVIDER: 'mock' };
    const a = await resolveModelAsync(base, { planner: true });
    expect(a.ok && a.value.modelName).toBe('mock');
    const env = { GEMINI_API_KEY: 'k'.repeat(39), ASSISTANT_MODEL: 'fast-model' };
    expect((await resolveModelAsync(env, { planner: true }) as any).value.modelName).toBe('fast-model');
    expect((await resolveModelAsync({ ...env, ASSISTANT_PLANNER_MODEL: 'big-model' }, { planner: true }) as any).value.modelName).toBe('big-model');
    expect((await resolveModelAsync({ ...env, ASSISTANT_PLANNER_MODEL: 'big-model' }) as any).value.modelName).toBe('fast-model');
  });
});

describe('tables are tenant tables', () => {
  it('assistant_jobs and assistant_incidents cannot be queried unscoped', async () => {
    const s = scoped(w.app.db, A.wsId);
    await expect(s.query('SELECT * FROM assistant_jobs')).rejects.toThrow(/unscoped/);
    await expect(s.query('SELECT * FROM assistant_incidents')).rejects.toThrow(/unscoped/);
  });
});
