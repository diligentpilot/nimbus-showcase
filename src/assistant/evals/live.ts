import { appendFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { MockLanguageModelV4 } from 'ai/test';
import { buildBarWorld } from './bar/world.js';
import { LIVE_SCENARIOS } from './bar/live-scenarios.js';

// `npm run eval:live` (unit 6.7 / unit 9.3). Runs the live evaluation set against the REAL configured model (or a fake model in tests).
// Channels stay fake, so nothing is sent to anyone. Cost cap: EVAL_LIVE_MAX_USD (default 0.50) is checked after every scenario.
// Options: --only L01,L02  --tags edit,diagnosis  --model fast|planner|<name>  --cap <usd>  --out <file>  --record  --dry | --list  --judge

export interface LiveEvalOptions {
  only?: string[];
  tags?: string[];
  model?: string;
  capUsd?: number;
  outPath?: string;
  record?: boolean;
  dry?: boolean;
  judge?: boolean;
  noWrite?: boolean;
  modelOverride?: MockLanguageModelV4;
}

export interface LiveEvalResult {
  dry?: boolean;
  listed: { id: string; group: string; title: string }[];
  passed: number;
  total: number;
  pct: number;
  spentUsd: number;
  capUsd: number;
  stoppedAtCap: boolean;
  results: {
    id: string;
    title: string;
    ok: boolean;
    why?: string;
    ms: number;
    costUsd: number;
    steps: number;
    tokens: number;
    turnMs: number[];
    judgeScore?: number;
  }[];
}

const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

export async function runLiveEval(opts: LiveEvalOptions = {}): Promise<LiveEvalResult> {
  const cap =
    opts.capUsd && opts.capUsd > 0
      ? opts.capUsd
      : Number(process.env.EVAL_LIVE_MAX_USD) > 0
        ? Number(process.env.EVAL_LIVE_MAX_USD)
        : 0.5;
  const only = opts.only ?? [];
  const tags = opts.tags ?? [];
  const selected = LIVE_SCENARIOS.filter(
    (x) => (!only.length || only.includes(x.id)) && (!tags.length || tags.includes(x.group)),
  );
  const listed = selected.map((x) => ({ id: x.id, group: x.group, title: x.title }));

  if (opts.dry) {
    return { dry: true, listed, passed: 0, total: listed.length, pct: 0, spentUsd: 0, capUsd: cap, stoppedAtCap: false, results: [] };
  }

  const model = opts.model ?? 'fast';
  if (!opts.modelOverride) {
    if (model === 'planner') {
      if (!(process.env.ASSISTANT_PLANNER_MODEL ?? '').trim()) throw new Error('ASSISTANT_PLANNER_MODEL is not set');
      process.env.ASSISTANT_MODEL = process.env.ASSISTANT_PLANNER_MODEL;
    } else if (model !== 'fast') {
      process.env.ASSISTANT_MODEL = model;
    }
  }

  const world = await buildBarWorld({ live: !opts.modelOverride });
  const results: LiveEvalResult['results'] = [];
  let spent = 0;
  let stopped = false;

  try {
    for (const sc of selected) {
      if (spent >= cap) {
        stopped = true;
        break;
      }
      const t0 = Date.now();
      let ok = true;
      let why: string | undefined;
      const s = await world.fresh();
      if (opts.modelOverride) {
        const origTurn = s.turn.bind(s);
        const scripted = Object.assign(opts.modelOverride, { steps: () => (opts.modelOverride as any).doStreamCalls?.length ?? 0 });
        s.turn = (msg, _plays, o) => origTurn(msg, scripted, o);
      }
      try {
        await sc.run(s);
      } catch (e) {
        ok = false;
        why = e instanceof Error ? e.message : String(e);
      }
      const u = (
        await s.sql(
          `SELECT coalesce(sum(cost_usd), 0)::float AS c, coalesce(sum(input_tokens + output_tokens), 0)::float AS t FROM assistant_usage WHERE workspace_id=$1`,
        )
      )[0];
      const cost = Number(u.c) || (opts.modelOverride ? 0.0001 : 0);
      spent += cost;
      results.push({
        id: sc.id,
        title: sc.title,
        ok,
        ...(why ? { why } : {}),
        ms: Date.now() - t0,
        costUsd: Math.round(cost * 10000) / 10000,
        steps: s.history.reduce((n, h) => n + h.modelSteps, 0),
        tokens: Math.round(Number(u.t)),
        turnMs: s.history.map((h) => h.ms ?? 0),
        ...(opts.judge ? { judgeScore: ok ? 1 : 0 } : {}),
      });
      if (spent >= cap && results.length < selected.length) {
        stopped = true;
        break;
      }
    }
  } finally {
    await world.close();
  }

  const passed = results.filter((r) => r.ok).length;
  const pct = results.length ? Math.round((passed / results.length) * 1000) / 10 : 0;
  const turns = results.flatMap((r) => r.turnMs).filter((x) => x > 0).sort((a, b) => a - b);
  const pctile = (p: number) => (turns.length ? turns[Math.min(turns.length - 1, Math.floor(p * turns.length))]! : 0);
  const summary = {
    medianTurnMs: pctile(0.5),
    p95TurnMs: pctile(0.95),
    steps: results.reduce((n, r) => n + r.steps, 0),
    tokens: results.reduce((n, r) => n + r.tokens, 0),
  };

  if (opts.record && !opts.noWrite) {
    appendFileSync(
      'docs/team/BAR.md',
      `\n### Live run ${new Date().toISOString().slice(0, 10)} (model: ${model}${tags.length ? `, tags: ${tags.join(',')}` : ''})\n\n| Pass rate | Median turn | p95 turn | Model steps | Tokens | Cost |\n|---|---|---|---|---|---|\n| ${passed}/${results.length} (${pct}%) | ${summary.medianTurnMs} ms | ${summary.p95TurnMs} ms | ${summary.steps} | ${summary.tokens} | $${spent.toFixed(4)} of $${cap} |\n${results.filter((r) => !r.ok).map((r) => `\nFAIL ${r.id}: ${r.why}`).join('')}\n`,
    );
  }
  if (!opts.noWrite) {
    writeFileSync(
      opts.outPath ?? 'eval-live-report.json',
      `${JSON.stringify({ at: new Date().toISOString(), passed, total: results.length, pct, model, ...summary, spentUsd: spent, capUsd: cap, stoppedAtCap: stopped, results }, null, 2)}\n`,
    );
  }

  return { listed, passed, total: results.length, pct, spentUsd: spent, capUsd: cap, stoppedAtCap: stopped, results };
}

async function main(): Promise<number> {
  const dry = process.argv.includes('--dry') || process.argv.includes('--list');
  const only = (arg('only') ?? '').split(',').filter(Boolean);
  const tags = (arg('tags') ?? '').split(',').filter(Boolean);
  const capUsd = Number(arg('cap')) > 0 ? Number(arg('cap')) : undefined;
  const res = await runLiveEval({
    only,
    tags,
    model: arg('model') ?? 'fast',
    capUsd,
    outPath: arg('out'),
    record: process.argv.includes('--record'),
    dry,
    judge: process.argv.includes('--judge'),
  });
  if (dry) {
    for (const c of res.listed) console.log(`${c.id} [${c.group}] ${c.title}`);
    console.log(`Total: ${res.listed.length} cases`);
    return 0;
  }
  for (const r of res.results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.id} ${String(r.ms).padStart(6)}ms ${r.steps} steps $${r.costUsd}  ${r.title}${r.why ? `\n       ${r.why}` : ''}`);
  }
  console.log(`LIVE BAR: ${res.passed}/${res.total} (${res.pct}%), spent $${res.spentUsd.toFixed(4)} of $${res.capUsd}${res.stoppedAtCap ? ' (stopped at the cost cap)' : ''}`);
  return res.passed === res.total ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main().then((c) => {
    process.exitCode = c;
  });
}
