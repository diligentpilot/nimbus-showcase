/** Unit 12: the pretend world. Simulated people, a fast clock, real engine; nothing leaves this process. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { openPretendWorld, type Persona, type PretendWorld } from '../src/sim/world.js';

vi.setConfig({ testTimeout: 240_000 });
for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);

let world: PretendWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });

const STEPS = ['Hello, would a short visit this week help?', 'Following up on my note about a visit.', 'Last note from me about the visit.'];
// the first person is the one in flight when the process dies; everyone after them shows a normal story
const CAST: Persona[] = ['silent', 'interested', 'asks_price', 'books', 'silent', 'out_of_office', 'asks_to_stop', 'bounces'];

async function campaign(seed: number, o: { crash?: boolean } = {}) {
  const w = await openPretendWorld({ seed });
  const people = [];
  for (const [i, persona] of CAST.entries()) people.push(await w.addPerson(`Person ${i + 1}`, persona));
  await w.startResponder();
  await w.launchEmailAgent({ name: 'Visit invites', steps: STEPS });
  if (o.crash) w.crashOnNextSend();
  await w.run({ days: 9 });
  return { w, people };
}

describe('the pretend world', () => {
  it('runs a campaign with replies, stops, bounces and a crash without a double send', async () => {
    const { w, people } = await campaign(7, { crash: true });
    world = w;
    const r = await w.report();
    expect(r.restarts).toBe(1);
    expect(r.problems).toEqual([]);
    expect(r.deliveries.length).toBeGreaterThan(CAST.length);
    // the message in flight when the process died is not sent again; the owner is asked
    expect(r.unconfirmed).toHaveLength(1);
    expect(r.handoffs.some((h) => h.leadId === r.unconfirmed[0]!.leadId)).toBe(true);
    const of = (p: Persona) => people[CAST.lastIndexOf(p)]!;
    expect(r.unconfirmed[0]!.leadId).toBe(people[0]!.id);
    const sent = (p: Persona) => r.deliveries.filter((d) => d.leadId === of(p).id);
    expect(sent('silent').map((d, i) => d.body.startsWith(STEPS[i]!))).toEqual([true, true, true]); // the first carries the opt-out line
    expect(sent('asks_to_stop')).toHaveLength(1);
    expect(sent('bounces')).toHaveLength(1);
    expect(sent('books')).toHaveLength(1);
    expect(r.handoffs.some((h) => h.leadId === of('asks_price').id)).toBe(true);
    expect(sent('interested').some((d) => d.kind === 'reply')).toBe(true);
    expect(sent('out_of_office').filter((d) => d.kind === 'reply')).toEqual([]);
    expect(r.bookings).toContain(of('books').id);
  });

  it('survives a crash while an answer is going out', async () => {
    const w = world = await openPretendWorld({ seed: 5 });
    const p = await w.addPerson('Keen', 'interested');
    const q = await w.addPerson('Quiet', 'silent');
    await w.startResponder();
    await w.launchEmailAgent({ name: 'Visit invites', steps: STEPS });
    w.crashOnNextSend('reply');
    await w.run({ days: 9 });
    const r = await w.report();
    expect(r.restarts).toBe(1);
    expect(r.problems).toEqual([]);
    expect(r.deliveries.filter((d) => d.leadId === p.id && d.kind === 'reply')).toHaveLength(1);
    expect(r.unconfirmed).toEqual([{ leadId: p.id }]);
    expect(r.handoffs.map((h) => h.leadId)).toContain(p.id);
    expect(r.deliveries.filter((d) => d.leadId === q.id)).toHaveLength(3); // the others carry on
  });

  it('tells the same story for the same seed', async () => {
    const story = async () => {
      const { w, people } = await campaign(11);
      const r = await w.report();
      const name = new Map(people.map((p) => [p.id, p.name]));
      const out = r.deliveries.map((d) => `${d.at} ${name.get(d.leadId)} ${d.kind} ${d.body}`);
      expect(r.problems).toEqual([]);
      await w.close();
      return out;
    };
    expect(await story()).toEqual(await story());
  });

  it('reports a double send when one happens', async () => {
    const w = world = await openPretendWorld({ seed: 3 });
    const p = await w.addPerson('Repeat', 'silent');
    await w.deliverTwiceForTest(p.id);
    expect((await w.report()).problems.join(' ')).toMatch(/twice/i);
  });
});
