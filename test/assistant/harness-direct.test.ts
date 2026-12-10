/** Unit 13: one sentence sets up the right agents. Real chat route and tools, scripted model, fake adapters, no network. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { buildWorld, type Tenant, type World } from '../helpers-isolation.js';
import { call, resolved, scripted, step, text, type Chunk } from './helpers.js';
import { acceptInbound, processInbound } from '../../src/messaging/intake.js';
import { runReplies } from '../../src/replies/run.js';
import { getSetting, listSettings, settingFor } from '../../src/replies/store.js';
import { scoped } from '../../src/tenancy/scope.js';
import { composePacks } from '../../src/assistant/packs/index.js';
import { ON_DEMAND } from '../../src/assistant/tools/catalog.js';
import type { ModelResolution } from '../../src/assistant/engine/provider.js';
import type { LLM } from '../../src/llm/types.js';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

let w: World; let A: Tenant; let B: Tenant;
let model: ReturnType<typeof scripted> = scripted([step(text('ok'))]);
const rm = (): ModelResolution => ({ ok: true, value: resolved(model) });
const prompts: string[] = [];
const replyModel: LLM = { async generate(r) { prompts.push(JSON.stringify(r)); return { text: JSON.stringify({ action: 'reply', body: 'Happy to help. When suits you?' }), toolCalls: [] }; } };

beforeAll(async () => {
  w = await buildWorld({ sending: 'free', app: { replyModel, assistant: { resolveModel: rm } } });
  A = w.A; B = w.B;
});
afterAll(async () => { await w?.close(); });

async function say(t: Tenant, message: string, steps: Chunk[][]) {
  model = scripted(steps);
  const r = await w.call('POST', `/api/v1/workspaces/${t.wsId}/assistant/stream`, t.users.owner, { message });
  expect(r.status).toBe(200);
  return (await r.text()).split('\n\n').filter((f) => f.startsWith('data: {')).map((f) => JSON.parse(f.slice(6)) as any);
}
const approve = async (t: Tenant, id: string) => {
  const r = await w.call('POST', `/api/v1/workspaces/${t.wsId}/assistant/approvals/${id}/decision`, t.users.owner, { decision: 'approve' });
  const body = (await r.json()) as any;
  expect(r.status, JSON.stringify(body)).toBe(200);
  return body;
};
const db = (t: Tenant) => scoped(w.app.db, t.wsId);

describe('"set up a responder"', () => {
  it('creates a running responder on one approval, and nothing before it', async () => {
    const chunks = await say(A, 'set up a responder', [step([call('r1', 'set_replies', { enabled: true })], 'tool-calls'), step(text('It is waiting for your OK.'))]);
    expect(chunks.some((c) => c.type === 'tool-approval-request')).toBe(true);
    expect(await getSetting(db(A), null)).toBeNull();
    await approve(A, 'r1');
    expect(await getSetting(db(A), null)).toMatchObject({ responder: true, enabled: true, audience: 'everyone', autonomy: 'acts_alone', agentName: 'Responder' });
    expect(await getSetting(db(B), null)).toBeNull();
  });
});

describe('"call these people, then chat and close them"', () => {
  const plan = (leadId: string) => ({
    name: 'Call and close', steps: [{ kind: 'voice', text: 'Call {first_name} about the offer' }], audienceLeadIds: [leadId],
    window: { from: '00:00', to: '23:59', days: 'every_day' },
    replies: { closedWhen: 'they book a demo', instructions: 'Be warm.' },
  });

  it('shows the whole job on one card and creates a caller that also holds the written conversation', async () => {
    const lead = B.leads[0]!;
    await say(B, 'call Lead 1, then chat with them and close them', [step([call('p1', 'propose_agent', plan(lead.id))], 'tool-calls'), step(text('Here is the plan.'))]);
    const draft = (await w.app.db.query<any>(`SELECT id, spec FROM assistant_agent_drafts WHERE workspace_id=$1 AND status='open'`, [B.wsId]))[0];
    expect(draft.spec.replies).toMatchObject({ closedWhen: 'they book a demo' });

    const chunks = await say(B, 'launch it', [step([call('l1', 'launch_agent', { draftId: draft.id, overrideBlockers: ['channel_not_connected_voice', 'nothing_would_send'] })], 'tool-calls'), step(text('Waiting for your OK.'))]);
    const card = JSON.stringify(chunks.filter((c) => c.type === 'data-start_card'));
    expect(card).toContain('Written replies');
    expect(card).toContain('they book a demo');
    expect((await listSettings(db(B))).length).toBe(0);

    await approve(B, 'l1');
    const settings = await listSettings(db(B));
    expect(settings).toHaveLength(1);
    expect(settings[0]).toMatchObject({ responder: false, enabled: true, audience: 'campaigns', channels: ['email', 'whatsapp'] });
    expect(settings[0]!.instructions).toContain('Be warm.');
    expect(settings[0]!.instructions).toContain('they book a demo');
    const agent = (await w.app.db.query<any>(`SELECT status, channels FROM agents WHERE workspace_id=$1 AND id=$2`, [B.wsId, settings[0]!.agentId]))[0];
    expect(agent).toMatchObject({ status: 'running', channels: ['call'] });
    const enrolled = await w.app.db.query<any>(`SELECT lead_id FROM agent_enrollments WHERE workspace_id=$1 AND agent_id=$2`, [B.wsId, settings[0]!.agentId]);
    expect(enrolled.map((e) => e.lead_id)).toEqual([lead.id]);
  });

  it('answers that person when they write after the call, with the goal in front of the reply agent', async () => {
    const lead = B.leads[0]!;
    const setting = (await listSettings(db(B)))[0]!;
    const e = (await w.app.runtime.get(B.wsId)).engine;
    w.setNow(w.nowMs() + 60_000);
    await e.log(lead.id, 'call_placed', 'voice', 'out', { agentId: setting.agentId });
    expect((await settingFor(db(B), lead.id, 'whatsapp'))?.agentId).toBe(setting.agentId);
    prompts.length = 0;
    w.setNow(w.nowMs() + 60_000);
    await acceptInbound(e, { channel: 'whatsapp', phone: lead.phone, text: 'I got your call, tell me more' });
    await processInbound(e);
    await e.sdb.query(`UPDATE reply_runs SET due_at='2000-01-01' WHERE workspace_id=$WS AND status='pending'`);
    await runReplies(e);
    expect(prompts.join(' ')).toContain('they book a demo');
    const sent = await w.app.db.query<any>(`SELECT payload FROM events WHERE workspace_id=$1 AND lead_id=$2 AND kind='message_sent' AND jsonb_exists(payload,'replyRunId')`, [B.wsId, lead.id]);
    expect(sent[0]?.payload.agentId).toBe(setting.agentId);
  });

  it('tells the model that a new call script needs our team', async () => {
    await say(A, 'plan a call to Lead 2', [step([call('p2', 'propose_agent', plan(A.leads[1]!.id))], 'tool-calls'), step(text('Planned.'))]);
    expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).toContain('new call script');
  });
});

describe('tools load for the request', () => {
  const offered = (i: number) => (model.doStreamCalls[i]!.tools ?? []).map((t: any) => t.name as string);

  it('names only tools that exist', () => {
    const { registry } = composePacks();
    for (const g of ON_DEMAND) for (const name of g.tools) expect(registry.has(name), name).toBe(true);
  });

  it('leaves specialised tools out of an unrelated request but keeps everyday ones', async () => {
    await say(A, 'pause my agent please', [step(text('ok'))]);
    expect(offered(0)).toEqual(expect.arrayContaining(['pause_agent', 'propose_agent', 'set_replies', 'find_tools', 'report_gap', 'voice_status']));
    expect(offered(0)).not.toContain('find_prospects');
    expect(offered(0)).toEqual(expect.arrayContaining(['enrich_people', 'list_calls']));
  });

  it('includes them when the request is about them', async () => {
    await say(A, 'find dental clinics in Pune', [step(text('ok'))]);
    expect(offered(0)).toContain('find_prospects');
    await w.app.db.query(`INSERT INTO prospect_searches (workspace_id, id, user_id, query, location, status, requested_count, created_at, expires_at) VALUES ($1,'ps1',$2,'dentists','Delhi','open',10,$3::timestamptz,$3::timestamptz + interval '7 days')`, [A.wsId, A.users.owner.id, new Date(w.nowMs()).toISOString()]);
    await say(A, 'only the ones in Saket', [step(text('ok'))]);
    expect(offered(0)).toContain('refine_prospects');
  });

  it('loads them on the next step when Nimbus asks for them', async () => {
    await say(B, 'mujhe naye grahak chahiye', [step([call('f1', 'find_tools', { need: 'find new businesses' })], 'tool-calls'), step(text('ok'))]);
    expect(offered(0)).not.toContain('find_prospects');
    expect(offered(1)).toContain('find_prospects');
    expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).toContain('search credits');
  });

  it('loads everything when nothing matches, and points at report_gap', async () => {
    await say(B, 'please do the thing', [step([call('f2', 'find_tools', { need: 'zzz qqq' })], 'tool-calls'), step(text('ok'))]);
    expect(offered(1)).toContain('find_prospects');
    expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).toContain('report_gap');
  });
});
