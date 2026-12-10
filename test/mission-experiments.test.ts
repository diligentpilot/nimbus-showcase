/** Unit 17: a change is tried against the current version, judged by code from the records, and can be undone. Pretend world only. */
import { describe, it, expect, vi } from 'vitest';
import { verdict } from '../src/missions/changes.js';
import { openPretendWorld, type Persona } from '../src/sim/world.js';

vi.setConfig({ testTimeout: 180_000 });
const arm = (sent: number, answered: number, stopped = 0) => ({ sent, answered, stopped });

describe('the verdict', () => {
  it('says there is not enough data on small samples, however lopsided', () => {
    const v = verdict(arm(12, 0), arm(6, 5), 3);
    expect(v.decision).toBe('wait');
    expect(v.words).toMatch(/not enough data/i);
  });
  it('keeps a clearly better version and drops a clearly worse one', () => {
    expect(verdict(arm(40, 2), arm(24, 9), 6).decision).toBe('keep');
    expect(verdict(arm(40, 16), arm(24, 1), 6).decision).toBe('revert');
  });
  it('counts stop requests against a version, even early', () => {
    expect(verdict(arm(40, 1), arm(12, 4, 3), 3).decision).toBe('revert');
    expect(verdict(arm(40, 2, 0), arm(24, 9, 4), 6).decision).toBe('revert');
  });
  it('gives up honestly: no clear difference, or too little data after two weeks', () => {
    expect(verdict(arm(70, 7), arm(60, 7), 6)).toMatchObject({ decision: 'revert', words: expect.stringMatching(/no clear difference/i) });
    expect(verdict(arm(9, 1), arm(4, 1), 14)).toMatchObject({ decision: 'revert', words: expect.stringMatching(/not enough data/i) });
  });
});

describe('a new wording on a small mission', () => {
  const OLD = 'Just checking you saw our note.'; const NEW = 'A shorter question for you.';
  const open = async () => {
    const w = await openPretendWorld({ review: { change: 'wording', step: 2, text: NEW, reason: 'nobody has replied' } });
    const id = await w.startMission({ name: 'Quiet', target: 5, audienceCap: 22, steps: ['Hello, may we show you our service?', { kind: 'email', text: OLD, timing: 'Day 4' }], businesses: Array.from({ length: 22 }, (_, i) => ({ name: `Clinic ${i + 1}`, persona: 'silent' as Persona })) });
    return { w, id };
  };

  it('goes to some people only, is judged "not enough data", and is dropped after two weeks', async () => {
    const { w, id } = await open();
    await w.run({ days: 6, stepMinutes: 120 });
    const mid = await w.mission(id);
    const sent = (await w.report()).deliveries;
    const fresh = sent.filter((d) => d.body.startsWith(NEW)).length; const old = sent.filter((d) => d.body.startsWith(OLD)).length;
    expect(fresh).toBeGreaterThan(0); expect(old).toBeGreaterThan(fresh); expect(fresh + old).toBe(22);
    expect(mid.changes).toHaveLength(1);
    expect(mid.changes[0]).toMatchObject({ state: 'trying', canUndo: true });
    expect(mid.changes[0]!.result).toMatch(/not enough data/i);
    expect(mid.plan!.steps[1]!.text).toBe(OLD);
    await w.run({ days: 14, stepMinutes: 240 });
    const end = await w.mission(id);
    expect(end.changes[0]).toMatchObject({ state: 'reverted', canUndo: false });
    expect(end.plan!.steps[1]!.text).toBe(OLD);
    expect((await w.report()).problems).toEqual([]);
    await w.close();
  });

  it('can be undone while it is being tried: everyone after that gets the original', async () => {
    const { w, id } = await open();
    await w.run({ days: 2, stepMinutes: 120 });
    const m = await w.mission(id);
    expect(m.changes[0]!.state).toBe('trying');
    expect((await w.undo(id, m.changes[0]!.id)).ok).toBe(true);
    expect(await w.undo(id, m.changes[0]!.id)).toMatchObject({ ok: false, error: 'nothing_to_undo' });
    await w.run({ days: 4, stepMinutes: 120 });
    const sent = (await w.report()).deliveries;
    expect(sent.some((d) => d.body.startsWith(NEW))).toBe(false);
    expect(sent.filter((d) => d.body.startsWith(OLD))).toHaveLength(22);
    await w.close();
  });
});
