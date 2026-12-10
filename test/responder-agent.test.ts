/** Unit 11.4: a responder is a normal agent. Real app, PGlite, fake model and adapters, no network. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { buildWorld, type Tenant, type World } from './helpers-isolation.js';
import { acceptInbound, processInbound } from '../src/messaging/intake.js';
import { runReplies } from '../src/replies/run.js';
import { getSetting, listSettings, saveSetting, settingFor, settingForNewSender } from '../src/replies/store.js';
import { duplicateGroups } from '../src/agents/duplicates.js';
import { whyNotSending } from '../src/agents/diagnose.js';
import { scoped } from '../src/tenancy/scope.js';
import type { LLM } from '../src/llm/types.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

describe('migration 026', () => {
  it('turns a workspace-wide reply setting into a responder agent and keeps its choices', async () => {
    const db = new PGlite();
    const dir = 'src/migrations';
    await db.exec(readFileSync('src/schema.sql', 'utf8'));
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files.filter((f) => f < '026')) await db.exec(readFileSync(`${dir}/${f}`, 'utf8'));
    await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_m','M','m'), ('ws_n','N','n')`);
    await db.query(`INSERT INTO reply_settings (workspace_id, id, agent_id, enabled, autonomy, channels, instructions) VALUES ('ws_m','s1',NULL,true,'asks_first','["email"]','Be brief'), ('ws_n','s2',NULL,false,'acts_alone','["whatsapp"]','')`);
    for (const f of files.filter((f) => f >= '026')) await db.exec(readFileSync(`${dir}/${f}`, 'utf8'));
    const rows = (await db.query<any>(`SELECT s.workspace_id, s.instructions, a.template, a.status, a.autonomy, a.channels, a.name, a.started_at FROM reply_settings s JOIN agents a ON a.workspace_id=s.workspace_id AND a.id=s.agent_id ORDER BY s.workspace_id`)).rows;
    expect(rows[0]).toMatchObject({ template: 'responder', status: 'running', autonomy: 'asks_first', channels: ['email'], name: 'Responder', instructions: 'Be brief' });
    expect(rows[0].started_at).toBeTruthy();
    expect(rows[1]).toMatchObject({ template: 'responder', status: 'paused', channels: ['whatsapp'] });
    await db.close();
  });
});

const calls: string[] = [];
const llm: LLM = { async generate() { calls.push('x'); return { text: JSON.stringify({ action: 'reply', body: 'Hello! How can we help?' }), toolCalls: [] }; } };
let w: World; let A: Tenant; let B: Tenant;
const url = (t: Tenant, p: string) => `/api/v1/workspaces/${t.wsId}${p}`;
const api = async (m: string, p: string, body?: unknown, t: Tenant = A, who: any = t.users.owner) => { const r = await w.call(m, url(t, p), who, body); return { status: r.status, body: (await r.json()) as any }; };
const eng = async (t: Tenant = A) => (await w.app.runtime.get(t.wsId)).engine;
const later = async () => { const e = await eng(); await e.sdb.query(`UPDATE reply_runs SET due_at='2000-01-01' WHERE workspace_id=$WS AND status='pending'`); await runReplies(e); };
let n = 0;
const writeIn = async (phone = `+9190000100${String(++n).padStart(2, '0')}`) => { w.setNow(w.nowMs() + 5 * 60_000); const e = await eng(); await acceptInbound(e, { channel: 'whatsapp', phone, text: `hi ${n}` }); await processInbound(e); await later(); return phone; };
const leadOf = async (phone: string) => (await (await eng()).sdb.query<{ id: string }>(`SELECT id FROM leads WHERE workspace_id=$WS AND phone=$1`, [phone]))[0]!.id;
const newResponder = async (name: string, o: Record<string, unknown> = {}) => (await api('POST', '/agents', { name, template: 'responder', ...o })).body.agent;

beforeAll(async () => {
  w = await buildWorld({ app: { replyModel: llm } }); A = w.A; B = w.B;
});
afterAll(async () => { await w?.close(); });

describe('a responder agent', () => {
  let id = '';
  it('is created from the agents screen, with no steps, sending on its own, and starts', async () => {
    const r = await api('POST', '/agents', { name: 'Front desk', template: 'responder', replies: { instructions: 'Be brief.' } });
    expect(r.status).toBe(201);
    id = r.body.agent.id;
    expect(r.body.agent).toMatchObject({ template: 'responder', status: 'draft', autonomy: 'acts_alone', steps: [], flow: [], channels: ['whatsapp', 'email'] });
    expect(r.body.agent.replies).toMatchObject({ audience: 'everyone', newPeoplePerDay: 200, instructions: 'Be brief.', bookingLink: null });
    expect((await api('PUT', `/agents/${id}/steps`, { steps: ['Send hello'] })).status).toBe(409);
    expect((await api('POST', '/agents', { name: 'Bad', template: 'responder', channels: ['call'] })).status).toBe(400);
    const s = await api('POST', `/agents/${id}/start`);
    expect(s.status).toBe(200);
    expect(s.body.agent).toMatchObject({ status: 'running', replies: { answersNewPeopleOn: ['whatsapp', 'email'] } });
  });

  it('answers a new person and counts it', async () => {
    await writeIn();
    const a = (await api('GET', `/agents/${id}`)).body.agent;
    expect(a.today).toMatchObject({ contacted: 1, replied: 1 });
    expect(a.people).toMatchObject({ inFlow: 1, ever: 1 });
    expect(a.next.text).toMatch(/when someone writes/i);
    const list = (await api('GET', '/agents?state=working')).body.agents;
    expect(list.map((x: any) => x.id)).toContain(id);
    const act = (await api('GET', `/agents/${id}/activity`)).body.events;
    expect(act.some((e: any) => /answered their message/i.test(e.why ?? ''))).toBe(true);
  });

  it('shows in its activity when it hands a conversation to the owner', async () => {
    const e = await eng();
    const lead = await leadOf(`+919000010001`);
    await e.openHandoff(lead, 'The reply agent needs your answer', 'Do you deliver on Sunday?');
    const act = (await api('GET', `/agents/${id}/activity`)).body.events;
    expect(act.some((x: any) => /Front desk asked you to take over/.test(x.why ?? ''))).toBe(true);
    await e.sdb.query(`UPDATE handoffs SET status='resolved' WHERE workspace_id=$WS AND lead_id=$1`, [lead]);
  });

  it('stops when paused, and says why in the diagnosis', async () => {
    await api('POST', `/agents/${id}/pause`);
    const e = await eng();
    expect(await settingForNewSender(e.sdb, 'whatsapp')).toBeNull();
    const row = (await (await import('../src/agents/store.js')).getAgent(e.sdb, id))!;
    expect((await whyNotSending(e.sdb, row, [], e.now())).causes[0]!.code).toBe('paused');
    await api('POST', `/agents/${id}/start`);
    expect((await whyNotSending(e.sdb, { ...row, status: 'running' }, [], e.now())).causes.map((c) => c.code)).not.toContain('nobody_enrolled');
  });

  it('lets the most recently started responder answer new people', async () => {
    const second = await newResponder('Weekend desk');
    w.setNow(w.nowMs() + 1000); // the app clock stands still in tests
    await api('POST', `/agents/${second.id}/start`);
    const e = await eng();
    expect((await settingForNewSender(e.sdb, 'whatsapp'))!.agentId).toBe(second.id);
    expect((await api('GET', `/agents/${id}`)).body.agent.replies.answersNewPeopleOn).toEqual([]);
    expect((await duplicateGroups(e.sdb)).flat().map((a) => a.id)).not.toContain(second.id);
    await api('DELETE', `/agents/${second.id}`);
    expect((await settingForNewSender(e.sdb, 'whatsapp'))!.agentId).toBe(id);
  });

  it('asking first: the approved reply counts for the agent, and switching to sending on its own releases what waits', async () => {
    await api('PATCH', `/agents/${id}`, { autonomy: 'asks_first' });
    const e = await eng();
    const p1 = await writeIn(); const p2 = await writeIn();
    const waiting = await e.sdb.query<{ id: string; lead_id: string }>(`SELECT id, lead_id FROM approvals WHERE workspace_id=$WS AND status='pending' AND lead_id = ANY($1::text[])`, [[await leadOf(p1), await leadOf(p2)]]);
    expect(waiting).toHaveLength(2);
    await e.approve(Number(waiting[0]!.id));
    const sentBy = async (lead: string) => (await e.sdb.query<{ a: string | null }>(`SELECT payload->>'agentId' AS a FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_sent'`, [lead]))[0]?.a;
    expect(await sentBy(waiting[0]!.lead_id)).toBe(id);
    const r = await api('PATCH', `/agents/${id}`, { autonomy: 'acts_alone' });
    expect(r.body.autonomyChange).toMatchObject({ released: 1 });
    // released at the same moment as the one above: the spacing rule only delays it
    const asked = calls.length;
    w.setNow(w.nowMs() + 5 * 60_000); await later();
    expect(await sentBy(waiting[1]!.lead_id)).toBe(id);
    expect(calls).toHaveLength(asked); // the approved text goes out as it is, never rewritten
  });

  it('saves who is answered through the agent route, and checks the values', async () => {
    const r = await api('PATCH', `/agents/${id}`, { replies: { audience: 'contacts', newPeoplePerDay: 5, instructions: 'Short.', bookingLink: 'https://example.com/book' }, channels: ['whatsapp'] });
    expect(r.body.agent).toMatchObject({ channels: ['whatsapp'], replies: { audience: 'contacts', newPeoplePerDay: 5, bookingLink: 'https://example.com/book' } });
    for (const bad of [{ audience: 'all' }, { newPeoplePerDay: -1 }, { bookingLink: 'javascript:alert(1)' }, { instructions: 5 }]) expect((await api('PATCH', `/agents/${id}`, { replies: bad })).status).toBe(400);
    await api('PATCH', `/agents/${id}`, { replies: { audience: 'everyone' } });
  });

  it('an outreach agent answers only people it contacted, only while running with the switch on', async () => {
    const e = await eng();
    const out = (await api('POST', '/agents', { name: 'Quote chaser', template: 'follow_up' })).body.agent;
    expect(out.replies).toMatchObject({ enabled: false });
    const lead = A.leads[0]!.id;
    await e.log(lead, 'message_sent', 'whatsapp', 'out', { body: 'About your quote', agentId: out.id, tag: `agent:${out.id}` });
    await api('POST', `/agents/${out.id}/start`);
    expect((await settingFor(e.sdb, lead, 'whatsapp'))!.agentId).toBe(id);
    await api('PATCH', `/agents/${out.id}`, { replies: { enabled: true, instructions: 'About quotes.' } });
    expect((await settingFor(e.sdb, lead, 'whatsapp'))!.agentId).toBe(out.id);
    expect((await settingFor(e.sdb, A.leads[1]!.id, 'whatsapp'))!.agentId).toBe(id);
    expect((await settingForNewSender(e.sdb, 'whatsapp'))!.agentId).toBe(id);
    await api('POST', `/agents/${out.id}/pause`);
    expect((await settingFor(e.sdb, lead, 'whatsapp'))!.agentId).toBe(id);
  });

  it('saving with no agent edits the responder, and makes one when there is none', async () => {
    const e = await eng(B);
    expect(await getSetting(e.sdb, null)).toBeNull();
    const s = await saveSetting(e.sdb, { agentId: null, enabled: true, audience: 'everyone', newPeoplePerDay: 200, autonomy: 'acts_alone', instructions: '', channels: ['email'], bookingLink: null }, e.now());
    await saveSetting(e.sdb, { ...s, agentId: null, enabled: false }, e.now());
    expect((await listSettings(e.sdb)).map((x) => [x.responder, x.enabled, x.channels])).toEqual([[true, false, ['email']]]);
  });

  it('another business cannot read or change it', async () => {
    for (const [m, p, body] of [['GET', `/agents/${id}`, undefined], ['PATCH', `/agents/${id}`, { replies: { instructions: 'stolen' } }]] as const) {
      const r = await w.call(m, url(A, p), B.users.owner, body);
      expect(r.status).toBe(404);
    }
    expect((await api('PATCH', `/agents/${id}`, { replies: { instructions: 'x' } }, B)).status).toBe(404);
    expect((await scoped(w.app.engine.db, A.wsId).query<{ i: string }>(`SELECT instructions AS i FROM reply_settings WHERE workspace_id=$WS AND agent_id=$1`, [id]))[0]!.i).toBe('Short.');
  });
});
