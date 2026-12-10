import { describe, it, expect, vi } from 'vitest';
import { runSmoke } from '../scripts/smoke.js';

// Unit 5.1: the same end-to-end flow as `npm run smoke`, kept in the suite.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

describe('end-to-end smoke', () => {
  it('signup to reply handling passes every step', async () => {
    const lines: string[] = [];
    const { results, ok } = await runSmoke({ log: (l) => lines.push(l) });
    expect(results.filter((r) => !r.ok), lines.join('\n')).toEqual([]);
    expect(ok).toBe(true);
    expect(results.length).toBeGreaterThanOrEqual(19);
  });
});
