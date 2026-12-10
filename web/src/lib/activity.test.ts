import { describe, expect, it } from 'vitest';
import { createMockClient } from '@/api/mock/client';
import { buildRecent, buildWorkingOn, groupMemory, MEMORY_NOTE } from './activity';

const mk = () => createMockClient({ latencyMs: 0, persist: false, now: Date.UTC(2026, 10, 25, 5, 0), chunkDelayMs: 0 });

describe('activity builders', () => {
  it('Working on: one row per running agent, peach when it waits for the owner', async () => {
    const api = mk();
    const rows = buildWorkingOn(await api.agents.list(), await api.approvals.list('pending'));
    expect(rows.map((r) => [r.name, r.tone])).toEqual([['Lead Outreach', 'wait'], ['Quote Follow-up', 'wait']]);
    expect(rows[0]!.text).toBe('waiting on you for 2 replies');
    const quiet = buildWorkingOn(await api.agents.list(), []);
    expect(quiet[0]).toMatchObject({ tone: 'ok', text: 'reached 21 people today' });
  });
  it('Recent: newest first, at most five, clock time for today and Yesterday for older', async () => {
    const api = mk();
    const now = new Date(Date.UTC(2026, 10, 25, 5, 0));
    const feed = await api.home.feed();
    const rows = buildRecent(feed, now);
    expect(rows).toHaveLength(5);
    expect(rows[0]!.id).toBe('a_f1');
    expect(buildRecent(feed, now, 8).at(-1)).toMatchObject({ id: 'a_f8', when: 'Yesterday' });
  });
  it('Memory: three groups in a fixed order, empty groups dropped, a note about forgetting', async () => {
    const api = mk();
    const groups = groupMemory(await api.memory.list());
    expect(groups.map((g) => g.title)).toEqual(['Your business', 'How you like things', 'About people']);
    expect(groupMemory([])).toEqual([]);
    expect(MEMORY_NOTE).toMatch(/Forget anything and I will stop using it/);
  });
});
