import { describe, expect, it } from 'vitest';
import { findRate, grant } from '../../src/credits/service.js';
import { skuOf } from '../../src/credits/skus.js';
import { openDb } from '../../src/db.js';
import { estimateResearchCredits, researchAffordable, RESEARCH_SKUS } from '../../src/research/toolkit/credits.js';
import { ResearchStopped } from '../../src/research/toolkit/types.js';

async function world() {
  const db = await openDb();
  await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_r', 'ws_r', 'ws_r') ON CONFLICT DO NOTHING`);
  return db;
}

describe('research credits', () => {
  it('estimates 60 searches and 120 pages at 1020 credits', () => {
    expect(estimateResearchCredits({ searches: 60, pages: 120 })).toBe(1020);
    expect(estimateResearchCredits({ searches: 0, pages: 1, modelCredits: 0.2 })).toBe(2);
  });

  it('a new workspace with no credits is not affordable', async () => {
    const db = await world();
    expect(await researchAffordable(db, 'ws_r', 10)).toEqual({ ok: false, balance: 0 });
  });

  it('a granted workspace is affordable up to its balance and not above', async () => {
    const db = await world();
    await grant(db, 'ws_r', { source: 'manual', credits: 100, reason: 'test' });
    expect(await researchAffordable(db, 'ws_r', 100)).toEqual({ ok: true, balance: 100 });
    expect((await researchAffordable(db, 'ws_r', 101)).ok).toBe(false);
  });

  it('research.search and research.page have rates and are in the research group', async () => {
    const db = await world();
    for (const code of Object.values(RESEARCH_SKUS)) {
      expect(skuOf(code)?.group).toBe('research');
      expect(await findRate(db, code, new Date())).not.toBeNull();
    }
    expect((await findRate(db, 'research.search', new Date()))!.millicreditsPerUnit).toBe(15000);
    expect((await findRate(db, 'research.page', new Date()))!.millicreditsPerUnit).toBe(1000);
  });

  it('ResearchStopped carries a plain message with no jargon', () => {
    const e = new ResearchStopped('balance', 'Research stopped because your credits ran out.');
    expect(e).toBeInstanceOf(Error);
    expect(e.reason).toBe('balance');
    expect(e.message).not.toMatch(/millicredit|sku|token|rupee|₹|Rs/i);
  });
});
