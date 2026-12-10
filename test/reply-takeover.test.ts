import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { scoped } from '../src/tenancy/scope.js';
import { saveSetting } from '../src/replies/store.js';
import { ownerWrote } from '../src/replies/takeover.js';
import { createBaileysAdapter } from '../src/channels/baileys.js';

const NOW = new Date('2026-12-07T06:00:00Z');
const nowait = async () => {};

async function setup() {
  const db = await openDb();
  await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_a','A','a')`);
  const engine = new Engine({ db, workspaceId: 'ws_a', adapters: { whatsapp: new FakeAdapter('whatsapp') }, now: () => NOW });
  const sdb = scoped(db, 'ws_a');
  await saveSetting(sdb, { agentId: null, enabled: true, audience: 'everyone', newPeoplePerDay: 200, autonomy: 'acts_alone', instructions: '', channels: ['whatsapp'], bookingLink: null }, NOW);
  const lead = await engine.createLead({ name: 'Meera', phone: '+919000000009', consent: 'inbound', wakeAt: null });
  await engine.handleInbound({ leadId: lead.id, channel: 'whatsapp', text: 'hi' });
  const handoffs = () => sdb.query(`SELECT * FROM handoffs WHERE workspace_id=$WS AND status='open'`);
  const pending = () => sdb.query(`SELECT * FROM reply_runs WHERE workspace_id=$WS AND status='pending'`);
  return { engine, sdb, lead, handoffs, pending };
}

describe('the owner writes from the linked phone', () => {
  it('opens a handoff and cancels the queued reply', async () => {
    const s = await setup();
    await ownerWrote(s.engine, { phone: '+919000000009', text: 'I will handle this', messageId: 'own-1' }, nowait);
    expect((await s.handoffs())[0].reason).toBe('You wrote to them yourself, so the agent has stepped back.');
    expect(await s.pending()).toHaveLength(0);
  });

  it('ignores our own echo, even when its id is saved only a moment later', async () => {
    const s = await setup();
    await s.engine.log(s.lead.id, 'message_sent', 'whatsapp', 'out', { externalId: 'ours-1' });
    await ownerWrote(s.engine, { phone: '+919000000009', text: 'x', messageId: 'ours-1' }, nowait);
    await ownerWrote(s.engine, { phone: '+919000000009', text: 'x', messageId: 'ours-2' }, async () => {
      await s.sdb.query(`INSERT INTO outbound_messages (workspace_id, send_key, lead_id, channel, state, external_id) VALUES ($WS,'k',$1,'whatsapp','sent','ours-2')`, [s.lead.id]);
    });
    await s.sdb.query(`INSERT INTO outbound_messages (workspace_id, send_key, lead_id, channel, state) VALUES ($WS,'k2',$1,'whatsapp','sending')`, [s.lead.id]);
    await ownerWrote(s.engine, { phone: '+919000000009', text: 'x', messageId: 'unknown-id' }, nowait);
    expect(await s.handoffs()).toHaveLength(0);
    expect(await s.pending()).toHaveLength(1);
  });

  it('does nothing for an unknown or uncovered number', async () => {
    const s = await setup();
    await ownerWrote(s.engine, { phone: '+919000000010', text: 'x', messageId: 'o' }, nowait);
    await s.sdb.query(`UPDATE agents SET status='paused' WHERE workspace_id=$WS`);
    await ownerWrote(s.engine, { phone: '+919000000009', text: 'x', messageId: 'o2' }, nowait);
    expect(await s.handoffs()).toHaveLength(0);
  });

  it('is reported by the linked phone, for people only', async () => {
    const own: unknown[] = [], inbound: unknown[] = [];
    let emit!: (m: any) => void;
    const adapter = createBaileysAdapter({} as NodeJS.ProcessEnv, {
      onInbound: async (m) => { inbound.push(m); }, onOwnerMessage: async (m) => { own.push(m); },
      connect: async (_d, ev) => { emit = ev.onMessage; return { lookup: async () => null, sendText: async () => ({}), resolveLid: async () => null, end: () => {} }; },
    });
    await adapter.start();
    emit({ id: 'x1', jid: '919000000009@s.whatsapp.net', fromMe: true, text: 'mine' });
    emit({ id: 'x2', jid: '1@g.us', fromMe: true, text: 'group' });
    await new Promise((r) => setTimeout(r, 20));
    expect(own).toEqual([{ phone: '+919000000009', text: 'mine', messageId: 'x1' }]);
    expect(inbound).toEqual([]);
    await adapter.stop();
  });
});
