import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { buildWorld, type Tenant, type World } from '../helpers-isolation.js';
import { call, demoTools, resolved, scripted, step, text } from './helpers.js';
import type { ModelResolution } from '../../src/assistant/engine/provider.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let w: World; let A: Tenant; let B: Tenant;
let model: ReturnType<typeof scripted> = scripted([step(text('Hello from the model'))]);
const demo = demoTools();
const rm = (): ModelResolution => ({ ok: true, value: resolved(model) });
const URL_A = () => `/api/v1/workspaces/${A.wsId}/assistant/stream`;

beforeAll(async () => {
  w = await buildWorld({ app: { assistant: { tools: () => demo.tools, resolveModel: rm } } });
  A = w.A; B = w.B;
});
afterAll(async () => { await w?.close(); });

/** Reads the whole SSE body into parsed chunks. */
async function sse(res: Response) {
  const body = await res.text();
  const frames = body.split('\n\n').filter(Boolean).map((f) => f.replace(/^data: /, ''));
  return { body, chunks: frames.filter((f) => f !== '[DONE]').map((f) => JSON.parse(f) as any), done: frames.at(-1) === '[DONE]' };
}

describe('POST /api/v1/workspaces/:id/assistant/stream', () => {
  it('streams SSE for a member: web chunk vocabulary, finish, [DONE]', async () => {
    model = scripted([step(text('Hello from the model'))]);
    const r = await w.call('POST', URL_A(), A.users.member, { message: 'hi' });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/event-stream');
    expect(r.headers.get('cache-control')).toContain('no-store');
    const s = await sse(r);
    expect(s.chunks.map((c) => c.type)).toEqual(['start', 'text-start', 'text-delta', 'text-end', 'finish']); // INTENTIONALLY CHANGED (unit 6.11): claim grounding releases text one finished sentence at a time
    expect(s.chunks.filter((c) => c.type === 'text-delta').map((c) => c.delta).join('')).toBe('Hello from the model');
    expect(s.done).toBe(true);
  });

  it('accepts the web ChatRequest shape (messages[]) and passes earlier turns as history', async () => {
    model = scripted([step(text('ok'))]);
    const r = await w.call('POST', URL_A(), A.users.owner, {
      threadId: 'th1', trigger: 'submit',
      messages: [
        { id: '1', role: 'user', parts: [{ type: 'text', text: 'first question' }], createdAt: 'x' },
        { id: '2', role: 'assistant', parts: [{ type: 'text', text: 'first answer' }], createdAt: 'x' },
        { id: '3', role: 'user', parts: [{ type: 'text', text: 'second question' }], createdAt: 'x' },
      ],
    });
    expect(r.status).toBe(200);
    await sse(r);
    const prompt = JSON.stringify(model.doStreamCalls[0]!.prompt);
    expect(prompt).toContain('first question'); expect(prompt).toContain('first answer'); expect(prompt).toContain('second question');
  });

  it('runs a tool in the caller\'s workspace; an outbound tool parks and only a later human decision runs it', async () => {
    demo.seen.sent.length = 0; demo.seen.workspaces.length = 0;
    model = scripted([step([call('c1', 'find_leads', { q: 'a' })], 'tool-calls'), step([call('c9', 'send_message', { to: 'Asha', text: 'Hi' })], 'tool-calls')]);
    const r = await w.call('POST', URL_A(), A.users.member, { threadId: 'th-approve', message: 'tell Asha hi' });
    const s = await sse(r);
    expect(demo.seen.workspaces).toEqual([A.wsId]);
    expect(demo.seen.sent).toEqual([]);
    expect(s.chunks.map((c) => c.type).filter((t) => t !== 'text-delta')).toEqual(['start', 'tool-input-available', 'tool-output-available', 'tool-input-available', 'tool-approval-request', 'text-start', 'text-end', 'finish']); // a parked turn still ends in words
    expect(s.chunks[4]).toEqual({ type: 'tool-approval-request', toolCallId: 'c9', approvalId: 'c9' });

    // another tenant's member cannot resolve it (route 404s) and neither can anyone replay with a different workspace
    const bTry = await w.call('POST', `/api/v1/workspaces/${B.wsId}/assistant/stream`, B.users.member, { threadId: 'th-approve', approvals: [{ approvalId: 'c9', decision: 'approve' }] });
    expect(bTry.status).toBe(200); // B's own workspace: allowed to call, but nothing of A's is there
    expect((await sse(bTry)).chunks.find((c) => c.type === 'tool-output-error')).toBeTruthy();
    expect(demo.seen.sent).toEqual([]);

    const ok = await w.call('POST', URL_A(), A.users.member, { threadId: 'th-approve', approvals: [{ approvalId: 'c9', decision: 'approve' }] });
    const s2 = await sse(ok);
    expect(s2.chunks.find((c) => c.type === 'tool-output-available')).toMatchObject({ toolCallId: 'c9' });
    expect(demo.seen.sent).toEqual([{ to: 'Asha', text: 'Hi', ws: A.wsId }]);
  });

  it('401 without a session, 404 for a non-member (no existence leak), 403 for a viewer, 403 without CSRF', async () => {
    model = scripted([step(text('x'))]);
    const calls0 = model.doStreamCalls.length;
    expect((await w.call('POST', URL_A(), null, { message: 'hi' })).status).toBe(401);
    const nonMember = await w.call('POST', URL_A(), B.users.owner, { message: 'hi' });
    expect(nonMember.status).toBe(404);
    expect(await nonMember.json()).toEqual({ error: 'not_found' });
    expect((await w.call('POST', URL_A(), A.users.viewer, { message: 'hi' })).status).toBe(403);
    expect((await w.call('POST', URL_A(), { h: { cookie: A.users.member.h.cookie! } }, { message: 'hi' })).status).toBe(403);
    expect((await w.call('POST', URL_A(), { bearer: A.keys.viewer }, { message: 'hi' })).status).toBe(403);
    expect((await w.call('POST', `/api/v1/workspaces/${B.wsId}/assistant/stream`, { bearer: A.keys.admin }, { message: 'hi' })).status).toBe(404);
    expect(model.doStreamCalls.length).toBe(calls0); // none of those reached the model
  });

  it('an API key with member+ role may stream', async () => {
    model = scripted([step(text('k'))]);
    const r = await w.call('POST', URL_A(), { bearer: A.keys.admin }, { message: 'hi' });
    expect(r.status).toBe(200);
    expect((await sse(r)).done).toBe(true);
  });

  it('rejects other methods, unknown sub-paths, empty and non-JSON bodies', async () => {
    expect((await w.call('GET', URL_A(), A.users.member)).status).toBe(405);
    expect((await w.call('POST', `/api/v1/workspaces/${A.wsId}/assistant/other`, A.users.member, { message: 'x' })).status).toBe(404);
    expect((await w.call('POST', URL_A(), A.users.member, {})).status).toBe(400);
    expect((await w.call('POST', URL_A(), A.users.member, { message: '   ' })).status).toBe(400);
    expect((await w.call('POST', URL_A(), A.users.member, { message: 'x'.repeat(9000) })).status).toBe(400);
    const r = await w.call('POST', URL_A(), { h: { ...A.users.member.h, 'content-type': 'text/plain' } }, 'hello' as any);
    expect(r.status).toBe(415);
  });

  it('aborts the model call when the client disconnects', async () => {
    let seen: AbortSignal | undefined;
    model = scripted([step(text('one two three four five six seven eight nine ten eleven twelve'))], { chunkDelayInMs: 40 });
    const orig = model.doStream;
    model.doStream = async (o) => { seen = o.abortSignal; return orig(o); };
    const ac = new AbortController();
    const r = await fetch(`${w.base}${URL_A()}`, { method: 'POST', headers: { 'content-type': 'application/json', ...A.users.member.h }, body: JSON.stringify({ message: 'talk' }), signal: ac.signal });
    const reader = r.body!.getReader();
    await reader.read(); // first bytes arrived
    ac.abort();
    await reader.read().catch(() => undefined);
    for (let i = 0; i < 50 && !seen?.aborted; i++) await new Promise((x) => setTimeout(x, 20));
    expect(seen?.aborted).toBe(true);
  });

  it('rate limits per user (the 21st turn in a minute answers 429), not per workspace', async () => {
    model = scripted([step(text('k'))]);
    let last = 200;
    for (let i = 0; i < 21; i++) { const r = await w.call('POST', URL_A(), A.users.admin, { message: 'hi' }); last = r.status; await r.text(); }
    expect(last).toBe(429);
    const other = await w.call('POST', URL_A(), A.users.owner, { message: 'hi' });
    expect(other.status).toBe(200);
    await other.text();
  });
});

describe('not configured', () => {
  it('answers 503 and never starts a stream when no provider is configured', async () => {
    const w2 = await buildWorld({ app: { assistant: { tools: () => demo.tools } } }); // real provider selection, empty env
    try {
      const r = await w2.call('POST', `/api/v1/workspaces/${w2.A.wsId}/assistant/stream`, w2.A.users.member, { message: 'hi' });
      expect(r.status).toBe(503);
      expect(r.headers.get('content-type')).toContain('application/json');
      expect(await r.json()).toMatchObject({ error: 'assistant_not_configured' });
      // viewers still get 403 first, strangers 404: configuration state is not an oracle
      expect((await w2.call('POST', `/api/v1/workspaces/${w2.A.wsId}/assistant/stream`, w2.A.users.viewer, { message: 'hi' })).status).toBe(403);
    } finally { await w2.close(); }
  });

  it('ASSISTANT_PROVIDER=mock streams an echo through the real route', async () => {
    const w3 = await buildWorld({ env: { ASSISTANT_PROVIDER: 'mock' } });
    try {
      const r = await w3.call('POST', `/api/v1/workspaces/${w3.A.wsId}/assistant/stream`, w3.A.users.member, { message: 'ping' });
      const s = await sse(r);
      expect(s.chunks.filter((c) => c.type === 'text-delta').map((c) => c.delta).join('')).toBe('You said: ping');
    } finally { await w3.close(); }
  });
});
