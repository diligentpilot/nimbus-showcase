/**
 * Live failure (owner chat, 2026-11-26): the first agent for a person finished, and every LATER agent launched for the same
 * person "started" with nobody in it, because a unique index on (workspace_id, lead_id) across ALL enrollments let one finished
 * row block every later agent, and the conflict was swallowed. Now (migration 014): that index is gone, people may be in several agents,
 * and anyone who cannot be enrolled (already in THIS agent) is reported with a reason; being in another agent only adds a heads-up.
 */
import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { defaultPolicy } from '../src/policy.js';
import { runAgents, enrollLeadsDetailed } from '../src/agents/runner.js';
import { DEFAULT_SCHEDULE, normalizeSteps } from '../src/agents/model.js';
import { insertAgent, getAgent } from '../src/agents/store.js';

const T0 = Date.parse('2026-11-02T05:00:00Z'); // Monday 10:30 IST, inside the agent window
const MIN = 60_000;

async function world() {
  const db = await openDb();
  await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_a','ws_a','ws_a')`);
  let clock = T0;
  const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
  const engine = new Engine({ db, workspaceId: 'ws_a', adapters, now: () => new Date(clock), approval: 'off', policy: { ...defaultPolicy } });
  const l = await engine.createLead({ name: 'Prakhar', phone: '+919876510001', email: 'p@example.com', consent: 'existing_contact', attrs: {}, wakeups: false } as never);
  const st = normalizeSteps([{ text: 'Hi {first_name}', kind: 'whatsapp' }, { text: 'Hi again', kind: 'whatsapp', delayMinutes: 2 }]);
  if (!st.ok) throw new Error(st.error);
  const agent = async (id: string, name: string) => {
    await insertAgent(engine.sdb, { id, name, template: 'custom', status: 'running', autonomy: 'acts_alone', goal: '', schedule: DEFAULT_SCHEDULE, channels: ['whatsapp'], allowedTools: [], stopRules: { booked: false, optedOut: true, replied: false, onlyLeads: [l.id] }, budgetInr: 5000 }, st.steps, new Date(clock));
    return (await getAgent(engine.sdb, id))!;
  };
  const enrol = async (id: string) => enrollLeadsDetailed(engine, (await getAgent(engine.sdb, id))!, st.steps, [l.id]);
  const sent = async () => (await engine.sdb.query(`SELECT 1 FROM events WHERE workspace_id=$WS AND kind='message_sent'`)).length;
  return { db, engine, lead: l, agent, enrol, sent, advance: (ms: number) => (clock += ms), run: () => runAgents(engine, {}) };
}

describe('a later agent can take a person whose earlier agent finished', () => {
  it('reproduces the owner failure: agent 1 finishes, agent 2 for the same person enrols him and sends', async () => {
    const w = await world();
    await w.agent('ag1', 'First agent');
    expect((await w.enrol('ag1')).enrolled).toBe(1);
    await w.run(); w.advance(2 * MIN + 1000); await w.run();
    const e1 = await w.engine.sdb.query<{ state: string }>(`SELECT state FROM agent_enrollments WHERE workspace_id=$WS AND agent_id='ag1'`);
    expect(e1[0]!.state).toBe('done');
    const sentAfterFirst = await w.sent();
    expect(sentAfterFirst).toBe(2);

    await w.agent('ag2', 'Second agent');
    const r = await w.enrol('ag2');
    expect(r.enrolled).toBe(1);
    expect(r.skipped).toEqual([]);
    w.advance(3 * MIN); await w.run(); // past the account's 2-minute WhatsApp gap
    expect(await w.sent()).toBe(sentAfterFirst + 1); // the second agent really sends
  });

  it('a person who is ACTIVE in another agent is still enrolled, with a heads-up (people are free to be in several agents)', async () => {
    const w = await world();
    await w.agent('ag1', 'Busy agent');
    expect((await w.enrol('ag1')).enrolled).toBe(1);
    await w.agent('ag2', 'Late agent');
    const r = await w.enrol('ag2');
    expect(r.enrolled).toBe(1);
    expect(r.skipped).toEqual([]);
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toMatch(/also in the agent "Busy agent"/);
  });

  it('enrolling the same person twice in the same agent says so', async () => {
    const w = await world();
    await w.agent('ag1', 'Only agent');
    await w.enrol('ag1');
    const again = await w.enrol('ag1');
    expect(again.enrolled).toBe(0);
    expect(again.skipped[0]!.reason).toMatch(/already in this agent/);
  });

  it('the database allows a person in several agents at once and keeps history', async () => {
    const w = await world();
    await w.agent('ag1', 'A'); await w.agent('ag2', 'B');
    await w.enrol('ag1');
    expect((await w.enrol('ag2')).enrolled).toBe(1);
    await w.engine.sdb.query(`UPDATE agent_enrollments SET state='stopped', stop_reason='manual', next_run_at=NULL WHERE workspace_id=$WS AND agent_id='ag1'`);
    const rows = await w.engine.sdb.query(`SELECT agent_id, state FROM agent_enrollments WHERE workspace_id=$WS ORDER BY agent_id`);
    expect(rows).toEqual([{ agent_id: 'ag1', state: 'stopped' }, { agent_id: 'ag2', state: 'active' }]);
    // the same person cannot be in the SAME agent twice
    await expect(w.engine.sdb.query(`INSERT INTO agent_enrollments (workspace_id, agent_id, lead_id, current_step, state, next_run_at, enrolled_at, updated_at) VALUES ($WS,'ag2',$1,0,'active',now(),now(),now())`, [w.lead.id])).rejects.toBeTruthy();
  });
});
