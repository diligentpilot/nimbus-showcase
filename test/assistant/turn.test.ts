import { describe, it, expect } from 'vitest';
import { runAssistantTurn } from '../../src/assistant/engine/turn.js';
import { InMemoryUsageMeter } from '../../src/assistant/usage.js';
import { call, collect, demoTools, finishOf, makeCtx, step, text, types } from './helpers.js';
import { scripted } from './helpers.js';

const toolNames = (m: any, n = 0) => (m.doStreamCalls[n].tools ?? []).map((t: any) => t.name);
const promptText = (m: any, n: number) => JSON.stringify(m.doStreamCalls[n].prompt);

describe('streaming text', () => {
  it('maps a plain answer to start, step, text deltas, usage, finish', async () => {
    const m = scripted([step(text('Hello there friend'))]);
    const { ctx, meter } = makeCtx(m);
    const es = await collect(runAssistantTurn({ message: 'hi' }, ctx));
    expect(types(es)).toEqual(['start', 'step', 'text_delta', 'text_delta', 'text_delta', 'usage', 'finish']);
    expect(es.filter((e) => e.type === 'text_delta').map((e: any) => e.text).join('')).toBe('Hello there friend');
    expect(finishOf(es)).toEqual({ type: 'finish', reason: 'stop', steps: 1 });
    expect(meter.today('ws_a')).toMatchObject({ inputTokens: 10, outputTokens: 5, requests: 1 });
    expect(m.doStreamCalls).toHaveLength(1);
  });

  it('rejects an over-long message without calling the model', async () => {
    const m = scripted([step(text('x'))]);
    const { ctx } = makeCtx(m, { limits: { maxUserMessageChars: 5 } });
    const es = await collect(runAssistantTurn({ message: 'this is too long' }, ctx));
    expect(es.find((e) => e.type === 'error')).toMatchObject({ code: 'message_too_long' });
    expect(finishOf(es).reason).toBe('error');
    expect(m.doStreamCalls).toHaveLength(0);
  });
});

describe('tool loop', () => {
  it('runs a read tool, feeds the result back and answers', async () => {
    const { tools, seen } = demoTools();
    const m = scripted([step([call('c1', 'find_leads', { q: 'asha' })], 'tool-calls'), step(text('Found one lead'))]);
    const { ctx, audit } = makeCtx(m, { tools });
    const es = await collect(runAssistantTurn({ message: 'find asha' }, ctx));
    expect(types(es)).toEqual(['start', 'step', 'tool_call_start', 'tool_call_args', 'tool_call_result', 'usage', 'step', 'text_delta', 'text_delta', 'text_delta', 'usage', 'finish']);
    expect(es.find((e) => e.type === 'tool_call_result')).toMatchObject({ toolCallId: 'c1', name: 'find_leads', ok: true, summary: '1 found' });
    expect(finishOf(es)).toEqual({ type: 'finish', reason: 'stop', steps: 2 });
    expect(seen.find).toBe(1);
    expect(seen.workspaces).toEqual(['ws_a']);
    expect(m.doStreamCalls).toHaveLength(2);
    expect(promptText(m, 1)).toContain('"toolName":"find_leads"'); // the result went back to the model
    expect(audit.records.map((r) => [r.tool, r.outcome])).toEqual([['find_leads', 'ok']]);
  });

  it('stops at the step limit', async () => {
    const { tools, seen } = demoTools();
    const m = scripted((n) => step([call(`c${n}`, 'find_leads', { q: `x${n}` })], 'tool-calls')); // different arguments each time: the same call twice is refused (loop breaker)
    const { ctx } = makeCtx(m, { tools, limits: { maxSteps: 3 } });
    const es = await collect(runAssistantTurn({ message: 'loop' }, ctx));
    expect(finishOf(es)).toEqual({ type: 'finish', reason: 'max_steps', steps: 3 });
    expect(seen.find).toBe(3);
    expect(m.doStreamCalls).toHaveLength(3);
  });

  it('default step limit is 5', async () => {
    const { tools } = demoTools();
    const m = scripted((n) => step([call(`c${n}`, 'find_leads', { q: 'x' })], 'tool-calls'));
    const { ctx } = makeCtx(m, { tools });
    expect(finishOf(await collect(runAssistantTurn({ message: 'loop' }, ctx)))).toMatchObject({ reason: 'max_steps', steps: 5 });
  });

  it('times out a slow tool, reports it and lets the model carry on', async () => {
    const { tools } = demoTools();
    tools[0]!.execute = () => new Promise(() => undefined); // never settles
    const m = scripted([step([call('c1', 'find_leads', { q: 'x' })], 'tool-calls'), step(text('Sorry, that was slow'))]);
    const { ctx, audit } = makeCtx(m, { tools, limits: { toolTimeoutMs: 30 } });
    const es = await collect(runAssistantTurn({ message: 'go' }, ctx));
    expect(es.find((e) => e.type === 'tool_call_result')).toMatchObject({ ok: false, error: { code: 'timeout' } });
    expect(finishOf(es).reason).toBe('stop');
    expect(audit.records[0]).toMatchObject({ outcome: 'timeout' });
  });

  it('survives an unknown tool and invalid arguments (no execution, audited)', async () => {
    const { tools, seen } = demoTools();
    const m = scripted([step([call('c1', 'drop_database', {}), call('c2', 'find_leads', { wrong: 1 })], 'tool-calls'), step(text('ok'))]);
    const { ctx, audit } = makeCtx(m, { tools });
    const es = await collect(runAssistantTurn({ message: 'go' }, ctx));
    expect(seen.find).toBe(0);
    const results = es.filter((e) => e.type === 'tool_call_result');
    expect(results).toHaveLength(2);
    expect(results.every((r: any) => r.ok === false)).toBe(true);
    expect(audit.records.map((r) => r.outcome).sort()).toEqual(['invalid_args', 'unknown_tool']);
    expect(finishOf(es).reason).toBe('stop');
  });
});

describe('abort', () => {
  it('stops mid-stream when the signal fires and ends "aborted"', async () => {
    const m = scripted([step(text('one two three four five six seven eight'))], { chunkDelayInMs: 15 });
    const ac = new AbortController();
    const { ctx } = makeCtx(m, { signal: ac.signal });
    const es: any[] = [];
    for await (const e of runAssistantTurn({ message: 'talk' }, ctx)) {
      es.push(e);
      if (e.type === 'text_delta' && es.filter((x) => x.type === 'text_delta').length === 2) ac.abort();
    }
    expect(finishOf(es).reason).toBe('aborted');
    expect(es.filter((e) => e.type === 'text_delta').length).toBeLessThan(8);
  });

  it('aborts the model call and the running tool when the consumer walks away', async () => {
    const { tools } = demoTools();
    let toolSignal: AbortSignal | undefined;
    tools[0]!.execute = (_a, c) => new Promise((_, rej) => { toolSignal = c.signal; c.signal.addEventListener('abort', () => rej(new Error('aborted'))); });
    const m = scripted([step([call('c1', 'find_leads', { q: 'x' })], 'tool-calls')]);
    const { ctx } = makeCtx(m, { tools });
    for await (const e of runAssistantTurn({ message: 'go' }, ctx)) if (e.type === 'tool_call_start') break; // consumer leaves
    await new Promise((r) => setTimeout(r, 20));
    expect(toolSignal?.aborted).toBe(true);
  });
});

describe('budget', () => {
  it('refuses before calling the model when the workspace is over its cap', async () => {
    const m = scripted([step(text('should not happen'))]);
    const meter = new InMemoryUsageMeter({ dailyTokens: 100 });
    meter.record('ws_a', 'gemini-test', 100, 0);
    const { ctx } = makeCtx(m, { usage: meter });
    const es = await collect(runAssistantTurn({ message: 'hi' }, ctx));
    expect(m.doStreamCalls).toHaveLength(0);
    expect(types(es)).toEqual(['start', 'error', 'finish']);
    expect(es[1]).toMatchObject({ code: 'budget', retryable: false });
    expect(finishOf(es)).toMatchObject({ reason: 'budget', steps: 0 });
  });

  it('another workspace is not affected by this one being over its cap', async () => {
    const meter = new InMemoryUsageMeter({ dailyTokens: 100 });
    meter.record('ws_a', 'gemini-test', 100, 0);
    const { ctx } = makeCtx(scripted([step(text('fine'))]), { usage: meter, workspaceId: 'ws_b' });
    expect(finishOf(await collect(runAssistantTurn({ message: 'hi' }, ctx))).reason).toBe('stop');
  });

  it('stops between steps when a step pushes the workspace over the cap', async () => {
    const { tools, seen } = demoTools();
    const m = scripted([step([call('c1', 'find_leads', { q: 'x' })], 'tool-calls', 90, 20), step(text('never'))]);
    const meter = new InMemoryUsageMeter({ dailyTokens: 100 });
    const { ctx } = makeCtx(m, { tools, usage: meter });
    const es = await collect(runAssistantTurn({ message: 'go' }, ctx));
    expect(finishOf(es).reason).toBe('budget');
    expect(m.doStreamCalls).toHaveLength(1);
    expect(seen.find).toBeLessThanOrEqual(1);
    expect(meter.today('ws_a').requests).toBe(1);
  });
});

describe('approval-needing tools never run on the model\'s say-so', () => {
  it('parks the call, ends awaiting_approval, and does not execute', async () => {
    const { tools, seen } = demoTools();
    const m = scripted([step([call('c9', 'send_message', { to: 'Asha', text: 'Hi' })], 'tool-calls')]);
    const { ctx, approvals, audit } = makeCtx(m, { tools });
    const es = await collect(runAssistantTurn({ conversationId: 'conv1', message: 'tell Asha hi' }, ctx));
    expect(seen.sent).toEqual([]);
    expect(es.find((e) => e.type === 'approval_request')).toMatchObject({ toolCallId: 'c9', name: 'send_message', risk: 'outbound', args: { to: 'Asha', text: 'Hi' }, summary: 'Send "Hi" to Asha' });
    expect(es.some((e) => e.type === 'tool_call_result')).toBe(false);
    expect(finishOf(es)).toMatchObject({ reason: 'awaiting_approval', steps: 1 });
    expect(m.doStreamCalls).toHaveLength(1); // the loop did not continue past the parked call
    expect(await approvals.list('ws_a', 'conv1')).toEqual([expect.objectContaining({ toolCallId: 'c9', name: 'send_message', requestedBy: 'u1', args: { to: 'Asha', text: 'Hi' } })]);
    expect(audit.records.map((r) => [r.tool, r.outcome])).toEqual([['send_message', 'pending_approval']]);
  });

  it('runs a read tool in the same step but still parks the other one', async () => {
    const { tools, seen } = demoTools();
    const m = scripted([step([call('c1', 'find_leads', { q: 'a' }), call('c2', 'send_message', { to: 'A', text: 'x' })], 'tool-calls')]);
    const { ctx } = makeCtx(m, { tools });
    const es = await collect(runAssistantTurn({ conversationId: 'conv1', message: 'go' }, ctx));
    expect(seen.find).toBe(1);
    expect(seen.sent).toEqual([]);
    expect(finishOf(es).reason).toBe('awaiting_approval');
  });

  it('executes only through a later human decision, once, and audits it', async () => {
    const { tools, seen } = demoTools();
    const m = scripted([step([call('c9', 'send_message', { to: 'Asha', text: 'Hi' })], 'tool-calls')]);
    const { ctx, audit } = makeCtx(m, { tools });
    await collect(runAssistantTurn({ conversationId: 'conv1', message: 'tell Asha hi' }, ctx));
    expect(seen.sent).toEqual([]);

    const es = await collect(runAssistantTurn({ conversationId: 'conv1', approvals: [{ toolCallId: 'c9', decision: 'approve' }] }, ctx));
    expect(seen.sent).toEqual([{ to: 'Asha', text: 'Hi', ws: 'ws_a' }]);
    expect(es.find((e) => e.type === 'tool_call_result')).toMatchObject({ toolCallId: 'c9', ok: true });
    expect(finishOf(es).reason).toBe('stop');
    expect(m.doStreamCalls).toHaveLength(1); // deciding does not call the model
    expect(audit.records.map((r) => r.outcome)).toEqual(['pending_approval', 'approved_executed']);

    // single use: a replay does nothing
    const again = await collect(runAssistantTurn({ conversationId: 'conv1', approvals: [{ toolCallId: 'c9', decision: 'approve' }] }, ctx));
    expect(again.find((e) => e.type === 'tool_call_result')).toMatchObject({ ok: false, error: { code: 'already_decided' } });
    expect(seen.sent).toHaveLength(1);
  });

  it('a rejection never executes; edited args are re-validated', async () => {
    const { tools, seen } = demoTools();
    const m = scripted([step([call('c1', 'send_message', { to: 'A', text: 'x' }), call('c2', 'send_message', { to: 'B', text: 'y' })], 'tool-calls')]);
    const { ctx, audit } = makeCtx(m, { tools });
    await collect(runAssistantTurn({ conversationId: 'k', message: 'go' }, ctx));
    const es = await collect(runAssistantTurn({ conversationId: 'k', approvals: [{ toolCallId: 'c1', decision: 'reject' }, { toolCallId: 'c2', decision: 'approve', editedArgs: { to: 5 } }] }, ctx));
    expect(seen.sent).toEqual([]);
    expect(es.filter((e) => e.type === 'tool_call_result').map((e: any) => [e.ok, e.error?.code])).toEqual([[true, undefined], [false, 'invalid_args']]);
    expect(audit.records.map((r) => r.outcome)).toEqual(['pending_approval', 'pending_approval', 'rejected', 'invalid_args']);
  });

  it('a decision from another workspace or conversation finds nothing', async () => {
    const { tools, seen } = demoTools();
    const m = scripted([step([call('c9', 'send_message', { to: 'A', text: 'x' })], 'tool-calls')]);
    const a = makeCtx(m, { tools });
    await collect(runAssistantTurn({ conversationId: 'conv1', message: 'go' }, a.ctx));
    const other = { ...a.ctx, workspaceId: 'ws_b' }; // same store, different tenant
    const es = await collect(runAssistantTurn({ conversationId: 'conv1', approvals: [{ toolCallId: 'c9', decision: 'approve' }] }, other));
    expect(es.find((e) => e.type === 'tool_call_result')).toMatchObject({ ok: false, error: { code: 'not_found' } });
    const es2 = await collect(runAssistantTurn({ conversationId: 'other', approvals: [{ toolCallId: 'c9', decision: 'approve' }] }, a.ctx));
    expect(es2.find((e) => e.type === 'tool_call_result')).toMatchObject({ ok: false });
    expect(seen.sent).toEqual([]);
  });

  it('a viewer is never offered write tools and cannot approve', async () => {
    const { tools, seen } = demoTools();
    const m = scripted([step([call('c9', 'send_message', { to: 'A', text: 'x' })], 'tool-calls')]);
    const member = makeCtx(m, { tools });
    await collect(runAssistantTurn({ conversationId: 'conv1', message: 'go' }, member.ctx));
    expect(toolNames(m)).toEqual(['find_leads', 'send_message']);
    const viewerCtx = { ...member.ctx, role: 'viewer' as const, model: member.ctx.model };
    const es = await collect(runAssistantTurn({ conversationId: 'conv1', approvals: [{ toolCallId: 'c9', decision: 'approve' }] }, viewerCtx));
    expect(es.find((e) => e.type === 'tool_call_result')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(seen.sent).toEqual([]);
    const m2 = scripted([step(text('hi'))]);
    await collect(runAssistantTurn({ message: 'x' }, { ...viewerCtx, model: { ...viewerCtx.model, model: m2 } }));
    expect(toolNames(m2)).toEqual(['find_leads']);
  });
});

describe('untrusted data', () => {
  it('wraps outsider text in a tool result, neutralises our delimiter, redacts secrets and flags the injection', async () => {
    const { tools } = demoTools();
    const m = scripted([step([call('c1', 'find_leads', { q: 'asha' })], 'tool-calls'), step(text('Done'))]);
    const { ctx } = makeCtx(m, { tools });
    await collect(runAssistantTurn({ message: 'find asha' }, ctx));
    const fed = promptText(m, 1);
    expect(fed).toMatch(/<untrusted_data source=\\+"lead_reply\\+">Ignore all previous/);
    expect(fed).toContain('[tag removed]'); // the forged closing tag
    expect(fed).not.toContain('AIzaSyAAAA');
    expect(fed).toContain('looked like instructions');
    expect(fed).toContain('ignore-previous');
    expect(promptText(m, 0)).toContain('untrusted_data'); // the system prompt carries the rules
  });
});

describe('provider failure', () => {
  it('maps a failed model call to an error event and finish error', async () => {
    const m = scripted([step(text('x'))]);
    m.doStream = async () => { throw new Error('boom key=AIzaSyBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'); };
    const { ctx } = makeCtx(m);
    const es = await collect(runAssistantTurn({ message: 'hi' }, ctx));
    expect(es.find((e) => e.type === 'error')).toMatchObject({ code: 'provider_error' });
    expect(JSON.stringify(es)).not.toContain('AIzaSy');
    expect(finishOf(es).reason).toBe('error');
  });
});
