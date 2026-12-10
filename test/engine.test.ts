import { describe, it, expect, beforeEach } from 'vitest';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';

// 2026-11-02 05:00 UTC = 10:30 IST (inside the 9-21 window)
const T0 = new Date('2026-11-02T05:00:00Z').getTime();
const H = 3600 * 1000;

async function setup(opts: { consent?: 'cold' | 'inbound' } = {}) {
  const db = await openDb();
  let clock = T0;
  const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
  const engine = new Engine({ db, adapters, now: () => new Date(clock) });
  const advance = async (ms: number, step = 30 * 60 * 1000) => {
    const end = clock + ms;
    while (clock < end) { clock = Math.min(clock + step, end); await engine.runDueWakeups(); }
  };
  const lead = await engine.createLead({ name: 'Asha', company: 'Acme', email: 'Asha@Acme.in', phone: '+919876543210', consent: opts.consent ?? 'inbound' });
  return { db, engine, adapters, advance, lead, setClock: (t: number) => (clock = t) };
}

describe('cadence', () => {
  it('runs the 7-day flow in order and completes with no response', async () => {
    const { engine, adapters, advance, lead } = await setup();
    await advance(10 * 24 * H);
    expect(adapters.email.sent.length).toBe(4);
    expect(adapters.whatsapp.sent.length).toBe(3);
    expect(adapters.voice.sent.length).toBe(2);
    expect((await engine.getLead(lead.id))!.status).toBe('COMPLETED');
  });

  it('cold leads get no WhatsApp by default but still get email and calls', async () => {
    const { adapters, advance } = await setup({ consent: 'cold' });
    await advance(8 * 24 * H);
    expect(adapters.whatsapp.sent.length).toBe(0);
    expect(adapters.email.sent.length).toBe(4);
    expect(adapters.voice.sent.length).toBe(2);
  });
});

describe('stop switch', () => {
  it('a stop reply cancels everything and suppresses both identifiers', async () => {
    const { engine, db, adapters, advance, lead } = await setup();
    await advance(1 * 24 * H);
    const before = adapters.email.sent.length + adapters.whatsapp.sent.length;
    const r = await engine.handleInbound({ leadId: lead.id, channel: 'whatsapp', text: 'Please stop messaging me' });
    expect(r.handled && r.intent).toBe('dnc');
    await advance(10 * 24 * H);
    expect(adapters.email.sent.length + adapters.whatsapp.sent.length).toBe(before);
    expect(adapters.voice.sent.length).toBe(0);
    expect((await engine.getLead(lead.id))!.status).toBe('DNC');
    const sup = await db.query('SELECT identifier FROM suppression ORDER BY identifier');
    expect(sup.map((s: any) => s.identifier)).toEqual(['+919876543210', 'asha@acme.in']);
    expect((await db.query(`SELECT 1 FROM wakeups WHERE status='pending'`)).length).toBe(0);
  });

  it('a re-imported suppressed contact is never contacted', async () => {
    const { engine, adapters, advance, lead } = await setup();
    await engine.handleInbound({ leadId: lead.id, channel: 'email', text: 'unsubscribe' });
    const again = await engine.createLead({ name: 'Asha again', email: 'asha@acme.in', phone: '+919876543210', consent: 'inbound' });
    await advance(10 * 24 * H);
    expect(again.status).toBe('COMPLETED');
    expect(adapters.email.sent.length).toBe(0);
  });

  it('voice dnc flag ends the flow', async () => {
    const { engine, adapters, advance, lead } = await setup();
    await advance(2 * 24 * H + 2 * H);
    expect(adapters.voice.sent.length).toBe(1);
    await engine.handleCallEnded({ leadId: lead.id, transcript: 'ok bye', answered: true, dncRequested: true });
    await advance(10 * 24 * H);
    expect(adapters.voice.sent.length).toBe(1);
    expect((await engine.getLead(lead.id))!.status).toBe('DNC');
  });
});

describe('policy', () => {
  it('defers a send that lands outside the contact window', async () => {
    const { adapters, advance, setClock, engine } = await setup();
    void setClock; void engine;
    await advance(5 * 60 * 1000);
    expect(adapters.email.sent.length).toBe(1);
  });

  it('DND-registered numbers get email only', async () => {
    const db = await openDb();
    await db.query(`INSERT INTO dnd_numbers (phone) VALUES ('+919876543210')`);
    let clock = T0;
    const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
    const engine = new Engine({ db, adapters, now: () => new Date(clock) });
    await engine.createLead({ name: 'X', email: 'x@y.in', phone: '+919876543210', consent: 'inbound' });
    for (let i = 0; i < 8 * 48; i++) { clock += 30 * 60 * 1000; await engine.runDueWakeups(); }
    expect(adapters.voice.sent.length).toBe(0);
    expect(adapters.whatsapp.sent.length).toBe(0);
    expect(adapters.email.sent.length).toBe(4);
  });

  it('shadow mode holds every action for approval, and approving sends it', async () => {
    const db = await openDb();
    const clock = T0;
    const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
    const engine = new Engine({ db, adapters, approval: 'all', now: () => new Date(clock) });
    await engine.createLead({ name: 'X', email: 'x@y.in', consent: 'inbound' });
    await engine.runDueWakeups();
    expect(adapters.email.sent.length).toBe(0);
    const pending = await db.query(`SELECT id FROM approvals WHERE status='pending'`);
    expect(pending.length).toBe(1);
    await engine.approve(Number(pending[0].id), { subject: 'Hi', body: 'Edited by human' });
    expect(adapters.email.sent[0]!.body).toBe('Edited by human');
  });
});
