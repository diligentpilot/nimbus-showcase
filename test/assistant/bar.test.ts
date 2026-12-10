import { describe, it, afterAll, beforeAll, vi } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { SCENARIOS, SCENARIOS_PROSPECTING, SCENARIOS_PROSPECTING_FILTERS, SCENARIOS_PROSPECTING_CONTACTS, SCENARIOS_TRUST_9_1, SCENARIOS_CALLS_9_2 } from '../../src/assistant/evals/bar/scenarios.js';
import { SCENARIOS_V2 } from '../../src/assistant/evals/bar/scenarios-v2.js';
import { replayScenarios } from '../../src/assistant/evals/bar/replay.js';
import { buildBarEnv } from '../helpers-bar.js';

// `npm run test:bar`: the Nimbus bar. Scripted-model scenarios through the real route, tools and database (fake channels, no network).
// They test the HARNESS (ledger, resolvers, guards, budgets, cards, fallbacks), not the model's reasoning: `npm run eval:live` runs a subset
// against the real model. The score line below is what docs/team/BAR.md records.

process.env.PREFLIGHT_CAP_MS ??= '60000'; // a busy machine must not turn a slow preflight into a false failure
vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });
let env: Awaited<ReturnType<typeof buildBarEnv>>;
const results: { id: string; ok: boolean; why?: string; ms: number }[] = [];
const all = [...SCENARIOS, ...SCENARIOS_PROSPECTING, ...SCENARIOS_PROSPECTING_FILTERS, ...SCENARIOS_PROSPECTING_CONTACTS, ...SCENARIOS_TRUST_9_1, ...SCENARIOS_CALLS_9_2, ...SCENARIOS_V2, ...replayScenarios()];
const FLOOR = 'docs/team/bar-floor.json';

beforeAll(async () => { env = await buildBarEnv(); });
afterAll(async () => {
  const truth = env?.truth() ?? { total: 0, verified: 0 };
  await env?.close();
  const passed = results.filter((r) => r.ok).length;
  const pct = results.length ? Math.round((passed / results.length) * 1000) / 10 : 0;
  const lines = [`NIMBUS BAR: ${passed}/${results.length} scenarios passed (${pct}%)`, ...results.filter((r) => !r.ok).map((r) => `  FAIL ${r.id}: ${r.why}`)];
  const truthPct = truth.total ? Math.round((truth.verified / truth.total) * 1000) / 10 : 100;
  lines.splice(1, 0, `TRUTHFULNESS: ${truth.verified}/${truth.total} state claims verified against the data (${truthPct}%)`);
  process.stdout.write(`\n${lines.join('\n')}\n`);
  // the bar fails the build on any regression below the last recorded score (docs/team/bar-floor.json, raised by hand when the bar grows)
  if (results.length === all.length && existsSync(FLOOR)) {
    const floor = JSON.parse(readFileSync(FLOOR, 'utf8')) as { passed: number; pct: number };
    if (passed < floor.passed || pct < floor.pct) throw new Error(`BAR REGRESSION: ${passed}/${results.length} (${pct}%) is below the recorded floor ${floor.passed} (${floor.pct}%)`);
  }
  if (truthPct < 100) throw new Error(`TRUTHFULNESS below 100%: ${truth.verified}/${truth.total}`);
});

describe('Nimbus bar', () => {
  for (const sc of all) {
    it(`${sc.id} [${sc.group}] ${sc.title}`, async () => {
      const t0 = Date.now();
      try {
        const s = await env.fresh(sc.sending);
        await sc.run(s);
        results.push({ id: sc.id, ok: true, ms: Date.now() - t0 });
      } catch (e) {
        results.push({ id: sc.id, ok: false, why: e instanceof Error ? e.message : String(e), ms: Date.now() - t0 });
        throw e;
      }
    });
  }
});
