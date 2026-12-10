// Runs the fixed reply conversations against the REAL model: npm run eval:replies. It costs money; only the owner runs it.
import { readFileSync } from 'node:fs';
import { geminiFromEnv } from '../src/llm/gemini.js';
import { runCases, type EvalFile } from '../src/replies/eval.js';

const llm = geminiFromEnv(process.env, 'strategist');
if (!llm) { console.error('GEMINI_API_KEY is not set, so nothing was run.'); process.exit(2); }
const results = await runCases(llm, JSON.parse(readFileSync(process.argv[2] ?? 'evals/replies.json', 'utf8')) as EvalFile);
for (const r of results) console.log(`${r.result.padEnd(8)} ${r.name}${r.problems.length ? `: ${r.problems.join('; ')}` : ''}${r.result === 'failed' ? `\n         said: ${r.said}` : ''}`);
const n = (k: string) => results.filter((r) => r.result === k).length;
console.log(`\n${n('passed')} passed, ${n('failed')} failed, ${n('not_run')} not run`);
process.exit(n('not_run') ? 2 : n('failed') ? 1 : 0);
