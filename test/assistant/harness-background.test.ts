/** Unit 13: a job that runs out of steps carries on in the background. Real chat route and tools, a scripted model, no network. */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { buildWorld, type Tenant, type World } from '../helpers-isolation.js';
import { call, resolved, step, text, type Chunk } from './helpers.js';
import { scoped } from '../../src/tenancy/scope.js';
import type { ModelResolution } from '../../src/assistant/engine/provider.js';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

const MARK = 'you ran out of steps';
let w: World; let A: Tenant; let B: Tenant;
let script: (background: boolean, n: number) => Chunk[] = () => step(text('ok'));
let n = 0;
let gate: Promise<void> | null = null;
const prompts: string[] = [];
const model = new MockLanguageModelV4({
  provider: 'mock', modelId: 'gemini-test',
  doStream: async (o) => {
    const prompt = JSON.stringify(o.prompt);
    prompts.push(prompt);
    const background = prompt.includes(MARK);
    if (background && gate) await Promise.race([gate, new Promise((_r, reject) => o.abortSignal?.addEventListener('abort', () => reject(new Error('aborted'))))]);
    return { stream: simulateReadableStream({ chunks: script(background, n++) as any }) };
  },
});
const rm = (): ModelResolution => ({ ok: true, value: resolved(model) });
/** A step that only reads, with new arguments every time so nothing counts as a repeat. */
const busy = (i: number) => step([call(`s${i}`, 'search_leads', { q: `person ${i}` })], 'tool-calls');
const forever = (_bg: boolean, i: number) => busy(i);
const thenDone = (bg: boolean, i: number) => (bg ? step(text('All done, I finished the rest.')) : busy(i));

beforeAll(async () => {
  w = await buildWorld({ sending: 'free', app: { assistant: { resolveModel: rm } } });
  A = w.A; B = w.B;
});
afterAll(async () => { await w?.close(); });
beforeEach(async () => { n = 0; gate = null; prompts.length = 0; await w.app.settled(); });

async function say(t: Tenant, message: string, who = t.users.owner) {
  const r = await w.call('POST', `/api/v1/workspaces/${t.wsId}/assistant/stream`, who, { message });
  expect(r.status).toBe(200);
  return (await r.text()).split('\n\n').filter((f) => f.startsWith('data: {')).map((f) => JSON.parse(f.slice(6)) as any);
}
const thread = async (t: Tenant, who = t.users.owner) => (await (await w.call('GET', `/api/v1/workspaces/${t.wsId}/assistant/thread`, who)).json()) as any;
const rows = (t: Tenant) => scoped(w.app.db, t.wsId).query<any>(`SELECT * FROM assistant_continuations WHERE workspace_id=$WS`);
const words = (chunks: any[]) => chunks.filter((c) => c.type === 'text-delta').map((c) => c.delta).join('');
const until = async (f: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } throw new Error('timed out'); };

describe('work continues after the chat turn', () => {
  it('finishes in the background and posts the answer to the thread', async () => {
    script = thenDone;
    const chunks = await say(A, 'check everyone for me');
    expect(words(chunks)).toContain('still working');
    expect(words(chunks)).not.toContain('Reply "continue"');
    expect(chunks.some((c) => c.type === 'continuing')).toBe(true);
    await w.app.settled();
    const t = await thread(A);
    expect(t.messages.at(-1).content).toContain('All done, I finished the rest.');
    expect(t.working).toBe(false);
    expect(await rows(A)).toEqual([]);
    expect(prompts.find((p) => p.includes(MARK))).toContain('check everyone for me');
  });

  it('stops after a few rounds and says so', async () => {
    script = forever;
    await say(A, 'check everyone again');
    await w.app.settled();
    expect(prompts.length).toBeLessThanOrEqual(5 + 3 * 8 + 1);
    expect((await thread(A)).messages.at(-1).content).toContain('continue');
    expect(await rows(A)).toEqual([]);
  });

  it('stops where the owner must decide, and decides nothing itself', async () => {
    script = (bg, i) => (bg ? step([call('ap1', 'set_replies', { enabled: true })], 'tool-calls') : busy(i));
    await say(B, 'set everything up');
    await w.app.settled();
    const t = await thread(B);
    expect(t.approvals.map((a: any) => a.id)).toContain('ap1');
    expect(t.working).toBe(false);
    expect((await scoped(w.app.db, B.wsId).query(`SELECT 1 FROM reply_settings WHERE workspace_id=$WS`)).length).toBe(0);
    await w.call('POST', `/api/v1/workspaces/${B.wsId}/assistant/approvals/ap1/decision`, B.users.owner, { decision: 'deny' });
  });

  it('is dropped when the owner writes something new', async () => {
    let release!: () => void;
    gate = new Promise((r) => { release = r; });
    script = thenDone;
    await say(A, 'check everyone once more');
    await until(() => prompts.some((p) => p.includes(MARK)));
    expect((await thread(A)).working).toBe(true);
    const calls = prompts.length;
    script = () => step(text('Stopped, doing the new thing.'));
    await say(A, 'never mind');
    release();
    await w.app.settled();
    const t = await thread(A);
    expect(t.messages.at(-1).content).toContain('doing the new thing');
    expect(prompts.length).toBe(calls + 1);
    expect(t.working).toBe(false);
  });

  it('does not carry on for someone who has since lost access', async () => {
    let release!: () => void;
    gate = new Promise((r) => { release = r; });
    script = forever;
    await say(B, 'check everyone', B.users.member);
    await until(() => prompts.some((p) => p.includes(MARK)));
    await w.app.db.query(`DELETE FROM memberships WHERE workspace_id=$1 AND user_id=$2`, [B.wsId, B.users.member.id]);
    const calls = prompts.length;
    release();
    await w.app.settled();
    expect(prompts.length).toBeLessThanOrEqual(calls + 8);
    expect(await rows(B)).toEqual([]);
  });

  it('after a restart, says it stopped instead of running the work again; other businesses are untouched', async () => {
    const before = (await thread(B)).messages.length;
    const db = scoped(w.app.db, A.wsId);
    const conv = (await thread(A)).conversationId;
    await db.query(`INSERT INTO assistant_continuations (workspace_id, conversation_id, user_id, request, status, run_id, rounds_left, updated_at) VALUES ($WS,$1,$2,'old work','running','gone',2,'2020-01-01')`, [conv, A.users.owner.id]);
    await w.app.assistantContinuations();
    expect((await thread(A)).messages.at(-1).content).toContain('stopped partway');
    expect(await rows(A)).toEqual([]);
    expect(prompts).toEqual([]);
    expect((await thread(B)).messages.length).toBe(before);
  });
});
