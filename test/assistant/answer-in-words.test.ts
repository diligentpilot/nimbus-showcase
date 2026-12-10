import { describe, it, expect, vi } from 'vitest';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { runAssistantTurn, deterministicSummary } from '../../src/assistant/engine/turn.js';
import { geminiProviderOptions, thinkingLevelOf } from '../../src/assistant/engine/provider.js';
import { call, collect, demoTools, finish, finishOf, makeCtx, resolved, scripted, step, text } from './helpers.js';

const said = (es: any[]) => es.filter((e) => e.type === 'text_delta').map((e) => e.text).join('');
const toolStep = () => step([call('c1', 'find_leads', { q: 'a' })], 'tool-calls');
const emptyStep = () => step([], 'stop');

describe('always answer in words', () => {
  it('tool call then empty text: one more call WITHOUT tools, with the results in context, and its words are the answer', async () => {
    const { tools } = demoTools();
    const m = scripted([toolStep(), emptyStep(), step(text('I found one lead called Asha. Want me to draft a message?'))]);
    const { ctx } = makeCtx(m, { tools });
    const es = await collect(runAssistantTurn({ message: 'find asha' }, ctx));
    expect(said(es)).toBe('I found one lead called Asha. Want me to draft a message?');
    expect(finishOf(es).reason).toBe('stop');
    expect(m.doStreamCalls).toHaveLength(3);
    expect(m.doStreamCalls[2].tools ?? []).toHaveLength(0);
    expect(JSON.stringify(m.doStreamCalls[2].prompt)).toContain('1 found');
  });

  it('the retry is empty too: a deterministic plain-English summary is used', async () => {
    const { tools } = demoTools();
    const m = scripted([toolStep(), emptyStep(), emptyStep()]);
    const { ctx } = makeCtx(m, { tools });
    const es = await collect(runAssistantTurn({ message: 'find asha' }, ctx));
    expect(said(es)).toContain('1 found');
    expect(said(es).length).toBeGreaterThan(10);
    expect(finishOf(es).reason).toBe('stop');
  });

  it('the model errors on the final step: no error shown, the owner still gets words', async () => {
    const { tools } = demoTools();
    let n = 0;
    const model = new MockLanguageModelV4({ provider: 'mock', modelId: 'gemini-test', doStream: async () => { if (n++ === 0) return { stream: simulateReadableStream({ chunks: [...toolStep()] as any, chunkDelayInMs: null }) }; throw new Error('upstream 500'); } });
    const { ctx } = makeCtx(model, { tools });
    const es = await collect(runAssistantTurn({ message: 'find asha' }, ctx));
    expect(es.some((e) => e.type === 'error')).toBe(false);
    expect(said(es)).toContain('1 found');
    expect(finishOf(es).reason).toBe('stop');
  });

  it('an error before any tool still reports the error (nothing to summarise)', async () => {
    const model = new MockLanguageModelV4({ provider: 'mock', modelId: 'gemini-test', doStream: async () => { throw new Error('down'); } });
    const { ctx } = makeCtx(model);
    const es = await collect(runAssistantTurn({ message: 'hi' }, ctx));
    expect(es.some((e) => e.type === 'error')).toBe(true);
    expect(said(es)).toBe('');
  });

  it('Stop: aborted, no fallback call and no invented words', async () => {
    const { tools } = demoTools();
    const ac = new AbortController();
    const m = scripted([toolStep(), emptyStep()], { chunkDelayInMs: 5 });
    const { ctx } = makeCtx(m, { tools, signal: ac.signal });
    const es: any[] = [];
    for await (const e of runAssistantTurn({ message: 'go' }, ctx)) { es.push(e); if (e.type === 'tool_call_result') ac.abort(); }
    expect(finishOf(es).reason).toBe('aborted');
    expect(said(es)).toBe('');
    expect(m.doStreamCalls.length).toBeLessThanOrEqual(2);
  });

  it('a turn that parks an approval still ends in words: what is waiting and how to answer it', async () => {
    const { tools } = demoTools();
    const m = scripted([step([call('c1', 'send_message', { to: 'a', text: 'hi' })], 'tool-calls')]);
    const { ctx } = makeCtx(m, { tools });
    const es = await collect(runAssistantTurn({ message: 'send' }, ctx));
    expect(finishOf(es).reason).toBe('awaiting_approval');
    expect(said(es)).toMatch(/Waiting for you: Send "hi" to a.*reply yes or no/);
  });

  it('step limit with tools but no words: a deterministic summary, no extra model call', async () => {
    const { tools } = demoTools();
    const m = scripted((n) => step([call(`c${n}`, 'find_leads', { q: `x${n}` })], 'tool-calls'));
    const { ctx } = makeCtx(m, { tools, limits: { maxSteps: 2 } });
    const es = await collect(runAssistantTurn({ message: 'loop' }, ctx));
    expect(finishOf(es).reason).toBe('max_steps');
    expect(said(es)).toContain('paused');
    expect(said(es)).not.toMatch(/stopped there to keep this quick|what you would like to look at next/);
    expect(es.some((e) => e.type === 'block' && (e.block as { type: string }).type === 'prompt')).toBe(true); // a Continue button
    expect(m.doStreamCalls).toHaveLength(2);
  });

  it('deterministicSummary reads cards and failed tools', () => {
    const s = deterministicSummary([{ name: 'a', ok: false, summary: 'The tool took longer than 30s', text: '' }], [{ v: 1, type: 'setup_checklist', title: 'Ready?', progress: { done: 1, total: 3 }, items: [{ id: 'a', label: 'People', done: true }, { id: 'b', label: 'WhatsApp', done: false }, { id: 'c', label: 'Email', done: false }] }]);
    expect(s).toContain('1 of 3 done');
    expect(s).toContain('WhatsApp');
    expect(s).toContain('could not finish');
  });
});

describe('speed levers', () => {
  it('thinking level: ASSISTANT_THINKING_LEVEL, else GEMINI_THINKING_LEVEL, default low, minimal not accepted', () => {
    expect(thinkingLevelOf({})).toBe('low');
    expect(thinkingLevelOf({ GEMINI_THINKING_LEVEL: 'medium' })).toBe('medium');
    expect(thinkingLevelOf({ GEMINI_THINKING_LEVEL: 'medium', ASSISTANT_THINKING_LEVEL: 'high' })).toBe('high');
    expect(thinkingLevelOf({ ASSISTANT_THINKING_LEVEL: 'minimal' })).toBe('low');
    expect(geminiProviderOptions({})).toEqual({ google: { thinkingConfig: { thinkingLevel: 'low' } } });
  });

  it('the provider options reach every model call of a turn (including the answer retry)', async () => {
    const { tools } = demoTools();
    const m = scripted([toolStep(), emptyStep(), step(text('Done now.'))]);
    const { ctx } = makeCtx(m, { tools, model: { ...resolved(m), providerOptions: geminiProviderOptions({}) } });
    await collect(runAssistantTurn({ message: 'find' }, ctx));
    for (const c of m.doStreamCalls) expect(c.providerOptions).toMatchObject({ google: { thinkingConfig: { thinkingLevel: 'low' } } });
  });

  it('the server log has per-step durations', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a) => { lines.push(a.join(' ')); });
    await collect(runAssistantTurn({ message: 'hi' }, makeCtx(scripted([step(text('Hello'))])).ctx));
    spy.mockRestore();
    const stepLine = lines.find((l) => l.includes('[nimbus] step'))!;
    expect(JSON.parse(stepLine.slice(stepLine.indexOf('{')))).toHaveProperty('stepMs');
    expect(lines.find((l) => l.includes('[nimbus] turn'))).toContain('firstTextMs');
  });
});

void finish;
