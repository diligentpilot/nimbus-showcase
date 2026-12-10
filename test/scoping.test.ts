import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { SettingsStore } from '../src/settings/store.js';
import { scoped, UnscopedQueryError } from '../src/tenancy/scope.js';
import { buildReport } from '../src/ops/analytics.js';

const KEY_HEX = 'ab'.repeat(32);
// 2026-11-02 05:00 UTC = 10:30 IST (inside the contact window)
const NOW = () => new Date('2026-11-02T05:00:00Z');

async function setup() {
  const db = await openDb();
  await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_a','A','a'),('ws_b','B','b')`);
  const mk = (workspaceId: string) => new Engine({ db, workspaceId, adapters: { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') }, now: NOW });
  return { db, a: mk('ws_a'), b: mk('ws_b'), d: mk('default') };
}

describe('workspace scoping (unit 2.4)', () => {
  it('an unscoped query on a tenant table through a ScopedDb throws; platform tables do not', async () => {
    const { db } = await setup();
    const s = scoped(db, 'ws_a');
    await expect(s.query('SELECT * FROM leads')).rejects.toBeInstanceOf(UnscopedQueryError);
    await expect(s.query('UPDATE settings SET value = $1', ['x'])).rejects.toBeInstanceOf(UnscopedQueryError);
    await expect(s.query('SELECT * FROM leads WHERE workspace_id = $WS')).resolves.toEqual([]);
    await expect(s.query('SELECT id FROM workspaces')).resolves.toHaveLength(3);
  });

  it('the same lead phone in two workspaces stays separate through the engine', async () => {
    const { db, a, b, d } = await setup();
    const la = await a.createLead({ name: 'Asha', phone: '+919876543210', consent: 'inbound' });
    const lb = await b.createLead({ name: 'Asha B', phone: '+919876543210', consent: 'inbound' });
    expect(la.id).not.toBe(lb.id);
    expect((await a.findLead({ phone: '+919876543210' }))!.id).toBe(la.id);
    expect((await b.findLead({ phone: '+919876543210' }))!.id).toBe(lb.id);
    expect(await d.findLead({ phone: '+919876543210' })).toBeNull();
    expect(await a.getLead(lb.id)).toBeNull(); // another workspace's lead id is invisible
    // events and wakeups carry the right workspace
    const rows = await db.query(`SELECT DISTINCT workspace_id FROM events WHERE lead_id = $1`, [la.id]);
    expect(rows.map((r) => r.workspace_id)).toEqual(['ws_a']);
    // a DNC in A does not touch B
    await a.markDnc(la.id, 'asked to stop');
    expect((await a.getLead(la.id))!.status).toBe('DNC');
    expect((await b.getLead(lb.id))!.status).toBe('NEW');
    const rep = await buildReport(scoped(db, 'ws_b'));
    expect(rep.funnel.leads).toBe(1);
    expect(rep.funnel.dnc).toBe(0);
  });

  it('the same suppression identifier in two workspaces stays separate', async () => {
    const { db, a, b } = await setup();
    await a.suppress('Same@Example.com', 'email', 'stop');
    // suppressed in A: a lead with that address is dead on arrival there, but fine in B
    const la = await a.createLead({ name: 'A', email: 'same@example.com', consent: 'inbound' });
    const lb = await b.createLead({ name: 'B', email: 'same@example.com', consent: 'inbound' });
    expect(la.status).toBe('COMPLETED');
    expect(lb.status).not.toBe('COMPLETED');
    await b.suppress('same@example.com', 'email', 'stop too'); // same identifier, other workspace: no conflict
    const rows = await db.query(`SELECT workspace_id FROM suppression WHERE identifier = 'same@example.com' ORDER BY workspace_id`);
    expect(rows.map((r) => r.workspace_id)).toEqual(['ws_a', 'ws_b']);
    // the legacy single-column keys are gone (migration 004)
    const pk = await db.query(`SELECT conrelid::regclass::text AS t, array_length(conkey, 1) AS n FROM pg_constraint
      WHERE contype='p' AND conrelid::regclass::text IN ('suppression','dnd_numbers','research_cache','settings') ORDER BY 1`);
    expect(pk.map((r) => [r.t, Number(r.n)])).toEqual([['dnd_numbers', 2], ['research_cache', 2], ['settings', 2], ['suppression', 2]]);
  });

  it('the same setting key in two workspaces stays separate through the settings store', async () => {
    const { db } = await setup();
    const warn = () => undefined;
    const sa = new SettingsStore(db, KEY_HEX, warn, 'ws_a');
    const sb = new SettingsStore(db, KEY_HEX, warn, 'ws_b');
    const sd = new SettingsStore(db, KEY_HEX, warn);
    await sa.set('RESEND_API_KEY', 'key-for-a');
    await sb.set('RESEND_API_KEY', 'key-for-b');
    await sa.set('RESEND_API_KEY', 'key-for-a-2'); // upsert hits (workspace_id, key)
    expect((await sa.loadAll()).get('RESEND_API_KEY')!.value).toBe('key-for-a-2');
    expect((await sb.loadAll()).get('RESEND_API_KEY')!.value).toBe('key-for-b');
    expect((await sd.loadAll()).size).toBe(0);
    await sa.clear('RESEND_API_KEY');
    expect((await sa.loadAll()).size).toBe(0);
    expect((await sb.loadAll()).get('RESEND_API_KEY')!.value).toBe('key-for-b');
    await sa.savePlaybook('A playbook');
    await sb.savePlaybook('B playbook');
    expect((await sa.latestPlaybook())!.text).toBe('A playbook');
    expect((await sb.latestPlaybook())!.text).toBe('B playbook');
    expect(await sd.latestPlaybook()).toBeNull();
  });
});
