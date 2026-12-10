/** Unit 16: missions work on whatever channels the plan uses. Simulated calls and WhatsApp, in-memory database, no network, no sends. */
import { describe, it, expect, vi } from 'vitest';
import { openPretendWorld, type Persona } from '../src/sim/world.js';

vi.setConfig({ testTimeout: 180_000 });
const texts = (m: { board: { text: string }[] }) => m.board.map((b) => b.text).join('\n');

describe('a mission that calls and then writes', () => {
  it('calls, follows up in writing with the interested, closes them, leaves the uninterested alone and reports numbers that cannot be reached', async () => {
    const w = await openPretendWorld({ seed: 3 });
    const personas: Persona[] = ['call_interested', 'call_not_interested', 'call_no_answer', 'call_wrong_number', 'call_wrong_number', 'call_wrong_number'];
    const id = await w.startMission({
      name: 'Call and close', target: 3, audienceCap: 6,
      steps: [{ kind: 'voice', text: 'Call about our service' }, { kind: 'whatsapp', text: 'Sorry we missed you. May we tell you more?', timing: 'Day 4' }],
      businesses: personas.map((persona, i) => ({ name: `Shop ${i + 1}`, persona })),
    });
    w.crashOnNextSend('step', 'Shop 2');
    await w.run({ days: 8, stepMinutes: 30 });
    const m = await w.mission(id);
    const r = await w.report();
    expect(r.problems).toEqual([]);
    expect(r.restarts).toBe(1);
    expect(m.progress.people).toBe(6); // none of them has an email address
    const to = (name: string) => r.deliveries.filter((d) => d.name === name);
    const interested = to('Shop 1');
    expect(interested[0]).toMatchObject({ channel: 'voice', kind: 'step' });
    expect(interested.filter((d) => d.channel === 'whatsapp').length).toBeGreaterThanOrEqual(2); // the follow-up, then an answer to their reply
    expect(interested.some((d) => d.body.startsWith('Sorry we missed you'))).toBe(false);
    expect(to('Shop 2').filter((d) => d.channel !== 'voice')).toEqual([]);
    expect(to('Shop 3').filter((d) => d.body.startsWith('Sorry we missed you'))).toHaveLength(1);
    expect(r.bookings).toHaveLength(1);
    expect(m.progress).toMatchObject({ booked: 1, achieved: 1, undelivered: 3 });
    expect(texts(m)).toMatch(/follow-up/i);
    expect(texts(m)).toMatch(/not interested/i);
    expect(texts(m)).toMatch(/could not be reached/i);
    expect(m.plan!.version).toBeGreaterThan(1);
    await w.close();
  });
});

describe('a mission that writes on WhatsApp', () => {
  it('finds people by their number, writes to them and answers who replies', async () => {
    const w = await openPretendWorld();
    const id = await w.startMission({ name: 'WhatsApp first', target: 2, audienceCap: 3, steps: [{ kind: 'whatsapp', text: 'Hello, may we show you our service?' }], businesses: (['interested', 'books', 'silent'] as Persona[]).map((persona, i) => ({ name: `Stall ${i + 1}`, persona, phoneOnly: true })) });
    await w.run({ days: 4, stepMinutes: 30 });
    const m = await w.mission(id);
    expect(m.progress).toMatchObject({ people: 3, contacted: 3, booked: 1, undelivered: 0 });
    expect(m.progress.replied).toBeGreaterThanOrEqual(1);
    expect((await w.report()).problems).toEqual([]);
    await w.close();
  });
});
