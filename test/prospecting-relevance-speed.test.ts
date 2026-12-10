import { describe, it, expect } from 'vitest';
import type { LLM, LLMRequest, LLMResponse } from '../src/llm/types.js';
import { checkProspectRelevance, type ProspectCandidate } from '../src/prospecting/index.js';

const cand = (i: number): ProspectCandidate => ({
  name: `Firm ${i}`, address: 'Delhi', city: 'New Delhi', state: 'Delhi', phone: `+91900000${String(1000 + i)}`, website: `https://firm${i}.example/`,
  sourceId: `p${i}`, sourceUrl: `https://maps.example/?cid=${i}`, categories: ['architect'], rating: 4.5,
  rawMatchHints: { primaryType: 'architect', types: ['architect'], userRatingCount: 5, businessStatus: 'OPERATIONAL', fetchedAt: '2026-11-29T10:00:00.000Z', durableIdOnly: true, expiresAt: '2026-11-30T10:00:00.000Z' },
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const page = [{ url: 'https://x.example/', title: 'Firm', description: 'architecture consulting', text: 'We are architects in Delhi.', links: [] }] as any;
class SlowLlm implements LLM {
  calls = 0;
  constructor(private ms: number) {}
  async generate(_i: LLMRequest): Promise<LLMResponse> { this.calls++; await wait(this.ms); return { text: JSON.stringify({ match: 'yes', reason: 'Architecture consulting in Delhi.', confidence: 'high' }), toolCalls: [] }; }
}

describe('prospect relevance runs in parallel with time limits', () => {
  it('checks 10 companies in about one wave, not one after another', async () => {
    const llm = new SlowLlm(150);
    const t0 = Date.now();
    const r = await checkProspectRelevance(Array.from({ length: 10 }, (_, i) => cand(i)), { llm, query: 'architecture consulting', location: 'Delhi', fetchSiteFn: async () => { await wait(150); return page; } });
    const took = Date.now() - t0;
    expect(r.yes).toHaveLength(10);
    expect(r.llmCalls).toBe(10);
    expect(took).toBeLessThan(1200); // sequential would be 10 x 300 ms = 3 s
    expect(r.all.map((e) => e.candidate.name)).toEqual(Array.from({ length: 10 }, (_, i) => `Firm ${i}`)); // order is kept
  });

  it('a company that takes too long falls back to its listing and still appears', async () => {
    const llm = new SlowLlm(10);
    const r = await checkProspectRelevance([cand(1), cand(2)], { llm, query: 'architecture consulting', perCandidateMs: 80,
      fetchSiteFn: async (url) => { if (String(url).includes('firm2')) await wait(400); return page; } });
    expect(r.all).toHaveLength(2);
    expect(r.all[0]!.match).toBe('yes');
    expect(r.all[1]).toMatchObject({ match: 'maybe', confidence: 'low', websiteFetched: false });
    expect(r.all[1]!.reason).toMatch(/in time|listing/i);
  });

  it('after the overall budget the rest use the listing alone with no website fetch and no AI call', async () => {
    const llm = new SlowLlm(60);
    let fetches = 0;
    const r = await checkProspectRelevance(Array.from({ length: 6 }, (_, i) => cand(i)), { llm, query: 'architecture consulting', concurrency: 1, budgetMs: 100,
      fetchSiteFn: async () => { fetches++; await wait(50); return page; } });
    expect(r.all).toHaveLength(6);
    expect(llm.calls).toBeLessThan(6);
    expect(fetches).toBeLessThan(6);
    expect(r.all.slice(-1)[0]).toMatchObject({ match: 'maybe', confidence: 'low' });
  });
});
