/** Unit 15: the mission team, proved on simulated people and a fast clock. In-memory database, fake search and channels, no network, no sends. */
import { describe, it, expect, vi } from 'vitest';
import { openPretendWorld, type Persona, type PretendWorld } from '../src/sim/world.js';

vi.setConfig({ testTimeout: 180_000 });

const businesses = (personas: Persona[]) => personas.map((persona, i) => ({ name: `Clinic ${i + 1}`, persona }));
const STEPS = ['Hello, may we show you our service?', 'Just checking you saw our note.'];
const texts = (m: { board: { text: string }[] }) => m.board.map((b) => b.text).join('\n');

describe('the dental mission, start to finish', () => {
  it('finds people, writes, answers, books, spots bouncing addresses, asks about prices, honours stop, survives a crash and reports what the records say', async () => {
    const w: PretendWorld = await openPretendWorld({ seed: 7 });
    const mix: Persona[] = ['books', 'interested', 'asks_price', 'asks_to_stop', 'silent', 'bounces', 'bounces', 'bounces', 'silent', 'silent', 'interested', 'silent'];
    const id = await w.startMission({ name: 'Dental meetings', target: 10, deadlineInDays: 12, audienceCap: 12, steps: STEPS, businesses: businesses(mix) });
    w.crashOnNextSend('step');
    await w.run({ days: 5, stepMinutes: 30 });
    const mid = await w.mission(id);
    expect(mid.progress.people).toBe(12);
    expect(mid.progress.booked).toBe(1);
    expect(mid.progress.undelivered).toBe(3);
    expect(mid.plan!.version).toBeGreaterThan(1);
    expect(texts(mid)).toMatch(/bounc/i);
    expect(texts(mid)).toMatch(/Waiting on you/);
    expect(texts(mid)).toMatch(/Day review/);
    const searches = w.searches();
    await w.run({ days: 9, stepMinutes: 60 });
    const end = await w.mission(id);
    const r = await w.report();
    expect(r.problems).toEqual([]);
    expect(r.restarts).toBe(1);
    expect(w.searches()).toBe(searches); // a fault stops the searching
    expect(r.handoffs.length).toBeGreaterThan(0);
    expect(end).toMatchObject({ status: 'ended', endedReason: 'deadline_passed' });
    // the crash lost one confirmation: the mission counts only what the records can show, and the owner has been asked about the other
    expect(r.unconfirmed).toHaveLength(1);
    expect(end.progress.stopped).toBe(1); // the one who asked us to stop is counted
    const unsure = new Set(r.unconfirmed.map((u) => u.leadId));
    const contacted = new Set(r.deliveries.filter((d) => d.kind === 'step' && !unsure.has(d.leadId)).map((d) => d.leadId)).size;
    expect(end.progress).toMatchObject({ people: 12, contacted, booked: r.bookings.length, undelivered: 3, achieved: r.bookings.length });
    expect(end.board.at(-1)!.text).toContain(`${r.bookings.length} of 10`);
    expect(end.board.at(-1)!.text).toContain(`${contacted} of 12 people contacted`);
    expect(end.board.filter((b) => /Day review/.test(b.text)).length).toBeLessThanOrEqual(13); // once a day, also after the restart
    await w.close();
  });

  it('never takes more people than approved, and stops looking when searches find nobody new', async () => {
    const w = await openPretendWorld();
    const id = await w.startMission({ name: 'Small', target: 5, audienceCap: 4, steps: STEPS, businesses: businesses(['silent', 'silent', 'silent', 'silent', 'silent', 'silent']) });
    await w.run({ days: 3, stepMinutes: 60 });
    expect((await w.mission(id)).progress.people).toBe(4);
    expect(w.searches()).toBe(1);
    await w.close();
    const x = await openPretendWorld();
    const two = await x.startMission({ name: 'Thin', target: 5, audienceCap: 50, steps: STEPS, businesses: businesses(['silent', 'silent']) });
    await x.run({ days: 6, stepMinutes: 120 });
    expect((await x.mission(two)).progress.people).toBe(2);
    expect(x.searches()).toBe(3); // the first, then two with nobody new
    expect(texts(await x.mission(two))).toMatch(/another area|different words/i);
    await x.close();
  });
});

describe('the reviewer', () => {
  const quiet = () => businesses(Array.from({ length: 22 }, () => 'silent' as Persona));

  it('says there is not enough data on a small mission and changes nothing', async () => {
    const w = await openPretendWorld({ review: { change: 'wording', step: 2, text: 'A shorter question for you.', reason: 'no replies' } });
    const id = await w.startMission({ name: 'Few', target: 5, audienceCap: 3, steps: STEPS, businesses: businesses(['silent', 'silent', 'silent']) });
    await w.run({ days: 3, stepMinutes: 120 });
    const m = await w.mission(id);
    expect(texts(m)).toMatch(/not enough data/i);
    expect(m.plan!.version).toBe(1);
    await w.close();
  });

  it('tries new words when nobody replies, keeps the plan until proven, and not more than once in three days', async () => {
    const w = await openPretendWorld({ review: { change: 'wording', step: 2, text: 'A shorter question for you.', reason: 'nobody has replied' } });
    const id = await w.startMission({ name: 'Quiet', target: 5, audienceCap: 22, steps: STEPS, businesses: quiet() });
    await w.run({ days: 3, stepMinutes: 120 });
    const m = await w.mission(id);
    expect(m.plan!.version).toBe(1);
    expect(m.changes).toHaveLength(1);
    const change = m.board.find((b) => b.kind === 'change' && /message 2/i.test(b.text))!;
    expect(change.text).toContain('nobody has replied');
    expect(change.text).toContain('Just checking you saw our note.');
    expect(w.reviewCalls()).toBe(1);
    await w.close();
  });

  it('refuses a change that invents a price', async () => {
    const w = await openPretendWorld({ review: { change: 'wording', step: 2, text: 'Now only Rs 499 for you.', reason: 'try an offer' } });
    const id = await w.startMission({ name: 'Priced', target: 5, audienceCap: 22, steps: STEPS, businesses: quiet() });
    await w.run({ days: 3, stepMinutes: 120 });
    const m = await w.mission(id);
    expect(m.plan!.version).toBe(1);
    expect(texts(m)).toMatch(/would add a price or link/i);
    expect((await w.report()).deliveries.some((d) => d.body.includes('499'))).toBe(false);
    await w.close();
  });
});
