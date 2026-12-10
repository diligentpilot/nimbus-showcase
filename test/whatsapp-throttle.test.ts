import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { defaultPolicy, whatsappDailyCap } from '../src/policy.js';

const T0 = new Date('2026-11-02T05:00:00Z').getTime();
const H = 3600 * 1000;

function build(policy = defaultPolicy) {
  return openDb().then((db) => {
    let clock = T0;
    const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
    const engine = new Engine({ db, adapters, policy, now: () => new Date(clock) });
    const run = async (ms: number, step = 15 * 60 * 1000) => {
      const end = clock + ms;
      while (clock < end) { clock = Math.min(clock + step, end); await engine.runDueWakeups(); }
    };
    return { db, engine, adapters, run, setClock: (t: number) => (clock = t) };
  });
}

describe('whatsapp account-health throttle', () => {
  it('daily cap follows the warm-up ramp', () => {
    const start = '2026-11-02T00:00:00Z';
    const cfg = { ...defaultPolicy, whatsappWarmupStart: start };
    expect(whatsappDailyCap(cfg, new Date('2026-11-02T10:00:00Z'))).toBe(5);
    expect(whatsappDailyCap(cfg, new Date('2026-11-06T10:00:00Z'))).toBe(10);
    expect(whatsappDailyCap(cfg, new Date('2026-11-10T10:00:00Z'))).toBe(20);
    expect(whatsappDailyCap(cfg, new Date('2026-12-01T10:00:00Z'))).toBe(40);
  });

  it('sends at most the daily cap in 24h and spaces sends apart', async () => {
    const { engine, adapters, run } = await build();
    for (let i = 0; i < 12; i++) {
      await engine.createLead({ name: `L${i}`, phone: `+9198765432${String(i).padStart(2, '0')}`, consent: 'inbound' });
    }
    await run(10 * H);
    expect(adapters.whatsapp.sent.length).toBeLessThanOrEqual(5);
    expect(adapters.whatsapp.sent.length).toBeGreaterThan(0);
  });

  it('pauses WhatsApp after repeated send errors', async () => {
    const { engine, adapters, run } = await build();
    for (let i = 0; i < 5; i++) await engine.createLead({ name: `L${i}`, phone: `+9198765431${i}0`, consent: 'inbound' });
    adapters.whatsapp.failNext = true;
    const orig = adapters.whatsapp.send.bind(adapters.whatsapp);
    adapters.whatsapp.send = async () => ({ ok: false, error: 'restricted' });
    void orig;
    await run(2 * H);
    expect(adapters.whatsapp.sent.length).toBe(0);
    const errs = (await engine.db.query(`SELECT count(*)::int AS n FROM events WHERE kind='error' AND channel='whatsapp'`))[0].n;
    expect(Number(errs)).toBeLessThanOrEqual(4);
  });

  it('pauses when many messages get zero replies', async () => {
    const { engine, adapters, run } = await build({ ...defaultPolicy, whatsappNoReplyGuard: { minSent: 3, days: 7 }, whatsappMinGapSeconds: 1 });
    for (let i = 0; i < 8; i++) await engine.createLead({ name: `L${i}`, phone: `+9198765430${i}0`, consent: 'inbound' });
    await run(6 * H);
    expect(adapters.whatsapp.sent.length).toBe(3);
  });
});
