import { describe, it, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { openPgDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';

// Runs the engine through the real `pg` driver (what production uses) against a Postgres wire-protocol
// server backed by PGlite, so no system Postgres is needed to test the adapter.
describe('postgres adapter (pg driver)', () => {
  it('runs the cadence, stop switch and queries through pg', async () => {
    const backing = await PGlite.create();
    const server = new PGLiteSocketServer({ db: backing, port: 54399, host: '127.0.0.1' });
    await server.start();
    const db = await openPgDb('postgres://postgres:postgres@127.0.0.1:54399/postgres');
    let clock = new Date('2026-11-02T05:00:00Z').getTime();
    const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
    const engine = new Engine({ db, adapters, now: () => new Date(clock) });
    const lead = await engine.createLead({ name: 'Asha', email: 'a@b.in', phone: '+919876543210', consent: 'inbound' });
    for (let i = 0; i < 24 * 4; i++) { clock += 30 * 60 * 1000; await engine.runDueWakeups(); }
    expect(adapters.email.sent.length).toBeGreaterThanOrEqual(1);
    expect(adapters.whatsapp.sent.length).toBeGreaterThanOrEqual(1);
    const r = await engine.handleInbound({ leadId: lead.id, channel: 'email', text: 'please stop' });
    expect(r.handled && r.intent).toBe('dnc');
    expect((await engine.getLead(lead.id))!.status).toBe('DNC');
    const sup = await db.query('SELECT identifier FROM suppression ORDER BY identifier');
    expect(sup.length).toBe(2);
    await db.close();
    await server.stop();
    await backing.close();
  }, 120000);
});
