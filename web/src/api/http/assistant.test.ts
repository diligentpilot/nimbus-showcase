import { describe, expect, it } from 'vitest';
import type { StreamChunk } from '../chat-types';
import { createTransport } from './transport';
import { failureChunks, mapPending, mapThread, messageForRequest, sseData, streamAssistant, toChunk } from './assistant';
import { ApiError } from './errors';

const enc = new TextEncoder();
const bodyOf = (parts: (string | Uint8Array)[]) => new ReadableStream<Uint8Array>({ start(c) { parts.forEach((p) => c.enqueue(typeof p === 'string' ? enc.encode(p) : p)); c.close(); } });
const collect = async <T,>(it: AsyncIterable<T>) => { const o: T[] = []; for await (const x of it) o.push(x); return o; };

describe('sseData', () => {
  it('joins frames split across chunks, even inside a multi-byte character, and skips comments', async () => {
    const bytes = enc.encode('data: {"t":"é"}\n\n');
    const out = await collect(sseData(bodyOf([': ping\n\n', bytes.slice(0, 10), bytes.slice(10), 'data: a\r\ndata: b\r\n\r\n', 'data: tail'])));
    expect(out).toEqual(['{"t":"é"}', 'a\nb', 'tail']);
  });
  it('handles a null body', async () => { expect(await collect(sseData(null))).toEqual([]); });
});

describe('toChunk', () => {
  it('maps text, tool and finish chunks and ignores unknown ones', () => {
    expect(toChunk({ type: 'text-delta', id: 't', delta: 'Hi' })).toEqual({ type: 'text-delta', id: 't', delta: 'Hi' });
    expect(toChunk({ type: 'tool-input-available', toolCallId: 'c', toolName: 'list_leads', label: 'List leads', access: 'read' })).toMatchObject({ toolName: 'list_leads', access: 'read' });
    expect(toChunk({ type: 'finish' })).toEqual({ type: 'finish' });
    expect(toChunk({ type: 'start-step' })).toBeNull();
    expect(toChunk(null)).toBeNull();
  });
  it('turns the backend tool approval into the tool card variant', () => {
    const c = toChunk({ type: 'tool-input-available', toolCallId: 'tc1', toolName: 'request_approval', label: 'x', access: 'write', input: { title: 'Start outreach to 12 people', why: 'Needs your approval (outbound).', channel: 'email' } }) as Extract<StreamChunk, { type: 'tool-input-available' }>;
    expect(c.input).toMatchObject({ kind: 'tool', approvalId: 'tc1', title: 'Start outreach to 12 people', risk: 'outbound', status: 'pending' });
  });
  it('keeps the new agent blocks and degrades unknown block types to a notice', () => {
    expect(toChunk({ type: 'data-plan_card', id: 'p', data: { planId: 'd1', name: 'N', steps: [], stopWhen: [], missing: ['people'] } })).toMatchObject({ type: 'data-plan_card', data: { v: 1, missing: ['people'] } });
    expect(toChunk({ type: 'data-test_run_preview', id: 'r', data: { runId: 'r', agentName: 'A', people: [], totalPeople: 0, messages: [{ to: 'x', channel: 'email', text: 't', held: true }] } })).toMatchObject({ type: 'data-test_run_preview' });
    expect(toChunk({ type: 'data-hologram', id: 'h', data: { a: 1 } })).toMatchObject({ type: 'data-notice', data: { level: 'info', title: 'Hologram' } });
  });
});

describe('messageForRequest', () => {
  const user = (text: string) => ({ id: 'u', role: 'user' as const, createdAt: '', parts: [{ type: 'text' as const, text }] });
  it('uses the last user text, form answers and card taps', () => {
    expect(messageForRequest({ threadId: 't', trigger: 'submit', messages: [user('a'), user('b')] })).toBe('b');
    expect(messageForRequest({ threadId: 't', trigger: 'submit', messages: [], formResponse: { formId: 'f', values: { leads: 'existing', x: 'y' } } })).toBe('leads: existing\nx: y');
    expect(messageForRequest({ threadId: 't', trigger: 'submit', messages: [], formResponse: { formId: 'f', values: { whatsapp: 'Later' } } })).toBe('later');
    expect(messageForRequest({ threadId: 't', trigger: 'submit', messages: [], action: { type: 'approve_plan', id: 'p' } })).toBe('Looks right, create it');
    expect(messageForRequest({ threadId: 't', trigger: 'submit', messages: [], action: { type: 'start_agent', id: 'r' } })).toBe('Start it');
  });
});

const req = { threadId: 't', trigger: 'submit' as const, messages: [{ id: 'u', role: 'user' as const, createdAt: '', parts: [{ type: 'text' as const, text: 'hi' }] }] };
const streamWith = (fetchImpl: typeof fetch, signal = new AbortController().signal) => { const http = createTransport({ fetch: fetchImpl }); return collect(streamAssistant(http, '/workspaces/w/assistant/stream', req, signal)); };

describe('streamAssistant', () => {
  it('yields chunks until finish', async () => {
    const out = await streamWith(async () => new Response(bodyOf(['data: {"type":"start","messageId":"m"}\n\ndata: {"type":"text-delta","id":"t","delta":"Hi"}\n\ndata: not json\n\ndata: {"type":"finish"}\n\ndata: [DONE]\n\n'])));
    expect(out.map((c) => c.type)).toEqual(['start', 'text-delta', 'finish']);
  });
  it('reports a dropped connection', async () => {
    const out = await streamWith(async () => new Response(bodyOf(['data: {"type":"start","messageId":"m"}\n\n'])));
    expect(out.map((c) => c.type)).toEqual(['start', 'error']);
  });
  it('shows plain notices for not configured, rate limit and read-only roles', async () => {
    const res = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
    expect(await streamWith(res(503, { error: 'assistant_not_configured' }))).toMatchObject([{ type: 'data-notice', data: { title: 'Nimbus is not switched on yet' } }, { type: 'finish' }]);
    expect(await streamWith(res(429, {}))).toMatchObject([{ type: 'data-notice', data: { title: 'Slow down a little' } }, { type: 'finish' }]);
    expect(await streamWith(res(403, { error: 'forbidden' }))).toMatchObject([{ type: 'data-notice', data: { level: 'error' } }, { type: 'finish' }]);
    expect(failureChunks(new Error('x'))[0]).toMatchObject({ type: 'error' });
  });
  it('stops quietly when aborted', async () => {
    const ctl = new AbortController();
    const f: typeof fetch = async (_u, init) => { ctl.abort(); throw Object.assign(new Error('aborted'), { name: 'AbortError', signal: init?.signal }); };
    expect(await streamWith(f, ctl.signal)).toEqual([]);
  });
  it('retries once with a fresh csrf token', async () => {
    let n = 0;
    const f: typeof fetch = async () => (++n === 1 ? new Response(JSON.stringify({ error: 'csrf' }), { status: 403 }) : new Response(bodyOf(['data: {"type":"finish"}\n\n'])));
    const http = createTransport({ fetch: f, refresh: async () => { /* new token */ } } as never);
    const out = await collect(streamAssistant(http, '/x', req, new AbortController().signal));
    expect(out.map((c) => c.type)).toContain('finish');
  });
  it('refuses to send nothing', async () => {
    const http = createTransport({ fetch: async () => new Response('') });
    expect(await collect(streamAssistant(http, '/x', { ...req, messages: [] }, new AbortController().signal))).toMatchObject([{ type: 'error' }]);
  });
});

describe('mapThread and mapPending', () => {
  it('returns null without a conversation and maps tool rows, text, blocks and approval states', () => {
    expect(mapThread({ conversationId: null })).toBeNull();
    const t = mapThread({ conversationId: 'c', messages: [
      { id: 'm1', role: 'user', content: 'create an agent', createdAt: '2026-11-25T10:00:00Z' },
      { id: 'm2', role: 'assistant', content: 'Here is the plan', createdAt: '2026-11-25T10:00:05Z', toolCalls: [
        { toolCallId: 'a', name: 'propose_agent', risk: 'read', ok: true, summary: 'Plan shown' },
        { toolCallId: 'b', name: 'create_agent', risk: 'write-internal', summary: 'Save the agent', approval: { state: 'pending' } },
        { toolCallId: 'c', name: 'create_agent', approval: { state: 'rejected' }, summary: 's' },
        { toolCallId: 'd', name: 'start_agent', approval: { state: 'expired' } },
      ], blocks: [{ type: 'plan_card', data: { planId: 'd1', name: 'N', steps: [], stopWhen: [] } }, { type: 'mystery', data: {} }] },
    ] })!;
    expect(t.id).toBe('c');
    const parts = t.messages[1]!.parts;
    expect(parts.map((p) => p.type)).toEqual(['tool', 'tool', 'tool', 'tool', 'text', 'data-plan_card', 'data-notice']);
    expect(parts[1]).toMatchObject({ state: 'approval-requested', approvalId: 'b' });
    expect(parts[2]).toMatchObject({ state: 'denied' });
    expect(parts[3]).toMatchObject({ state: 'error' });
  });
  it('maps pending rows and skips ones without an id', () => {
    const rows = mapPending([{ id: '', kind: 'tool' }, { id: 'x', kind: 'tool', summary: 'Do it', tool: 't', risk: 'irreversible', expiresAt: 'later' }, { id: '5', kind: 'message', channel: 'call', leadName: 'A', body: 'b' }]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ kind: 'tool', risk: 'irreversible', expiresAt: 'later' });
    expect(rows[1]).toMatchObject({ kind: 'message', channel: 'call', contactName: 'A' });
  });
  it('ApiError is exported for plain failures', () => { expect(new ApiError(500, 'x', 'y').status).toBe(500); });
});

describe('work that carries on (unit 13)', () => {
  it('reads the continuing marker and the working flag', () => {
    expect(toChunk({ type: 'continuing' })).toEqual({ type: 'continuing' });
    expect(mapThread({ conversationId: 'c', messages: [], working: true })).toMatchObject({ working: true });
    expect(mapThread({ conversationId: 'c', messages: [] })).toMatchObject({ working: false });
  });
});
