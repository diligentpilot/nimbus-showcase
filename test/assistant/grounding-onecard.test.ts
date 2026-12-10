/** Unit 6.11: claim grounding (rule-based) and the one-decision-card rule. Pure, no database. */
import { describe, it, expect } from 'vitest';
import { extractClaims, verify, groundEvents, type Facts } from '../../src/assistant/grounding.js';
import { CardDiscipline } from '../../src/assistant/card-discipline.js';
import { mkBlock } from '../../src/assistant/blocks.js';
import type { AssistantEvent } from '../../src/assistant/types.js';

const none: Facts = { sends: 0, sendTimes: [], agents: [], running: 0 };
const one: Facts = { sends: 1, sendTimes: ['2026-11-02T05:00:00.000Z'], running: 1, agents: [{ id: 'a', name: 'Hi agent', status: 'running', tz: 'Asia/Kolkata', active: 1, ever: 1, nextRunAt: '2026-11-02T13:56:00.000Z' }] };

describe('claim grounding', () => {
  it('finds state claims and ignores negations, questions and plans', () => {
    expect(extractClaims('I sent the message to Prakhar.').map((c) => c.kind)).toEqual(['sent']);
    expect(extractClaims('Nothing has been sent yet.')).toEqual([]);
    expect(extractClaims('Do you want me to start it?')).toEqual([]);
    expect(extractClaims('The agent is running.').map((c) => c.kind)).toEqual(['running']);
    expect(extractClaims('Ready to start.')).toEqual([]);
    expect(extractClaims('3 people are in it.')[0]).toMatchObject({ kind: 'enrolled', n: 3 });
    expect(extractClaims('The next message goes out at 19:26.')[0]).toMatchObject({ kind: 'scheduled', hh: 19, mm: 26 });
  });
  it('verifies against the facts and gives the plain correction', () => {
    expect(verify({ kind: 'sent', sentence: '' }, none)).toMatchObject({ ok: false });
    expect(verify({ kind: 'sent', sentence: '' }, one)).toEqual({ ok: true });
    expect(verify({ kind: 'running', sentence: '' }, none)).toMatchObject({ ok: false, correction: 'No agent is running yet.' });
    expect(verify({ kind: 'enrolled', sentence: '', n: 5 }, one)).toMatchObject({ ok: false });
    expect(verify({ kind: 'enrolled', sentence: '', n: 1 }, one)).toEqual({ ok: true });
    expect(verify({ kind: 'scheduled', sentence: '', hh: 19, mm: 26 }, one)).toEqual({ ok: true });
    expect(verify({ kind: 'scheduled', sentence: '', hh: 20, mm: 0 }, one)).toMatchObject({ ok: false });
  });
  it('rewrites a contradicted sentence in the stream and keeps the rest', async () => {
    async function* ev(): AsyncGenerator<AssistantEvent> { for (const w of 'It is done. I sent the message just now. Anything else?'.match(/\S+\s*/g)!) yield { type: 'text_delta', text: w } as AssistantEvent; yield { type: 'finish', reason: 'stop', steps: 1 } as AssistantEvent; }
    let text = ''; const fixes: string[] = [];
    for await (const e of groundEvents(ev(), async () => none, (c) => fixes.push(c.kind))) if (e.type === 'text_delta') text += e.text;
    expect(text).toBe('It is done. Nothing has been sent yet. Anything else?');
    expect(fixes).toEqual(['sent']);
  });
});

describe('one decision card', () => {
  const plan = mkBlock('plan_card', { planId: 'p', name: 'x', steps: [{ id: 's', text: 'hi' }], stopWhen: [] });
  const start = mkBlock('start_card', { agentId: 'a', agentName: 'x', channels: [], steps: [], schedule: 's', autonomy: 'acts_alone', stopWhen: [], totalPeople: 1, messages: [], nextLine: 'n' });
  const preview = mkBlock('test_run_preview', { runId: 'r', agentName: 'x', people: [], totalPeople: 0, messages: [] });
  const run = async (msg: string, blocks: any[]) => {
    async function* ev(): AsyncGenerator<AssistantEvent> { for (const b of blocks) yield { type: 'block', block: b } as AssistantEvent; yield { type: 'finish', reason: 'stop', steps: 1 } as AssistantEvent; }
    const out: string[] = []; for await (const e of new CardDiscipline([], msg).filter(ev())) if (e.type === 'block') out.push(e.block.type); return out;
  };
  it('drops the plan card and the preview when a decision card is in the same turn', async () => { expect(await run('create an agent', [plan, preview, start])).toEqual(['start_card']); });
  it('keeps them when the owner asked to see them, or when there is no decision card', async () => {
    expect(await run('show me the preview first', [plan, preview, start])).toEqual(['start_card', 'plan_card', 'test_run_preview']);
    expect(await run('make a plan', [plan])).toEqual(['plan_card']);
  });
});
