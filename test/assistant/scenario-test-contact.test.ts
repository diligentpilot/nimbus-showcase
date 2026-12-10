import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { RateLimiter } from '../../src/auth/rate-limit.js';
import { buildWorld, type Tenant, type U, type World } from '../helpers-isolation.js';
import type { ModelResolution } from '../../src/assistant/engine/provider.js';
import { scoped } from '../../src/tenancy/scope.js';
import { insertAgent, getAgent } from '../../src/agents/store.js';
import { enrollLeads } from '../../src/agents/runner.js';
import { DEFAULT_SCHEDULE, normalizeSteps, AGENT_DEFAULTS_VERSION } from '../../src/agents/model.js';
import { specHash, type DraftSpec } from '../../src/assistant/tools/agent-builder.js';
import { call, resolved, step, text, type Chunk } from './helpers.js';

// Unit 6.8 end to end: the owner's real live test ("hi on WhatsApp every 5 minutes, 3 times, to Prakhar") replayed with a scripted model, the REAL tools
// and routes, the fake channel adapters and a clock that moves. The model is scripted but reads what the tools returned, as a real model does.

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let w: World; let A: Tenant;
let model: MockLanguageModelV4 = new MockLanguageModelV4({ provider: 'mock', modelId: 'gemini-test', doStream: async () => ({ stream: simulateReadableStream({ chunks: step(text('ok')) as any, chunkDelayInMs: null }) }) });
const rm = (): ModelResolution => ({ ok: true, value: resolved(model) });
let rl = 0; const tick = () => { rl += 61_000; };
const MIN = 60_000;
const AS = (p: string) => `/api/v1/workspaces/${A.wsId}/assistant/${p}`;
const DAY = 86_400_000;
// Each story runs on its own day at 10:30 IST (the account's WhatsApp limit is per rolling 24 hours, and the clock only moves forward).
let BASE = Date.parse('2026-11-02T05:00:00Z');
const T0 = () => BASE;
const newDay = (k: number) => { BASE = Date.parse('2026-11-02T05:00:00Z') + k * DAY; w.setNow(BASE); };

beforeAll(async () => {
  w = await buildWorld({ app: { assistant: { resolveModel: rm, limiter: new RateLimiter(() => rl) } } }); A = w.A;
  // the world seeds one waiting message for the owner: settle it, so "exactly one thing is waiting" is about this story only
  expect(await (await w.app.runtime.get(A.wsId)).engine.reject(A.approvalId)).toBe(true);
});
afterAll(async () => { await w?.close(); });

const rows = (sql: string, p: unknown[] = []) => w.app.db.query<any>(sql, p);
const count = async (sql: string, p: unknown[] = []) => Number((await rows(sql, p))[0].n);
const engine = async () => (await w.app.runtime.get(A.wsId)).engine;

function dynamic(fn: (n: number, seen: string) => Chunk[]) {
  let n = 0;
  const m = new MockLanguageModelV4({ provider: 'mock', modelId: 'gemini-test', doStream: async (o: any) => ({ stream: simulateReadableStream({ chunks: fn(n++, JSON.stringify(o.prompt)) as any, chunkDelayInMs: null }) }) });
  return Object.assign(m, { steps: () => n });
}
const grab = (seen: string, re: RegExp) => { const m = re.exec(seen.replace(/\\"/g, '"')); if (!m) throw new Error(`not in what the model saw: ${re}`); return m[1]!; };

async function say(who: U, message: string, m: MockLanguageModelV4) {
  tick(); model = m;
  const r = await w.call('POST', AS('stream'), who, { message });
  expect(r.status).toBe(200);
  const body = await r.text();
  const chunks = body.split('\n\n').filter(Boolean).map((f) => f.replace(/^data: /, '')).filter((f) => f !== '[DONE]').map((f) => JSON.parse(f) as any);
  return { chunks, words: chunks.filter((c) => c.type === 'text-delta').map((c) => c.delta).join(''), body, model: m };
}
const toolNames = (m: any) => (m.doStreamCalls[0]?.tools ?? []).map((t: any) => t.name);
const planOf = (name: string, leadId: string, steps: string[] = ['hi', 'hi', 'hi']) => ({
  name, template: 'custom', goal: 'Send hi on WhatsApp three times, five minutes apart.', audienceLeadIds: [leadId],
  steps: steps.map((t, i) => ({ text: t, kind: 'whatsapp', delayMinutes: i === 0 ? 0 : 5 })), // "send hi" -> the server writes "Hi {first_name}"
});
const agentIdOf = async (name: string) => (await rows(`SELECT id FROM agents WHERE workspace_id=$1 AND name=$2`, [A.wsId, name]))[0].id as string;
const getAgentApi = async (who: U, id: string) => ((await (await w.call('GET', `/api/v1/workspaces/${A.wsId}/agents/${id}`, who)).json()) as any).agent;
const sentBodies = async (leadId: string) => (await rows(`SELECT payload FROM events WHERE workspace_id=$1 AND lead_id=$2 AND kind='message_sent' ORDER BY id`, [A.wsId, leadId])).map((r) => r.payload.body as string);

/** The task, the contact, the plan, the Yes/No, the preview, the launch: returns what the owner saw. `own` = the owner says it is their own number. */
async function launch(who: U, o: { name: string; phone: string; agent: string; own: boolean }) {
  const t1 = dynamic((n, seen) => {
    if (n === 0) return step([...text('Let me set that up. '), call(`add_${o.name}`, 'add_contact', { name: o.name, phone: o.phone })], 'tool-calls');
    if (n === 1) {
      const leadId = grab(seen, /"leadId":"([^"]+)"/);
      return step([...text('Here is the plan. '), call(`plan_${o.name}`, 'propose_agent', planOf(o.agent, leadId)),
        ...(o.own ? [call(`own_${o.name}`, 'mark_test_contact', { leadId, name: o.name })] : [call(`ask_${o.name}`, 'confirm_existing_contact', { leadId, name: o.name })])], 'tool-calls');
    }
    return step(text('Done.'));
  });
  const s1 = await say(who, o.own ? `send hi on WhatsApp every 5 minutes, 3 times, to ${o.name} at ${o.phone}. It is my own number` : `send hi on WhatsApp every 5 minutes, 3 times, to ${o.name} at ${o.phone}`, t1);
  const lead = (await rows(`SELECT id, phone, consent FROM leads WHERE workspace_id=$1 AND name=$2`, [A.wsId, o.name]))[0];
  const t2 = dynamic((n, seen) => (n === 0 ? step([...text('Thanks, noted. '), call(`prev_${o.name}`, 'test_run_agent', { draftId: grab(seen, /draft (draft_[a-f0-9]+)/) }), call(`go_${o.name}`, 'launch_agent', { draftId: grab(seen, /draft (draft_[a-f0-9]+)/), overrideBlockers: ['channel_not_connected_whatsapp'] })], 'tool-calls') : step(text('Done.'))));
  const s2 = await say(who, 'yes', t2);
  return { s1, s2, lead, t1, t2, card: s2.chunks.find((c) => c.type === 'data-start_card')!.data };
}

describe('the live story, replayed: hi on WhatsApp every 5 minutes, 3 times, to the owner\'s own number', () => {
  let leadId = ''; let agentId = '';
  beforeAll(() => newDay(0));

  it('the owner says it is their own number: one Yes/No (not two questions), then one "Approve and start" that acts alone; step text is "Hi {first_name}"; the card shows no hold', async () => {
    const who = A.users.member;
    const r = await launch(who, { name: 'Prakhar', phone: '91 9876599001', agent: 'Hi to Prakhar', own: true });
    leadId = r.lead.id;
    // the model could only PROPOSE: the Yes/No is a parked approval card, tamper-proof like confirm_existing_contact
    const ask = r.s1.chunks.find((c) => c.type === 'tool-input-available' && c.toolName === 'request_approval')!;
    expect(ask.input).toMatchObject({ title: 'Is Prakhar your own or a test number? Messages to test numbers can be sent as often as you like.' });
    expect(r.s1.chunks.filter((c) => c.type === 'tool-input-available' && c.toolName === 'request_approval')).toHaveLength(1); // one question, not consent AND test
    // the owner's "yes" was applied by the server as THEIR decision on the parked item
    const att = await rows(`SELECT tool, outcome, args_preview FROM assistant_audit WHERE workspace_id=$1 AND tool='mark_test_contact' ORDER BY id`, [A.wsId]);
    expect(att.map((x) => x.outcome)).toEqual(['pending_approval', 'approved_executed']);
    expect(att[1]!.args_preview).toContain('[chat_confirmation]');
    const row = (await rows(`SELECT attrs, consent FROM leads WHERE workspace_id=$1 AND id=$2`, [A.wsId, leadId]))[0];
    expect(row.attrs.test_contact).toBe(true);
    expect(row.consent).toBe('existing_contact'); // their own number: consent settled by the same decision
    // the card: names resolved, footer on its own line, exact timing, nothing held, the inline switch is there and it is "Send on its own"
    expect(r.card).toMatchObject({ autonomy: 'acts_alone', switchable: true, audience: 'Prakhar' });
    expect(r.card.steps.map((x: any) => x.text)).toEqual(['Hi {first_name}', 'Hi {first_name}', 'Hi {first_name}']);
    expect(r.card.steps.map((x: any) => x.timing)).toEqual(['Right away', '+5 min', '+10 min']);
    expect(r.card.messages.map((m: any) => m.text)).toEqual(['Hi Prakhar\n\nReply STOP to opt out.', 'Hi Prakhar', 'Hi Prakhar']);
    expect(r.card.messages.some((m: any) => m.held)).toBe(false);
    expect(r.card.notes ?? []).toEqual(['Your number can send up to 5 more today.']); // only the account-level capacity line (plan-driven pacing); no hold, no offer
    expect(r.card.testContactOffer).toBeUndefined();
  });

  it('one "yes" starts it; step 1 goes at once, steps 2 and 3 at +5 and +10 minutes, never blocked; no second approval; next-send times are the real ones', async () => {
    const who = A.users.member;
    const t3 = dynamic((n, seen) => (n === 0 ? step(text(`Started. ${grab(seen, /"name":"(Hi to Prakhar)"/)} is running.`)) : step(text('Done.'))));
    const s3 = await say(who, 'yes', t3);
    expect(t3.steps()).toBeLessThanOrEqual(3);
    expect(s3.words).toMatch(/running/);
    agentId = await agentIdOf('Hi to Prakhar');
    expect((await getAgent(scoped(w.app.db, A.wsId), agentId))).toMatchObject({ status: 'running', autonomy: 'acts_alone' });

    await w.app.runtime.tick();
    expect(await sentBodies(leadId)).toEqual(['Hi Prakhar\n\nReply STOP to opt out.']); // names resolved, footer on its own line
    let a = await getAgentApi(who, agentId);
    expect(a.next).toMatchObject({ messageNumber: 2, holds: [], text: 'Next message today 10:35' });
    expect(new Date(a.next.at).getTime()).toBe(T0() + 5 * MIN);
    // Nimbus checks before it claims a schedule: get_agent carries the real next send and "no hold"
    const g = dynamic((n, seen) => (n === 0 ? step([call('g1', 'get_agent', { agentId })], 'tool-calls') : step(text(`Message 2 goes out ${grab(seen, /"text":"(Next message today 10:35)"/)}.`))));
    const sg = await say(who, 'when does the next one go out', g);
    expect(sg.words).toContain('today 10:35');

    w.setNow(T0() + 5 * MIN + 2000); await w.app.runtime.tick();
    w.setNow(T0() + 10 * MIN + 4000); await w.app.runtime.tick();
    expect(await sentBodies(leadId)).toEqual(['Hi Prakhar\n\nReply STOP to opt out.', 'Hi Prakhar', 'Hi Prakhar']);
    expect(await count(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$1 AND lead_id=$2 AND kind='policy_block'`, [A.wsId, leadId])).toBe(0);
    expect(await count(`SELECT count(*)::int AS n FROM approvals WHERE workspace_id=$1 AND lead_id=$2`, [A.wsId, leadId])).toBe(0); // no approval at all
    expect(await count(`SELECT count(*)::int AS n FROM assistant_audit WHERE workspace_id=$1 AND tool='approve_item'`, [A.wsId])).toBe(0);
    a = await getAgentApi(who, agentId);
    expect(a.next.at).toBeNull();
  });
});

// INTENTIONALLY REWRITTEN (plan-driven pacing, 2026-11-26): this story used to prove that an ORDINARY contact's step 2 was held by the 20-hour per-person rule
// (and offered the test-contact fix). Agent sends in a workspace now follow the plan, so the same owner request runs as written for an ordinary contact.
describe('a normal contact: the plan decides the timing, nothing is held', () => {
  beforeAll(() => newDay(2));
  it('3 WhatsApp messages 5 minutes apart all go out for an ordinary (not test) contact; the start card holds nothing and offers no workaround; get_agent says so', async () => {
    const who = A.users.member;
    const r = await launch(who, { name: 'Meera', phone: '91 9000000042', agent: 'Hi to Meera', own: false });
    expect(r.card.notes.join(' ')).not.toMatch(/held by your sending rules|20 hours|test contact/);
    expect(r.card.messages.some((m: any) => m.held)).toBe(false);
    expect(r.card.testContactOffer).toBeUndefined();
    expect((await rows(`SELECT attrs FROM leads WHERE workspace_id=$1 AND id=$2`, [A.wsId, r.lead.id]))[0].attrs.test_contact).toBeUndefined();

    await say(who, 'yes', dynamic(() => step(text('Started.'))));
    const id = await agentIdOf('Hi to Meera');
    await w.app.runtime.tick();
    expect((await sentBodies(r.lead.id)).length).toBe(1);
    w.setNow(T0() + 5 * MIN + 2000); await w.app.runtime.tick();
    expect((await sentBodies(r.lead.id)).length).toBe(2);
    w.setNow(T0() + 10 * MIN + 4000); await w.app.runtime.tick();
    expect((await sentBodies(r.lead.id)).length).toBe(3);
    expect(await count(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$1 AND lead_id=$2 AND kind='policy_block'`, [A.wsId, r.lead.id])).toBe(0);
    const api = await getAgentApi(who, id);
    expect(api.next.holds).toEqual([]);
    expect((await rows(`SELECT attrs FROM leads WHERE workspace_id=$1 AND id=$2`, [A.wsId, r.lead.id]))[0].attrs.test_contact).toBeUndefined();
  });
});

describe('one approval, natural language; switching autonomy releases the queue', () => {
  beforeAll(() => newDay(4));
  it('"approve it and let the agent send it without my approval" approves the queued message, switches the agent, and the model cannot park a second approval', async () => {
    const who = A.users.member;
    const eng = await engine(); const db = scoped(w.app.db, A.wsId);
    const lead = await eng.createLead({ name: 'Own Number', phone: '+919876500777', consent: 'existing_contact', attrs: {}, wakeAt: null });
    const st = normalizeSteps([{ text: 'Hi {first_name}', kind: 'whatsapp' }, { text: 'Hi {first_name}', kind: 'whatsapp', delayMinutes: 5 }]); if (!st.ok) throw new Error(st.error);
    await insertAgent(db, { id: 'ag_old_draft', name: 'Asks first agent', template: 'custom', status: 'running', autonomy: 'asks_first', goal: '', schedule: DEFAULT_SCHEDULE, channels: ['whatsapp'], allowedTools: [], stopRules: { booked: true, optedOut: true, replied: false, onlyLeads: [lead.id] }, budgetInr: 500 }, st.steps, new Date(w.nowMs()));
    await enrollLeads(eng, (await getAgent(db, 'ag_old_draft'))!, st.steps, [lead.id]);
    await w.app.runtime.tick();
    const queued = await rows(`SELECT id, status FROM approvals WHERE workspace_id=$1 AND lead_id=$2`, [A.wsId, lead.id]);
    expect(queued).toHaveLength(1); expect(queued[0].status).toBe('pending');
    expect(await sentBodies(lead.id)).toEqual([]);

    const m = dynamic((n, seen) => (n === 0 ? step(text(`Done. ${/switched/.test(seen) ? 'It now sends on its own.' : ''}`)) : step(text('ok'))));
    const s = await say(who, 'approve it and let the agent send it without my approval', m);
    expect(m.steps()).toBe(1); // the model only has to say what happened
    expect(toolNames(m)).not.toContain('approve_item'); // it cannot park a second approval for something already decided
    expect((await rows(`SELECT status FROM approvals WHERE workspace_id=$1 AND id=$2`, [A.wsId, queued[0].id]))[0].status).toBe('approved');
    expect(await sentBodies(lead.id)).toEqual(['Hi Own\n\nReply STOP to opt out.']);
    expect((await getAgent(db, 'ag_old_draft'))!.autonomy).toBe('acts_alone');
    expect(s.chunks.some((c) => c.type === 'approval-decided' && c.decision === 'approved')).toBe(true);
    const au = await rows(`SELECT tool, outcome, args_preview FROM assistant_audit WHERE workspace_id=$1 AND tool IN ('approve_draft','set_agent_autonomy') ORDER BY id`, [A.wsId]);
    expect(au.map((r) => r.tool)).toEqual(['approve_draft', 'set_agent_autonomy']);
    expect(au.every((r) => r.args_preview.includes('[chat_confirmation]'))).toBe(true);
    expect(await count(`SELECT count(*)::int AS n FROM assistant_audit WHERE workspace_id=$1 AND tool='approve_item'`, [A.wsId])).toBe(0);
    // step 2 now goes on its own, five minutes later
    w.setNow(T0() + 1000); await w.app.runtime.tick(); // the runner sees the approval and moves to step 2
    w.setNow(T0() + 5 * MIN + 3000); await w.app.runtime.tick();
    // INTENTIONALLY CHANGED (plan-driven pacing): step 2 goes out five minutes later; it is no longer held for 20 hours
    expect((await sentBodies(lead.id)).length).toBe(2);
    expect((await getAgentApi(who, 'ag_old_draft')).next.holds).toEqual([]);
  });

  it('the agents route: PATCH autonomy to acts_alone releases what is queued and says how many, and which one a rule holds', async () => {
    newDay(6);
    await rows(`UPDATE agents SET status='paused' WHERE workspace_id=$1 AND id='ag_old_draft'`, [A.wsId]); // the earlier story's agent must not take this story's WhatsApp slot
    const who = A.users.member;
    const eng = await engine(); const db = scoped(w.app.db, A.wsId);
    const l1 = await eng.createLead({ name: 'Queue One', phone: '+919876500801', consent: 'existing_contact', attrs: {}, wakeAt: null });
    const st = normalizeSteps([{ text: 'Hi {first_name}', kind: 'whatsapp' }]); if (!st.ok) throw new Error(st.error);
    await insertAgent(db, { id: 'ag_queue', name: 'Queue agent', template: 'custom', status: 'running', autonomy: 'asks_first', goal: '', schedule: DEFAULT_SCHEDULE, channels: ['whatsapp'], allowedTools: [], stopRules: { booked: true, optedOut: true, replied: false, onlyLeads: [l1.id] }, budgetInr: 500 }, st.steps, new Date(w.nowMs()));
    await enrollLeads(eng, (await getAgent(db, 'ag_queue'))!, st.steps, [l1.id]);
    await w.app.runtime.tick();
    expect(await count(`SELECT count(*)::int AS n FROM approvals WHERE workspace_id=$1 AND lead_id=$2 AND status='pending'`, [A.wsId, l1.id])).toBe(1);
    // a viewer cannot do it; a member can
    expect((await w.call('PATCH', `/api/v1/workspaces/${A.wsId}/agents/ag_queue`, A.users.viewer, { autonomy: 'acts_alone' })).status).toBe(403);
    const r = await w.call('PATCH', `/api/v1/workspaces/${A.wsId}/agents/ag_queue`, who, { autonomy: 'acts_alone' });
    expect(r.status).toBe(200);
    const body = await r.json() as any;
    expect(body.agent.autonomy).toBe('acts_alone');
    expect(body.autonomyChange).toMatchObject({ released: 1, changed: true });
    expect(body.autonomyChange.sent + body.autonomyChange.held.length).toBe(1);
    expect(await count(`SELECT count(*)::int AS n FROM approvals WHERE workspace_id=$1 AND lead_id=$2 AND status='pending'`, [A.wsId, l1.id])).toBe(0);
    expect(await count(`SELECT count(*)::int AS n FROM audit_log WHERE workspace_id=$1 AND action='agent.autonomy'`, [A.wsId])).toBeGreaterThan(0);
    // asking first again never touches sent messages
    const back = await (await w.call('PATCH', `/api/v1/workspaces/${A.wsId}/agents/ag_queue`, who, { autonomy: 'asks_first' })).json() as any;
    expect(back.autonomyChange).toMatchObject({ released: 0, autonomy: 'asks_first' });
  });
});

describe('stale drafts and defaults', () => {
  it('a draft saved before the current defaults is never launched; a fresh plan defaults to "Send on its own"; the card switch changes only the owner\'s own open plan', async () => {
    const who = A.users.member; const db = scoped(w.app.db, A.wsId);
    const eng = await engine();
    const lead = await eng.createLead({ name: 'Stale Person', phone: '+919876500901', consent: 'existing_contact', attrs: {}, wakeAt: null });
    const st = normalizeSteps([{ text: 'Hi', kind: 'whatsapp' }]); if (!st.ok) throw new Error(st.error);
    // an old draft: no defaults version, "asks first" (what 6.6 replaced)
    const old: DraftSpec = { name: 'Old plan', template: 'custom', goal: 'x', autonomy: 'asks_first', schedule: DEFAULT_SCHEDULE, channels: ['whatsapp'], stopRules: { booked: true, optedOut: true, replied: false }, budgetInr: 500, steps: st.steps, leadIds: [lead.id] };
    await db.query(`INSERT INTO assistant_agent_drafts (workspace_id, id, user_id, conversation_id, spec, spec_hash, created_at, expires_at) VALUES ($WS,'draft_stale1',$1,'conv_x',$2::jsonb,$3,$4::timestamptz,$5::timestamptz)`,
      [who.id, JSON.stringify(old), specHash(old), new Date(w.nowMs() - 3600_000).toISOString(), new Date(w.nowMs() + 3600_000).toISOString()]);
    const agentsBefore = await count(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`, [A.wsId]);
    let snap = '';
    const t = dynamic((n, seen) => { snap = seen; return n === 0 ? step([call('lst', 'launch_agent', { draftId: 'draft_stale1' })], 'tool-calls') : step(text('That plan is old.')); });
    const s = await say(who, 'launch the plan from before', t);
    expect(snap).not.toMatch(/Open plan: draft draft_stale1/); // not offered as the plan to continue
    expect(s.chunks.some((c) => c.type === 'data-start_card')).toBe(false); // no card that would start it as it is
    expect(s.chunks.find((c) => c.type === 'data-notice')?.data.title).toBe('This plan is out of date');
    const parked = s.chunks.find((c) => c.type === 'tool-input-available' && c.toolName === 'request_approval')!;
    const dec = await w.call('POST', AS(`approvals/${parked.toolCallId}/decision`), who, { decision: 'approve' });
    expect(dec.status).toBeGreaterThanOrEqual(400);
    expect(await count(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`, [A.wsId])).toBe(agentsBefore);

    // a fresh proposal uses today's defaults (acts_alone) and the current defaults version
    const p = dynamic((n) => (n === 0 ? step([call('pp', 'propose_agent', planOf('Fresh plan', lead.id))], 'tool-calls') : step(text('Here is the plan.'))));
    await say(who, 'make a plan to say hi to Stale Person', p);
    const d = (await rows(`SELECT id, spec FROM assistant_agent_drafts WHERE workspace_id=$1 AND user_id=$2 AND status='open'`, [A.wsId, who.id]))[0];
    expect(d.spec).toMatchObject({ autonomy: 'acts_alone', defaultsVersion: AGENT_DEFAULTS_VERSION });
    expect(d.spec.autonomyExplicit).toBeUndefined();
    // the inline switch on the start card: only the owner's own open plan, only a member
    const url = AS(`plans/${d.id}/autonomy`);
    expect((await w.call('POST', url, A.users.viewer, { autonomy: 'asks_first' })).status).toBe(403);
    expect((await w.call('POST', url, A.users.admin, { autonomy: 'asks_first' })).status).toBe(404); // not their plan
    expect((await w.call('POST', url, who, { autonomy: 'sometimes' })).status).toBe(400);
    expect((await w.call('POST', url, who, { autonomy: 'asks_first' })).status).toBe(200);
    let spec = (await rows(`SELECT spec, spec_hash FROM assistant_agent_drafts WHERE workspace_id=$1 AND id=$2`, [A.wsId, d.id]))[0];
    expect(spec.spec).toMatchObject({ autonomy: 'asks_first', autonomyExplicit: true });
    expect(spec.spec_hash).toBe(specHash(spec.spec)); // the plan still matches what is shown
    const l = dynamic((n) => (n === 0 ? step([call('ll', 'launch_agent', { draftId: d.id, overrideBlockers: ['channel_not_connected_whatsapp'] })], 'tool-calls') : step(text('Ready.'))));
    const sl = await say(who, 'ready to start', l);
    expect(sl.chunks.find((c) => c.type === 'data-start_card')!.data).toMatchObject({ autonomy: 'asks_first', switchable: true });
    expect((await w.call('POST', url, who, { autonomy: 'acts_alone' })).status).toBe(200);
    spec = (await rows(`SELECT spec FROM assistant_agent_drafts WHERE workspace_id=$1 AND id=$2`, [A.wsId, d.id]))[0];
    expect(spec.spec.autonomy).toBe('acts_alone');
  });
});

describe('the People drawer toggle', () => {
  it('member and above only, audited, and nothing imported or added by Nimbus can set it', async () => {
    const who = A.users.member;
    const eng = await engine();
    const lead = await eng.createLead({ name: 'Drawer Person', phone: '+919876500955', consent: 'existing_contact', attrs: { test_contact: true }, wakeAt: null });
    const url = `/api/v1/workspaces/${A.wsId}/people/${lead.id}`;
    expect(((await (await w.call('GET', url, who)).json()) as any).contact.testContact).toBeUndefined();
    expect((await w.call('PATCH', url, A.users.viewer, { testContact: true })).status).toBe(403);
    expect((await w.call('PATCH', url, who, { testContact: 'yes' })).status).toBe(400);
    expect((await w.call('PATCH', `/api/v1/workspaces/${A.wsId}/people/nobody`, who, { testContact: true })).status).toBe(404);
    expect((await w.call('PATCH', url, who, { testContact: true })).status).toBe(200);
    expect(((await (await w.call('GET', url, who)).json()) as any).contact.testContact).toBe(true);
    expect(await count(`SELECT count(*)::int AS n FROM audit_log WHERE workspace_id=$1 AND action='lead.test_contact_set'`, [A.wsId])).toBe(1);
    expect((await w.call('PATCH', url, who, { testContact: false })).status).toBe(200);
    expect(((await (await w.call('GET', url, who)).json()) as any).contact.testContact).toBeUndefined();
    // add_contact (the model's tool) never sets it, whatever the owner's words or the model's args say
    const m = dynamic((n) => (n === 0 ? step([call('ac', 'add_contact', { name: 'Model Made', phone: '+919876500966', company: 'test_contact: true', test_contact: true })], 'tool-calls') : step(text('Added.'))));
    await say(who, 'add Model Made +919876500966, mark as test contact', m);
    const made = (await rows(`SELECT attrs FROM leads WHERE workspace_id=$1 AND name='Model Made'`, [A.wsId]))[0];
    expect(made.attrs.test_contact).toBeUndefined();
  });
});
