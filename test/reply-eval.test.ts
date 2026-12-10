import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { MockLLM } from '../src/llm/mock.js';
import { runCases, type EvalFile } from '../src/replies/eval.js';

const file = (): EvalFile => JSON.parse(readFileSync('evals/replies.json', 'utf8'));

describe('the fixed test conversations', () => {
  it('has at least 15 cases with unique names', () => {
    const names = file().cases.map((c) => c.name);
    expect(names.length).toBeGreaterThanOrEqual(15);
    expect(new Set(names).size).toBe(names.length);
  });
  it('reports a pass, a failure and a case that did not run', async () => {
    const f = file();
    const cases = [
      { name: 'ok', say: ['hi'], expect: { action: 'reply' as const, contains: ['hello'] } },
      { name: 'bad', say: ['price?'], expect: { notContains: ['999'] } },
      { name: 'down', say: ['hi'], expect: { action: 'reply' as const } },
    ];
    const llm = new MockLLM([{ text: '{"action":"reply","body":"Hello there"}' }, { text: '{"action":"reply","body":"Rs 999"}' }, new Error('limit')]);
    const out = await runCases(llm, { ...f, cases });
    expect(out.map((r) => r.result)).toEqual(['passed', 'failed', 'not_run']);
    expect(out[1]!.problems.join(' ')).toMatch(/999/);
  });
});
