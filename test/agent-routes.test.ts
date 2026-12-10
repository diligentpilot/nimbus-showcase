/** Unit 3.2: agent routes (shapes, validation, role matrix, audit) and the runner wired into the runtime tick. Real app, PGlite, fake adapters, no network. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { buildWorld, type Tenant, type World } from './helpers-isolation.js';
import type { FakeAdapter } from '../src/channels/fake.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let w: World; let A: Tenant; let B: Tenant;
const WS = (p = '') => `/api/v1/workspaces/${A.wsId}${p}`;
const call = async (m: string, p: string, who: any, body?: unknown) => { const r = await w.call(m, WS(p), who, body); return { status: r.status, body: (await r.json()) as any }; };
const wa = async () => (await w.app.runtime.get(A.wsId)).channels.adapters.whatsapp as FakeAdapter;

const AGENT_KEYS = ['archived', 'people', 'lastSendAt', /* INTENTIONALLY CHANGED (unit 6.11): the Agents page shows the real state */ 'id', 'name', 'template', 'status', 'autonomy', 'goal', 'schedule', 'channels', 'allowedTools', 'budget', 'today', 'steps', 'flow', 'window', 'stopRules', 'createdAt', 'daily', 'meetingsThisWeek', 'spend7dInr', 'health', 'next', 'pacing', 'warnings'];

beforeAll(async () => { w = await buildWorld(); A = w.A; B = w.B; });
afterAll(async () => { await w?.close(); });

describe('agent templates and create', () => {
  it('lists the templates the web expects', async () => {
    const r = await call('GET', '/agent-templates', A.users.viewer);
    expect(r.status).toBe(200);
    expect(r.body.templates.map((t: any) => t.id)).toEqual(['lead_outreach', 'follow_up', 'reminders', 'custom', 'responder']);
    for (const t of r.body.templates) expect(Object.keys(t).sort()).toEqual(['defaultSteps', 'description', 'id', 'name']);
    expect(r.body.templates[0].defaultSteps.length).toBeGreaterThanOrEqual(3);
  });

  it('creates a draft agent from a template with its default steps, flow and the full web Agent shape', async () => {
    const r = await call('POST', '/agents', A.users.member, { name: 'Shape Check', template: 'lead_outreach' });
    expect(r.status).toBe(201);
    const a = r.body.agent;
    expect(Object.keys(a).sort()).toEqual([...AGENT_KEYS, 'replies'].sort()); // how it answers: on a single agent only
    expect(a).toMatchObject({ name: 'Shape Check', template: 'lead_outreach', status: 'draft', autonomy: 'acts_alone', channels: ['whatsapp', 'call', 'email'], schedule: 'Every day, 10 am to 6 pm IST',
      window: { days: 'every_day', from: '10:00', to: '18:00' }, stopRules: { booked: true, optedOut: true, replied: false }, budget: { usedInr: 0, limitInr: 500, period: 'day' },
      today: { contacted: 0, replied: 0, meetings: 0 }, meetingsThisWeek: 0, spend7dInr: 0, health: { score: 100 } });
    expect(a.steps.map((s: any) => [s.kind, s.timing ?? null])).toEqual([['whatsapp', null], ['voice', null], ['email', null]]);
    expect(a.steps[1].delayMinutes).toBe(2880);
    expect(a.daily.contacted).toHaveLength(14); expect(a.daily.replied).toHaveLength(14);
    expect(a.flow.map((n: any) => [n.id, n.kind, n.count])).toEqual([['n1', 'trigger', 0], ['n2', 'message', 0], ['n3', 'call', 0], ['n4', 'message', 0], ['n5', 'end', 0]]);
    expect(a.allowedTools).toEqual(['Send WhatsApp', 'Place voice call', 'Send email', 'Read contacts']);
    expect((await call('GET', `/agents/${a.id}`, A.users.viewer)).body.agent).toEqual(a);
  });

  it('accepts custom steps, channels, autonomy, window and budget, and rejects bad input', async () => {
    const r = await call('POST', '/agents', A.users.member, {
      name: 'Custom', template: 'custom', autonomy: 'acts_alone', goal: 'Sell more', channels: ['email'], budget: { limitInr: 120 },
      window: { days: 'weekdays', from: '09:30', to: '17:00' }, steps: ['Send an email to introduce us', 'If no reply in 3 days, send an email reminder'],
    });
    expect(r.status).toBe(201);
    expect(r.body.agent).toMatchObject({ autonomy: 'acts_alone', goal: 'Sell more', channels: ['email'], budget: { limitInr: 120 }, schedule: 'Weekdays, 9:30 am to 5 pm IST' });
    expect(r.body.agent.steps.map((s: any) => s.kind)).toEqual(['email', 'email']);
    for (const [body, err] of [
      [{ template: 'custom' }, 'name_required'], [{ name: 'x', template: 'nope' }, 'unknown_template'], [{ name: 'x', template: 'custom', steps: [] }, 'steps_required'],
      [{ name: 'x', template: 'custom', steps: [''] }, 'step_text_required'], [{ name: 'x', template: 'custom', channels: ['fax'] }, 'invalid_channels'],
      [{ name: 'x', template: 'custom', autonomy: 'wild' }, 'invalid_autonomy'], [{ name: 'x', template: 'custom', window: { from: '25:00' } }, 'invalid_window_time'],
      [{ name: 'x', template: 'custom', budget: -4 }, 'invalid_budget'], [{ name: 'x', template: 'custom', stopRules: { booked: 'yes' } }, 'invalid_stop_rules'],
    ] as const) {
      const bad = await call('POST', '/agents', A.users.member, body);
      expect([bad.status, bad.body.error], JSON.stringify(body)).toEqual([400, err]);
    }
  });
});

describe('edit, steps, start and pause', () => {
  let id: string;
  beforeAll(async () => { id = (await call('POST', '/agents', A.users.member, { name: 'Editable', template: 'lead_outreach' })).body.agent.id; });

  it('PATCH changes the settings the Agent screen edits and validates them', async () => {
    const r = await call('PATCH', `/agents/${id}`, A.users.member, {
      name: 'Renamed', goal: 'New goal', autonomy: 'acts_alone', window: { days: 'mon_sat', from: '11:00', to: '19:30' }, stopRules: { replied: true },
      budget: { usedInr: 999, limitInr: 250, period: 'day' }, channels: ['whatsapp', 'email'], schedule: 'ignored text',
    });
    expect(r.status).toBe(200);
    expect(r.body.agent).toMatchObject({ name: 'Renamed', goal: 'New goal', autonomy: 'acts_alone', schedule: 'Monday to Saturday, 11 am to 7:30 pm IST', stopRules: { booked: true, optedOut: true, replied: true },
      budget: { usedInr: 0, limitInr: 250 }, channels: ['whatsapp', 'email'], allowedTools: ['Send WhatsApp', 'Send email', 'Read contacts'] });
    for (const [body, err] of [[{ name: '  ' }, 'name_required'], [{ status: 'draft' }, 'invalid_status'], [{ window: { days: 'sometimes' } }, 'invalid_window_days'], [{ budget: 'lots' }, 'invalid_budget'], [{ channels: [] }, 'invalid_channels']] as const) {
      const bad = await call('PATCH', `/agents/${id}`, A.users.member, body);
      expect([bad.status, bad.body.error], JSON.stringify(body)).toEqual([400, err]);
    }
    expect((await call('PATCH', '/agents/nope', A.users.member, { name: 'x' })).status).toBe(404);
  });

  it('PUT steps replaces the plan and the flow follows; bad steps change nothing', async () => {
    const r = await call('PUT', `/agents/${id}/steps`, A.users.member, { steps: [
      { id: 'a', text: 'Send a WhatsApp intro', kind: 'whatsapp', timing: 'Day 1' }, { id: 'b', text: 'Wait a day', kind: 'wait', timing: '1 day' }, { id: 'c', text: 'Send an email', kind: 'email', timing: 'Day 3' }] });
    expect(r.status).toBe(200);
    expect(r.body.agent.steps).toEqual([{ id: 'a', text: 'Send a WhatsApp intro', kind: 'whatsapp', timing: 'Day 1', delayMinutes: 0 }, { id: 'b', text: 'Wait a day', kind: 'wait', timing: '1 day', delayMinutes: 1440 }, { id: 'c', text: 'Send an email', kind: 'email', timing: 'Day 3', delayMinutes: 2880 }]);
    expect(r.body.agent.flow.map((n: any) => n.kind)).toEqual(['trigger', 'message', 'wait', 'message', 'end']);
    expect((await call('PUT', `/agents/${id}/steps`, A.users.member, { steps: [] })).body.error).toBe('steps_required');
    expect((await call('PUT', `/agents/${id}/steps`, A.users.member, { steps: 'x' })).body.error).toBe('invalid_steps');
    expect((await call('GET', `/agents/${id}`, A.users.viewer)).body.agent.steps).toHaveLength(3);
  });

  it('start and pause flip the status (idempotent), and PATCH status does the same', async () => {
    expect((await call('POST', `/agents/${id}/start`, A.users.member, {})).body.agent.status).toBe('running');
    expect((await call('POST', `/agents/${id}/start`, A.users.member, {})).body.agent.status).toBe('running');
    expect((await call('POST', `/agents/${id}/pause`, A.users.member, {})).body.agent.status).toBe('paused');
    expect((await call('PATCH', `/agents/${id}`, A.users.member, { status: 'running' })).body.agent.status).toBe('running');
    expect((await call('GET', '/agents', A.users.viewer)).body.agents.find((x: any) => x.id === id).status).toBe('running');
    await call('POST', `/agents/${id}/pause`, A.users.member, {});
  });
});

describe('the runner on the runtime tick', () => {
  let id: string; let leadId: string;
  beforeAll(async () => {
    id = (await call('POST', '/agents', A.users.member, { name: 'Tick Agent', template: 'lead_outreach', autonomy: 'acts_alone', budget: { limitInr: 50 } })).body.agent.id;
    // only this agent should take new leads; the earlier test agents are paused or drafts
    await call('POST', `/agents/${id}/start`, A.users.member, {});
  });

  it('enrolls a new lead, sends step 1 in dry-run through the policy gate, and the screens show it', async () => {
    const eng = (await w.app.runtime.get(A.wsId)).engine;
    leadId = (await eng.createLead({ name: 'Tick Lead', company: 'Tick Co', email: 'tick@example.com', phone: '+919876543299', consent: 'existing_contact' })).id;
    await w.app.runtime.tick();
    await w.app.runtime.idle();
    const sent = (await wa()).sent.filter((s) => s.lead.id === leadId);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toContain('When a new lead arrives'); // no LLM here: the step text is the template
    const a = (await call('GET', `/agents/${id}`, A.users.viewer)).body.agent;
    expect(a.today.contacted).toBe(1);
    expect(a.budget.usedInr).toBe(1);
    expect(a.flow.find((n: any) => n.id === 'n1').count).toBeGreaterThanOrEqual(1);
    expect(a.flow.find((n: any) => n.id === 'n3').count).toBeGreaterThanOrEqual(1); // waiting at step 2 (the call)
    expect(a.daily.contacted[13]).toBe(1);
    const at = await call('GET', `/agents/${id}/flow/n3/people`, A.users.viewer);
    expect(at.body.contacts.map((c: any) => c.id)).toContain(leadId);
    expect(at.body.contacts.find((c: any) => c.id === leadId)).toMatchObject({ agentId: id, agentName: 'Tick Agent' });
    expect((await call('GET', `/agents/${id}/flow/n2/people`, A.users.viewer)).body.contacts.map((c: any) => c.id)).not.toContain(leadId);
    expect((await call('GET', `/agents/${id}/flow/n99/people`, A.users.viewer)).status).toBe(404);
    const act = (await call('GET', `/agents/${id}/activity`, A.users.viewer)).body.events;
    expect(act.map((e: any) => e.text)).toEqual(expect.arrayContaining([expect.stringContaining('Could not send a WhatsApp message to Tick Lead'), expect.stringContaining('started working')]));
    expect(act.find((e: any) => /Could not send a WhatsApp/.test(e.text))).toMatchObject({ agentId: id, channel: 'whatsapp', result: "Not sent: WhatsApp isn't connected" });
    expect(act.find((e: any) => /Could not send a WhatsApp/.test(e.text)).why).toContain('Step 1 of Tick Agent');
    // people endpoints link the agent, and the timeline says so
    const p = await call('GET', `/people/${leadId}`, A.users.viewer);
    expect(p.body.contact).toMatchObject({ agentId: id, agentName: 'Tick Agent', status: 'contacted' });
    expect((await call('GET', `/people/${leadId}/timeline`, A.users.viewer)).body.events.map((e: any) => e.text)).toContain('Tick Agent started working on this person.');
  });

  it('a paused workspace and a paused agent send nothing', async () => {
    const eng = (await w.app.runtime.get(A.wsId)).engine;
    const before = (await wa()).sent.length;
    expect((await call('POST', '/pause', A.users.admin, { paused: true })).status).toBe(200);
    const l2 = (await eng.createLead({ name: 'Paused Lead', email: 'paused@example.com', phone: '+919876543298', consent: 'existing_contact' })).id;
    await w.app.runtime.tick(); await w.app.runtime.idle();
    expect((await wa()).sent.length).toBe(before);
    expect((await w.app.db.query<any>(`SELECT 1 FROM agent_enrollments WHERE lead_id=$1`, [l2])).length).toBe(0);
    await call('POST', '/pause', A.users.admin, { paused: false });
    await call('POST', `/agents/${id}/pause`, A.users.member, {});
    await w.app.runtime.tick(); await w.app.runtime.idle();
    expect((await wa()).sent.length).toBe(before);
    expect((await w.app.db.query<any>(`SELECT 1 FROM agent_enrollments WHERE lead_id=$1`, [l2])).length).toBe(0);
  });

  it('the tick for workspace A never touches workspace B', async () => {
    expect(await w.app.db.query(`SELECT 1 FROM agent_enrollments WHERE workspace_id=$1 AND state <> 'active'`, [B.wsId])).toHaveLength(0);
    expect(Number((await w.app.db.query<any>(`SELECT count(*)::int AS n FROM agent_enrollments WHERE workspace_id=$1`, [B.wsId]))[0].n)).toBe(1); // only the fixture row
  });
});

describe('roles and audit', () => {
  it('viewer reads only; member creates, edits, starts and pauses; only admin deletes', async () => {
    const id = (await call('POST', '/agents', A.users.member, { name: 'Role Check', template: 'custom' })).body.agent.id;
    const writes: [string, string, unknown][] = [['POST', '/agents', { name: 'x', template: 'custom' }], ['PATCH', `/agents/${id}`, { name: 'x' }], ['PUT', `/agents/${id}/steps`, { steps: [{ text: 'x' }] }],
      ['POST', `/agents/${id}/start`, {}], ['POST', `/agents/${id}/pause`, {}], ['DELETE', `/agents/${id}`, undefined]];
    for (const who of [A.users.viewer, { bearer: A.keys.viewer }] as const) {
      for (const [m, p, b] of writes) expect((await call(m, p, who, b)).status, `viewer ${m} ${p}`).toBe(403);
      for (const p of ['/agents', `/agents/${id}`, `/agents/${id}/activity`, `/agents/${id}/flow/n1/people`, '/agent-templates']) expect((await call('GET', p, who)).status, p).toBe(200);
    }
    for (const [m, p, b] of writes.slice(1, 5)) expect((await call(m, p, A.users.member, b)).status, `member ${m} ${p}`).toBe(200);
    expect((await call('DELETE', `/agents/${id}`, A.users.member)).status).toBe(403);
    expect(await w.app.db.query(`SELECT 1 FROM agents WHERE workspace_id=$1 AND id=$2`, [A.wsId, id])).toHaveLength(1);
    expect((await call('DELETE', `/agents/${id}`, A.users.admin)).body).toEqual({ ok: true });
    expect((await call('GET', `/agents/${id}`, A.users.viewer)).status).toBe(404);
    expect((await call('DELETE', `/agents/${id}`, A.users.admin)).status).toBe(404);
  });

  it('deleting an agent unlinks its people but keeps their history; writes are audited', async () => {
    const id = (await call('POST', '/agents', A.users.member, { name: 'Doomed', template: 'custom' })).body.agent.id;
    const lead = A.leads[2]!.id;
    await w.app.db.query(`INSERT INTO agent_enrollments (workspace_id, agent_id, lead_id, state, stop_reason) VALUES ($1,$2,$3,'stopped','booked')`, [A.wsId, id, lead]);
    await w.app.db.query(`UPDATE leads SET attrs = attrs || jsonb_build_object('agent_id', $3::text, 'agent_name', 'Doomed') WHERE workspace_id=$1 AND id=$2`, [A.wsId, lead, id]);
    expect((await call('DELETE', `/agents/${id}`, A.users.owner)).status).toBe(200);
    const c = (await call('GET', `/people/${lead}`, A.users.viewer)).body.contact;
    expect(c.agentId).toBeUndefined();
    expect(c.status).toBe('meeting_booked');
    const log = (await call('GET', '/audit-log?limit=200', A.users.admin)).body.entries.map((e: any) => e.action);
    expect(log).toEqual(expect.arrayContaining(['agent.create', 'agent.update', 'agent.steps', 'agent.start', 'agent.pause', 'agent.delete']));
  });
});
