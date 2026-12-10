import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { resolveModel } from '../../src/assistant/engine/provider.js';
import { runAssistantTurn } from '../../src/assistant/engine/turn.js';
import { SSE_DONE, sseFrame, toStreamChunks, type StreamChunk } from '../../src/assistant/wire/stream.js';
import { mkBlock } from '../../src/assistant/blocks.js';
import type { AssistantEvent } from '../../src/assistant/types.js';
import { call, collect, demoTools, makeCtx, scripted, step, text } from './helpers.js';

async function chunks(events: AssistantEvent[]): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const c of toStreamChunks((async function* () { yield* events; })())) out.push(c);
  return out;
}

/** The web's StreamChunk union, read from its source so this test fails if the web contract moves. */
const webChunkTypes = () => {
  const src = readFileSync('web/src/api/chat-types.ts', 'utf8');
  const block = src.slice(src.indexOf('export type StreamChunk'), src.indexOf('export interface ChatRequest'));
  return new Set([...block.matchAll(/type: '([a-z-]+)'/g)].map((m) => m[1]!).concat(['data-notice', 'data-lead_table', 'data-chart', 'data-call_transcript', 'data-plan_card', 'data-approval_card']));
};
const webBlockTypes = () => {
  const m = /export type BlockType = ([^;]+);/.exec(readFileSync('web/src/api/chat-types.ts', 'utf8'))![1]!;
  return new Set([...m.matchAll(/'([a-z_]+)'/g)].map((x) => x[1]!));
};

describe('provider selection', () => {
  it('is not configured without a key, and mock must be asked for', () => {
    expect(resolveModel({})).toMatchObject({ ok: false, reason: 'not_configured' });
    expect(resolveModel({ ASSISTANT_PROVIDER: 'gemini' })).toMatchObject({ ok: false, reason: 'not_configured' });
    expect(resolveModel({ ASSISTANT_PROVIDER: 'nope' })).toMatchObject({ ok: false, reason: 'unknown_provider' });
    expect(resolveModel({ ASSISTANT_PROVIDER: 'mock' })).toMatchObject({ ok: true, value: { provider: 'mock' } });
  });
  it('defaults to gemini when a key is present; model name comes from config with a default', () => {
    const d = resolveModel({ GEMINI_API_KEY: 'k' });
    expect(d).toMatchObject({ ok: true, value: { provider: 'gemini', modelName: 'gemini-flash-latest' } });
    expect((d as any).value.model).toMatchObject({ provider: 'google.generative-ai', modelId: 'gemini-flash-latest' });
    expect(resolveModel({ GEMINI_API_KEY: 'k', GEMINI_MODEL: 'gemini-x' })).toMatchObject({ value: { modelName: 'gemini-x' } });
    expect(resolveModel({ GEMINI_API_KEY: 'k', GEMINI_MODEL: 'gemini-x', GEMINI_MODEL_ASSISTANT: 'gemini-y' })).toMatchObject({ value: { modelName: 'gemini-y' } });
    expect(resolveModel({ GEMINI_API_KEY: 'k', ASSISTANT_MODEL: 'gemini-z', GEMINI_MODEL_ASSISTANT: 'gemini-y' })).toMatchObject({ value: { modelName: 'gemini-z' } });
  });
  it('the mock provider streams an echo without any network', async () => {
    const r = resolveModel({ ASSISTANT_PROVIDER: 'mock' });
    if (!r.ok) throw new Error('mock not ok');
    const { ctx } = makeCtx(r.value.model, { model: r.value });
    const es = await collect(runAssistantTurn({ message: 'hello world' }, ctx));
    expect(es.filter((e) => e.type === 'text_delta').map((e: any) => e.text).join('')).toBe('You said: hello world');
  });
});

describe('wire format', () => {
  it('text turn: start, one text block, finish', async () => {
    const { ctx } = makeCtx(scripted([step(text('Hello there'))]));
    const cs = await chunks(await collect(runAssistantTurn({ message: 'hi' }, ctx)));
    expect(cs.map((c) => c.type)).toEqual(['start', 'text-start', 'text-delta', 'text-delta', 'text-end', 'finish']);
    const ts = cs[1] as any;
    expect(cs[2]).toMatchObject({ id: ts.id, delta: 'Hello ' });
    expect(cs[4]).toEqual({ type: 'text-end', id: ts.id });
    expect(cs[0]).toMatchObject({ messageId: expect.stringMatching(/^msg_/) });
  });

  it('tool turn: input then output, text split around the tool call, read tool access', async () => {
    const { tools } = demoTools();
    const { ctx } = makeCtx(scripted([step([...text('Let me look.'), call('c1', 'find_leads', { q: 'asha' })], 'tool-calls'), step(text('Found one'))]), { tools });
    const cs = await chunks(await collect(runAssistantTurn({ message: 'find' }, ctx)));
    expect(cs.map((c) => c.type)).toEqual(['start', 'text-start', 'text-delta', 'text-delta', 'text-delta', 'text-end', 'tool-input-available', 'tool-output-available', 'text-start', 'text-delta', 'text-delta', 'text-end', 'finish']);
    expect(cs[6]).toEqual({ type: 'tool-input-available', toolCallId: 'c1', toolName: 'find_leads', label: 'Find leads', access: 'read', input: { q: 'asha' } });
    expect(cs[7]).toEqual({ type: 'tool-output-available', toolCallId: 'c1', output: '1 found' });
    expect((cs[1] as any).id).not.toBe((cs[8] as any).id);
  });

  it('approval turn: card input + tool-approval-request keyed by the tool call id, then finish', async () => {
    const { tools } = demoTools();
    const { ctx } = makeCtx(scripted([step([call('c9', 'send_message', { to: 'Asha', text: 'Hi' })], 'tool-calls')]), { tools });
    const cs = await chunks(await collect(runAssistantTurn({ message: 'tell Asha' }, ctx)));
    expect(cs.map((c) => c.type)).toEqual(['start', 'tool-input-available', 'tool-approval-request', 'text-start', ...Array(cs.filter((c) => c.type === 'text-delta').length).fill('text-delta'), 'text-end', 'finish']); // unit 6.6: a parked turn still ends in words
    expect(cs[1]).toMatchObject({ toolCallId: 'c9', toolName: 'request_approval', access: 'write', input: { v: 1, approvalId: 'c9', title: 'Send "Hi" to Asha', recipient: 'Asha', status: 'pending', body: expect.any(String), channel: 'email' } });
    expect(cs[2]).toEqual({ type: 'tool-approval-request', toolCallId: 'c9', approvalId: 'c9' });
  });

  it('errors and budget refusals become error + finish', async () => {
    const cs = await chunks([{ type: 'start', conversationId: 'c', messageId: 'm' }, { type: 'error', code: 'budget', message: 'Paused for today.', retryable: false }, { type: 'finish', reason: 'budget', steps: 0 }]);
    expect(cs).toEqual([{ type: 'start', messageId: 'm' }, { type: 'error', errorText: 'Paused for today.' }, { type: 'finish' }]);
  });

  it('always ends with exactly one finish, even if the event stream just stops', async () => {
    const cs = await chunks([{ type: 'start', conversationId: 'c', messageId: 'm' }, { type: 'text_delta', text: 'x' }]);
    expect(cs.map((c) => c.type)).toEqual(['start', 'text-start', 'text-delta', 'text-end', 'finish']);
  });

  it('blocks map onto the web data-* parts and degrade to a notice when the web has no card', async () => {
    const blocks = [
      mkBlock('notice', { level: 'info', text: 'hi' }),
      mkBlock('lead_table', { rows: [{ leadId: 'l1', name: 'Asha', status: 'replied', company: 'Co' }], total: 1 }),
      mkBlock('chart', { kind: 'bar', title: 'T', points: [{ label: 'a', value: 1 }] }),
      mkBlock('call_transcript', { leadId: 'l1', leadName: 'Asha', answered: true, durationSec: 5, lines: [{ who: 'ai', text: 'Hello' }] }),
      mkBlock('campaign_plan', { title: 'Plan', audience: { count: 3, description: 'leads' }, steps: [{ day: 0, channel: 'email', intent: 'Intro' }], safeguards: ['stop on reply'], needsApproval: true }),
      mkBlock('workflow_preview', { title: 'W', trigger: 't', steps: [{ id: 's', label: 'L', kind: 'message' }] }),
    ];
    const cs = await chunks(blocks.map((block) => ({ type: 'block', block }) as AssistantEvent));
    const data = cs.filter((c) => c.type.startsWith('data-'));
    expect(data.map((c) => c.type)).toEqual(['data-notice', 'data-lead_table', 'data-chart', 'data-call_transcript', 'data-plan_card', 'data-workflow_preview']);
    expect((data[1] as any).data.rows[0]).toEqual({ id: 'l1', name: 'Asha', company: 'Co', status: 'replied' });
    expect((data[3] as any).data).toMatchObject({ contactName: 'Asha', lines: [{ who: 'agent', text: 'Hello' }] });
    expect((data[4] as any).data).toMatchObject({ name: 'Plan', steps: [{ id: 's1', text: 'Intro', channel: 'email' }], stopWhen: ['stop on reply'], status: 'draft' });
    const known = webBlockTypes();
    for (const c of data) expect(known.has(c.type.slice(5)), c.type).toBe(true);
  });

  it('every chunk type we emit exists in the web StreamChunk union', async () => {
    const { tools } = demoTools();
    const known = webChunkTypes();
    for (const s of [
      scripted([step(text('a'))]),
      scripted([step([call('c1', 'find_leads', { q: 'x' })], 'tool-calls'), step(text('b'))]),
      scripted([step([call('c2', 'send_message', { to: 'A', text: 'x' })], 'tool-calls')]),
    ]) {
      const { ctx } = makeCtx(s, { tools });
      for (const c of await chunks(await collect(runAssistantTurn({ message: 'go' }, ctx)))) expect(known.has(c.type), c.type).toBe(true);
    }
  });

  it('frames as SSE data lines ending with [DONE]', () => {
    expect(sseFrame({ type: 'finish' })).toBe('data: {"type":"finish"}\n\n');
    expect(SSE_DONE).toBe('data: [DONE]\n\n');
  });
});
