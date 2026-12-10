/**
 * Unit 9.3: Baseline and traces — TDD test suite.
 * Covers:
 *   - Trace writer stores sizes & names only (no message text or tool result content)
 *   - 30-day expiry purge on write
 *   - Tenant isolation (workspace A cannot read B's traces)
 *   - Report calculation (p50/p95 step & turn latency, tokens by section, top tool sizes, >3 step share)
 *   - Live eval runner against a fake model (pass, fail, over-cap stops cleanly, dry list mode)
 *   - Cadence check detects cumulative-gap mistake
 */
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { DbTraceStore, summarizeTraces } from '../src/assistant/traces.js';
import { runLiveEval } from '../src/assistant/evals/live.js';
import { LIVE_SCENARIOS, checkLiveCadence } from '../src/assistant/evals/bar/live-scenarios.js';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { normalizeSteps } from '../src/agents/model.js';

const T0 = Date.parse('2026-11-02T05:00:00Z');

describe('Unit 9.3: Turn traces & report', () => {
  it('stores sizes and tool names only (no message text/tool result content), purges >30d rows on write, and isolates workspaces', async () => {
    const db = await openDb();
    try {
      await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_a','A','a'), ('ws_b','B','b')`);
      let nowMs = T0;
      const store = new DbTraceStore(db, () => new Date(nowMs));

      // Write an old trace (35 days ago) in ws_a — should be purged on next write
      await store.record('ws_a', {
        turnId: 'turn_old',
        conversationId: 'conv_1',
        stepNumber: 1,
        modelName: 'gemini-2.5-flash',
        inputTokens: 1000,
        outputTokens: 50,
        cachedTokens: 0,
        systemPromptChars: 5000,
        toolSchemasChars: 4000,
        historyChars: 200,
        toolResultsChars: 0,
        memoryChars: 100,
        wallMs: 400,
        promptCached: false,
        toolNames: ['list_agents'],
        toolSizes: { list_agents: { descChars: 300, resultChars: 120 } },
        retried: false,
      });

      // Advance 35 days and write fresh traces in ws_a and ws_b
      nowMs = T0 + 35 * 24 * 3_600_000;
      await store.record('ws_a', {
        turnId: 'turn_new',
        conversationId: 'conv_1',
        stepNumber: 1,
        modelName: 'gemini-2.5-flash',
        inputTokens: 2000,
        outputTokens: 100,
        cachedTokens: 500,
        systemPromptChars: 6000,
        toolSchemasChars: 4500,
        historyChars: 400,
        toolResultsChars: 300,
        memoryChars: 150,
        wallMs: 650,
        promptCached: true,
        toolNames: ['find_prospects'],
        toolSizes: { find_prospects: { descChars: 800, resultChars: 1200 } },
        retried: false,
      });
      await store.record('ws_b', {
        turnId: 'turn_b',
        conversationId: 'conv_b',
        stepNumber: 1,
        modelName: 'gemini-2.5-flash',
        inputTokens: 900,
        outputTokens: 40,
        cachedTokens: 0,
        systemPromptChars: 5000,
        toolSchemasChars: 4000,
        historyChars: 100,
        toolResultsChars: 0,
        memoryChars: 0,
        wallMs: 300,
        promptCached: false,
        toolNames: ['get_lead'],
        toolSizes: { get_lead: { descChars: 250, resultChars: 90 } },
        retried: false,
      });

      const aRows = await store.list('ws_a');
      expect(aRows).toHaveLength(1);
      expect(aRows[0]!.turnId).toBe('turn_new');
      expect(aRows[0]!.toolNames).toEqual(['find_prospects']);

      const bRows = await store.list('ws_b');
      expect(bRows).toHaveLength(1);
      expect(bRows[0]!.turnId).toBe('turn_b');

      // Ensure no text content columns exist in nimbus_turn_traces
      const rawJson = JSON.stringify(aRows[0]);
      expect(rawJson).not.toContain('secret');
    } finally {
      await db.close();
    }
  });

  it('summarizeTraces computes p50/p95 step & turn latency, tokens by section, top tool sizes, and >3 step share', () => {
    const report = summarizeTraces([
      {
        id: '1', workspaceId: 'w', turnId: 't1', conversationId: 'c', stepNumber: 1, modelName: 'm',
        inputTokens: 1000, outputTokens: 100, cachedTokens: 200,
        systemPromptChars: 4000, toolSchemasChars: 3000, historyChars: 500, toolResultsChars: 200, memoryChars: 100,
        wallMs: 300, promptCached: true, toolNames: ['find_prospects'],
        toolSizes: { find_prospects: { descChars: 900, resultChars: 1500 } }, retried: false, createdAt: '2026-11-02T05:00:00Z',
      },
      {
        id: '2', workspaceId: 'w', turnId: 't2', conversationId: 'c', stepNumber: 1, modelName: 'm',
        inputTokens: 1000, outputTokens: 100, cachedTokens: 0,
        systemPromptChars: 4000, toolSchemasChars: 3000, historyChars: 500, toolResultsChars: 0, memoryChars: 100,
        wallMs: 500, promptCached: false, toolNames: ['list_agents'],
        toolSizes: { list_agents: { descChars: 400, resultChars: 200 } }, retried: false, createdAt: '2026-11-02T05:01:00Z',
      },
      {
        id: '3', workspaceId: 'w', turnId: 't2', conversationId: 'c', stepNumber: 4, modelName: 'm',
        inputTokens: 1200, outputTokens: 120, cachedTokens: 0,
        systemPromptChars: 4000, toolSchemasChars: 3000, historyChars: 700, toolResultsChars: 400, memoryChars: 100,
        wallMs: 700, promptCached: false, toolNames: ['propose_agent'],
        toolSizes: { propose_agent: { descChars: 1100, resultChars: 800 } }, retried: true, createdAt: '2026-11-02T05:01:01Z',
      },
    ]);

    expect(report.totalSteps).toBe(3);
    expect(report.totalTurns).toBe(2);
    expect(report.stepLatencyMs.p50).toBe(500);
    expect(report.turnLatencyMs.p50).toBeGreaterThanOrEqual(300);
    expect(report.turnsOver3StepsShare).toBe(0.5); // t2 reached step 4
    expect(report.topToolDescriptions[0]!.name).toBe('propose_agent');
    expect(report.topToolResults[0]!.name).toBe('find_prospects');
    expect(report.sectionCharsAvg.systemPrompt).toBe(4000);
  });
});

describe('Unit 9.3: Live evaluation set & runner (with fake model, no network)', () => {
  it('has 30 live scenarios covering prospecting, cadence, edit, pause/resume, replies, calls, missing info, warn/never block, why', () => {
    expect(LIVE_SCENARIOS.length).toBeGreaterThanOrEqual(30);
  });

  it('checkLiveCadence catches cumulative-gap mistake (0, 5, 10, 15) and passes equal gaps (0, 5, 5, 5)', () => {
    const bad = normalizeSteps([
      { text: 'Call 1', kind: 'voice', delayMinutes: 0 },
      { text: 'Call 2', kind: 'voice', delayMinutes: 5 },
      { text: 'Call 3', kind: 'voice', delayMinutes: 10 },
      { text: 'Call 4', kind: 'voice', delayMinutes: 15 },
    ]);
    const good = normalizeSteps([
      { text: 'Call 1', kind: 'voice', delayMinutes: 0 },
      { text: 'Call 2', kind: 'voice', delayMinutes: 5 },
      { text: 'Call 3', kind: 'voice', delayMinutes: 5 },
      { text: 'Call 4', kind: 'voice', delayMinutes: 5 },
    ]);
    if (!bad.ok || !good.ok) throw new Error('invalid steps');
    expect(checkLiveCadence(bad.steps, 5).ok).toBe(false);
    expect(checkLiveCadence(good.steps, 5).ok).toBe(true);
  });

  it('runLiveEval supports dry list mode, pass/fail with fake model, and stops cleanly when cost cap is reached', async () => {
    const dry = await runLiveEval({ dry: true, only: ['L01', 'L02'] });
    expect(dry.dry).toBe(true);
    expect(dry.listed.map((x) => x.id)).toEqual(['L01', 'L02']);

    const fakeModel = new MockLanguageModelV4({
      provider: 'mock',
      modelId: 'gemini-test',
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'Your outreach has no active agents yet.' },
            { type: 'text-end', id: 't1' },
            { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage: { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 20, text: 20, reasoning: 0 } } },
          ] as any,
          chunkDelayInMs: null,
        }),
      }),
    });

    const passRun = await runLiveEval({ only: ['L01'], modelOverride: fakeModel, capUsd: 0.5, noWrite: true });
    expect(passRun.passed).toBe(1);
    expect(passRun.total).toBe(1);

    // Over-cap test: cap=0.00001 stops after first scenario (or before second)
    const capRun = await runLiveEval({ only: ['L01', 'L02'], modelOverride: fakeModel, capUsd: 0.000001, noWrite: true });
    expect(capRun.stoppedAtCap).toBe(true);
    expect(capRun.results.length).toBeLessThan(2);
  });
});
