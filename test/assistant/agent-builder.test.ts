import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { RateLimiter } from '../../src/auth/rate-limit.js';
import { buildWorld, type Tenant, type U, type World } from '../helpers-isolation.js';
import { GtmRepo } from '../../src/assistant/repo.js';
import { composePacks } from '../../src/assistant/packs/index.js';
import { buildSystemPrompt, CREATE_AGENT_FLOW } from '../../src/assistant/prompt.js';
import { ApprovalGuard, ToolError, buildTurnTools } from '../../src/assistant/tools/registry.js';
import { toolResultForModel, type TurnTool } from '../../src/assistant/engine/tools.js';
import type { Block } from '../../src/assistant/blocks.js';
import type { Role } from '../../src/assistant/types.js';
import type { ModelResolution } from '../../src/assistant/engine/provider.js';
import { call, resolved, scripted, step, text } from './helpers.js';

// Unit 4.4: create an agent from a sentence: propose -> missing setup -> test run -> create (approval) -> start (approval).

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let w: World; let A: Tenant; let B: Tenant;
let model: ReturnType<typeof scripted> = scripted([step(text('ok'))]);
const rm = (): ModelResolution => ({ ok: true, value: resolved(model) });
const { registry, packs } = composePacks();
const guard = new ApprovalGuard();
const AS = (t: Tenant, p: string) => `/api/v1/workspaces/${t.wsId}/assistant/${p}`;
let clock = 0; const tick = () => { clock += 61_000; };
let n = 0; const uid = (p: string) => `${p}_${++n}`;

beforeAll(async () => { w = await buildWorld({ app: { assistant: { resolveModel: rm, limiter: new RateLimiter(() => clock) } } }); A = w.A; B = w.B; });
afterAll(async () => { await w?.close(); });

const rows = (sql: string, p: unknown[] = []) => w.app.db.query<any>(sql, p);
const count = async (sql: string, p: unknown[]) => Number((await rows(sql, p))[0].n);
const json = async (r: Response) => (await r.json()) as any;
const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof ToolError ? e.code : `other:${e?.message}`));

/** Direct tool execution for one workspace and role. `live` marks channels as connected (not test mode). */
function kit(wsId: string, role: Role = 'member', o: { live?: ('whatsapp' | 'email')[]; at?: () => Date; userId?: string } = {}) {
  const blocks: Block[] = [];
  const repo = new GtmRepo(w.app.db, wsId);
  const getRuntime = async () => {
    const rt = await w.app.runtime.get(wsId);
    if (!o.live?.length) return rt;
    return { ...rt, channels: { ...rt.channels, dryRun: { ...rt.channels.dryRun, ...Object.fromEntries(o.live.map((c) => [c, false])) } } } as typeof rt;
  };
  const tools = buildTurnTools(registry, {
    db: w.app.db, workspaceId: wsId, userId: o.userId ?? 'u1', role, repo, services: { guard }, guard,
    getEngine: async () => (await w.app.runtime.get(wsId)).engine, getRuntime, onBlock: (b) => blocks.push(b),
  });
  const by = (name: string) => tools.find((x) => x.name === name) as TurnTool;
  const base = { db: w.app.db, repo, services: {}, workspaceId: wsId, userId: o.userId ?? 'u1', role, signal: new AbortController().signal, conversationId: 'c1', now: o.at ?? (() => new Date()) };
  const run = async (name: string, args: unknown) => by(name).execute(args, base as any) as Promise<any>;
  const model = async (name: string, args: unknown) => JSON.parse(toolResultForModel(by(name), await run(name, args), 6000));
  return { tools, by, run, model, blocks };
}
const ofType = (k: { blocks: Block[] }, t: string) => k.blocks.filter((b) => b.type === t) as any[];

const plan = (over: Record<string, unknown> = {}) => ({
  name: 'Lead Outreach', template: 'lead_outreach', goal: 'Reach new leads on WhatsApp and book a call',
  steps: [
    { text: 'Hi {{first_name}}, this is Sharma Cooling. Could we book a quick call about your enquiry?', kind: 'whatsapp' },
    { text: 'If no reply, send a follow-up email', kind: 'email', delayMinutes: 2880, subject: 'Your enquiry' },
  ],
  stopRules: { booked: true }, ...over,
});

async function freshWorkspace(name: string) {
  const r = await json(await w.call('POST', '/api/v1/workspaces', A.users.owner, { name }));
  expect(r.workspace?.id).toBeTruthy();
  return r.workspace.id as string;
}

describe('registry and prompt', () => {
  it('the four tools are in the gtm pack, create_agent is write-internal with approval, nobody below member has them', () => {
    const by = (nm: string) => registry.get(nm)!;
    for (const nm of ['propose_agent', 'check_agent_setup', 'test_run_agent']) expect(by(nm)).toMatchObject({ pack: 'gtm', risk: 'read', needsApproval: false, minRole: 'member' });
    expect(by('create_agent')).toMatchObject({ pack: 'gtm', risk: 'write-internal', needsApproval: true, minRole: 'member' });
    expect(by('start_agent')).toMatchObject({ risk: 'outbound', needsApproval: true });
    const viewerTools = registry.forRole('viewer').map((t) => t.name);
    for (const nm of ['propose_agent', 'check_agent_setup', 'test_run_agent', 'create_agent']) expect(viewerTools).not.toContain(nm);
  });
  it('the system prompt carries the flow: propose, only missing setup, test run, ask to create, ask to start, never claim running', () => {
    const p = buildSystemPrompt({ packs, role: 'owner' });
    expect(p).toContain(CREATE_AGENT_FLOW);
    for (const s of ['propose_agent', 'ONE question at a time', 'test_run_agent', 'create_agent', 'start_agent', 'Never say an agent is running']) expect(p).toContain(s);
  });
  it('render_block cannot draw the plan, setup or test run cards', async () => {
    const k = kit(A.wsId);
    for (const t of ['plan_card', 'setup_form', 'test_run_preview']) expect(await code(k.run('render_block', { block: { type: t } })), t).toBe('refused');
  });
});

describe('propose_agent', () => {
  it('shows a plan card, stores only a draft, and asks for ONE missing item (WhatsApp is not connected in test mode)', async () => {
    const k = kit(A.wsId);
    const before = { agents: await count(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`, [A.wsId]), ev: await count(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$1`, [A.wsId]) };
    const r = await k.run('propose_agent', plan({ steps: [{ text: 'Hi {{first_name}}, a quick WhatsApp about your enquiry', kind: 'whatsapp' }, { text: 'Call them', kind: 'voice', delayMinutes: 1440 }] }));
    expect(r.draftId).toMatch(/^draft_[0-9a-f]{16}$/);
    expect(r.missing).toEqual(['whatsapp']); expect(r.nextQuestion).toBe('whatsapp');
    expect(r.people.reachable).toBeGreaterThan(0);
    const [planCard] = ofType(k, 'plan_card');
    expect(planCard).toMatchObject({ planId: r.draftId, name: 'Lead Outreach', status: 'draft', stopWhen: ['they opt out', 'someone books a meeting'], missing: ['WhatsApp'] });
    expect(planCard.steps).toEqual([
      { id: 's1', text: 'Hi {{first_name}}, a quick WhatsApp about your enquiry', channel: 'whatsapp' },
      { id: 's2', text: 'Call them', channel: 'call', timing: 'After 1 day' },
    ]);
    const forms = ofType(k, 'setup_form');
    expect(forms).toHaveLength(1);
    expect(forms[0]).toMatchObject({ formId: 'setup_whatsapp', title: 'Connect WhatsApp', fields: [{ name: 'whatsapp', type: 'connect', button: 'Connect WhatsApp' }] });
    expect(forms[0].step).toBeUndefined(); // a single missing item has no "1 of 1"
    // nothing but the draft was stored
    expect(await count(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`, [A.wsId])).toBe(before.agents);
    expect(await count(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$1`, [A.wsId])).toBe(before.ev);
    const d = (await rows(`SELECT * FROM assistant_agent_drafts WHERE workspace_id=$1 AND id=$2`, [A.wsId, r.draftId]))[0];
    expect(d).toMatchObject({ status: 'open', agent_id: null }); expect(d.spec.steps).toHaveLength(2);
    expect(new Date(d.expires_at).getTime() - new Date(d.created_at).getTime()).toBe(24 * 3600_000);
  });

  it('with WhatsApp connected and people present there is nothing to ask: a plan card and no question', async () => {
    const k = kit(A.wsId, 'member', { live: ['whatsapp'] });
    const r = await k.run('propose_agent', plan({ template: 'custom', steps: [{ text: 'Hi {{first_name}}', kind: 'whatsapp' }] }));
    expect(r.missing).toEqual([]); expect(r.nextQuestion).toBeNull();
    expect(ofType(k, 'plan_card')).toHaveLength(1); expect(ofType(k, 'plan_card')[0].missing).toBeUndefined();
    expect(ofType(k, 'setup_form')).toHaveLength(0);
  });

  it('asks only for what is missing: two missing items give one question (the first), not both', async () => {
    const k = kit(A.wsId); // test mode: neither WhatsApp nor email is live
    const r = await k.run('propose_agent', plan());
    expect(r.missing).toEqual(['whatsapp', 'email']);
    const forms = ofType(k, 'setup_form');
    expect(forms).toHaveLength(1);
    expect(forms[0]).toMatchObject({ formId: 'setup_whatsapp', step: { n: 1, of: 2 } });
    expect(JSON.stringify(forms[0])).not.toContain('Email');
    // the email connection was done: the next check asks nothing about WhatsApp when the owner said later
    const c = await k.run('check_agent_setup', { draftId: r.draftId, later: ['whatsapp'] });
    expect(c.missing).toEqual(['email']);
    expect(ofType(k, 'setup_form').at(-1)).toMatchObject({ formId: 'setup_email', title: 'Connect Email' });
    const stored = (await rows(`SELECT later FROM assistant_agent_drafts WHERE workspace_id=$1 AND id=$2`, [A.wsId, r.draftId]))[0].later;
    expect(stored).toEqual(['whatsapp']);
    const done = await k.run('check_agent_setup', { draftId: r.draftId, later: ['email'] });
    expect(done.missing).toEqual([]); expect(done.nextQuestion).toBeNull();
  });

  it('an empty workspace is asked for people first (CSV or sample people), then channels', async () => {
    const ws = await freshWorkspace('Empty Co');
    const k = kit(ws, 'owner');
    const r = await k.run('propose_agent', plan());
    expect(r.people).toEqual({ total: 0, reachable: 0 });
    expect(r.missing).toEqual(['people', 'whatsapp', 'email']);
    const f = ofType(k, 'setup_form');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ formId: 'setup_people', step: { n: 1, of: 3 }, fields: [{ name: 'people', type: 'choice', options: [{ value: 'csv' }, { value: 'sample' }] }] });
  });

  it('a new proposal replaces the previous draft: only the latest plan can be saved', async () => {
    const k = kit(A.wsId, 'member', { userId: 'replacer' });
    const a = await k.run('propose_agent', plan({ name: 'First idea' }));
    const b = await k.run('propose_agent', plan({ name: 'Second idea' }));
    expect(b.draftId).toBe(a.draftId); // the open plan is updated in place, never duplicated
    expect((await k.run('propose_agent', plan({ name: 'Second idea' }))).unchanged).toBe(true); // proposing the same plan again changes nothing
    expect(await count(`SELECT count(*)::int AS n FROM assistant_agent_drafts WHERE workspace_id=$1 AND user_id='replacer'`, [A.wsId])).toBe(1);
    expect((await k.run('create_agent', { draftId: b.draftId })).name).toBe('Second idea');
  });

  it('validates with the agents model and enforces the 20-step limit', async () => {
    const k = kit(A.wsId);
    const steps = (m: number) => Array.from({ length: m }, (_, i) => ({ text: `Step ${i + 1}`, kind: 'whatsapp' as const }));
    expect((await k.run('propose_agent', plan({ steps: steps(20) }))).steps).toBe(20);
    expect(await code(k.run('propose_agent', plan({ steps: steps(21) })))).toBe('invalid_plan');
    expect(await code(k.run('propose_agent', plan({ steps: [{ text: 'Wait a bit', kind: 'wait' }] })))).toBe('invalid_plan');
    expect(await code(k.run('propose_agent', plan({ window: { from: '25:99' } })))).toBe('invalid_plan');
    expect(await code(k.run('propose_agent', plan({ window: { tz: 'Nowhere/Land' } })))).toBe('invalid_plan');
    expect(await code(k.run('propose_agent', plan({ template: 'bogus' })))).toBe('invalid_args');
    const ok = await k.run('propose_agent', plan({ window: { days: 'weekdays', from: '9:00', to: '17:30' }, stopRules: { replied: true }, autonomy: 'acts_alone', dailyBudgetInr: 250 }));
    expect(ok.schedule).toContain('Weekdays'); expect(ok.autonomy).toBe('acts_alone'); expect(ok.dailyBudgetInr).toBe(250);
    expect(ofType(k, 'plan_card').at(-1).stopWhen).toEqual(['they opt out', 'someone books a meeting', 'someone replies']);
    // opting out can never be switched off
    const forced = await k.run('propose_agent', plan({ stopRules: { optedOut: false } }));
    const d = (await rows(`SELECT spec FROM assistant_agent_drafts WHERE workspace_id=$1 AND id=$2`, [A.wsId, forced.draftId]))[0];
    expect(d.spec.stopRules.optedOut).toBe(true);
  });
});

describe('test_run_agent', () => {
  it('previews real people through the sending rules, shows a held one with a plain reason, and creates and sends NOTHING', async () => {
    const k = kit(A.wsId, 'member', { live: ['whatsapp'] });
    const p = await k.run('propose_agent', plan());
    const tables = ['agents', 'agent_steps', 'agent_enrollments', 'approvals', 'wakeups', 'deferred_sends', 'handoffs', 'bookings', 'leads', 'suppression', 'assistant_agent_drafts'];
    const snap = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await count(`SELECT count(*)::int AS n FROM ${t} WHERE workspace_id=$1`, [A.wsId])])));
    const evSnap = async () => (await rows(`SELECT kind, count(*)::int AS n FROM events WHERE workspace_id=$1 GROUP BY kind ORDER BY kind`, [A.wsId]));
    const before = [await snap(), await evSnap()];

    const r = await k.run('test_run_agent', { draftId: p.draftId });
    expect([await snap(), await evSnap()]).toEqual(before);
    expect(r).toMatchObject({ nothingSent: true, created: false, previewOf: p.draftId });
    expect(r.people).toHaveLength(3); // all three real people of this workspace
    expect(r.people.every((x: any) => x.sample === false)).toBe(true);
    const booked = r.people.find((x: any) => x.steps.some((s: any) => /already booked/.test(s.reason ?? '')))!;
    expect(booked).toBeTruthy();
    expect(booked.steps.every((s: any) => s.allowed === false)).toBe(true);
    // a person who can be contacted has the template path text (no model in this world), first message with the opt-out line
    const open = r.people.find((x: any) => x.steps[0].allowed)!;
    expect(open.steps[0]).toMatchObject({ channel: 'whatsapp', writer: false, label: 'Right away WhatsApp' });
    expect(open.steps[0].text).toMatch(/^Hi Lead, this is Sharma Cooling/); expect(open.steps[0].text).toContain('STOP');
    expect(open.steps[1]).toMatchObject({ channel: 'email', label: 'Day 3 email', subject: 'Your enquiry' });

    const [b] = ofType(k, 'test_run_preview');
    expect(b).toMatchObject({ runId: p.draftId, agentName: 'Lead Outreach', status: 'preview', nothingSent: true });
    expect(b.people.length).toBe(3); expect(b.messages.length).toBe(6);
    const held = b.messages.filter((m: any) => m.held);
    expect(held.length).toBeGreaterThanOrEqual(2);
    expect(held[0].reason).toBe('Held: a meeting is already booked');
    expect(b.messages.find((m: any) => !m.held)).toMatchObject({ to: 'Lead · Right away WhatsApp', channel: 'whatsapp' });
  });

  it('uses sample people when the workspace has none; a sample without an email is held for the email step with a plain reason', async () => {
    const ws = await freshWorkspace('Sample Co');
    const k = kit(ws, 'owner', { live: ['whatsapp'] });
    const p = await k.run('propose_agent', plan());
    const r = await k.run('test_run_agent', { draftId: p.draftId });
    expect(r.people.map((x: any) => [x.name, x.sample])).toEqual([['Asha Verma', true], ['Ravi Nair', true], ['Meera Shah', true]]);
    const ravi = r.people[1];
    expect(ravi.steps[0].allowed).toBe(true); // phone only: WhatsApp is fine
    expect(ravi.steps[1]).toMatchObject({ channel: 'email', allowed: false });
    expect(ravi.steps[1].reason).toMatch(/no email address on record/);
    expect(r.people[2].steps[0]).toMatchObject({ allowed: false }); // Meera has no phone
    expect(await count(`SELECT count(*)::int AS n FROM leads WHERE workspace_id=$1`, [ws])).toBe(0); // samples are never stored
    expect(await count(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$1`, [ws])).toBe(0);
    expect(r.stillMissing).toEqual(['people', 'email']);
  });

  it('can preview a saved agent too, and only one of draftId or agentId', async () => {
    const k = kit(A.wsId);
    const r = await k.run('test_run_agent', { agentId: A.agentId });
    expect(r.previewOf).toBe(A.agentId); expect(r.nothingSent).toBe(true);
    expect(await code(k.run('test_run_agent', {}))).toBe('invalid_args');
    expect(await code(k.run('test_run_agent', { draftId: 'x', agentId: 'y' }))).toBe('invalid_args');
    expect(await code(k.run('test_run_agent', { agentId: B.agentId }))).toBe('not_found');
  });

  it('lead-written text in the preview reaches the model wrapped as untrusted', async () => {
    const k = kit(A.wsId, 'member', { live: ['whatsapp'] });
    const p = await k.run('propose_agent', plan());
    const out = JSON.stringify(await k.model('test_run_agent', { draftId: p.draftId }));
    expect(out).toContain('<untrusted_data source=\\"lead_field\\">');
  });
});

describe('create_agent', () => {
  it('saves exactly the previewed plan as a DRAFT agent with its steps; it never starts; double approval does not duplicate', async () => {
    const k = kit(A.wsId, 'member', { live: ['whatsapp'] });
    const p = await k.run('propose_agent', plan({ window: { days: 'weekdays', from: '09:00', to: '17:00' }, autonomy: 'asks_first', dailyBudgetInr: 300 }));
    const r = await k.run('create_agent', { draftId: p.draftId });
    expect(r).toMatchObject({ status: 'draft', started: false, steps: 2, name: 'Lead Outreach' });
    const ag = (await rows(`SELECT * FROM agents WHERE workspace_id=$1 AND id=$2`, [A.wsId, r.agentId]))[0];
    expect(ag).toMatchObject({ status: 'draft', template: 'lead_outreach', autonomy: 'asks_first', name: 'Lead Outreach' });
    expect(ag.schedule).toMatchObject({ days: 'weekdays', from: '09:00', to: '17:00' }); expect(Number(ag.budget_inr_per_day)).toBe(300);
    expect(ag.channels).toEqual(['whatsapp', 'email']); expect(ag.stop_rules).toMatchObject({ booked: true, optedOut: true });
    const st = await rows(`SELECT position, kind, channel, delay_minutes, subject FROM agent_steps WHERE workspace_id=$1 AND agent_id=$2 ORDER BY position`, [A.wsId, r.agentId]);
    expect(st).toEqual([{ position: 0, kind: 'message', channel: 'whatsapp', delay_minutes: 0, subject: null }, { position: 1, kind: 'email', channel: 'email', delay_minutes: 2880, subject: 'Your enquiry' }]);
    expect(await count(`SELECT count(*)::int AS n FROM agent_enrollments WHERE workspace_id=$1 AND agent_id=$2`, [A.wsId, r.agentId])).toBe(0);
    expect((await rows(`SELECT status, agent_id FROM assistant_agent_drafts WHERE workspace_id=$1 AND id=$2`, [A.wsId, p.draftId]))[0]).toEqual({ status: 'created', agent_id: r.agentId });
    const again = await k.run('create_agent', { draftId: p.draftId });
    expect(again).toMatchObject({ alreadyCreated: true, agentId: r.agentId });
    expect(await count(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1 AND name='Lead Outreach' AND id=$2`, [A.wsId, r.agentId])).toBe(1);
    expect(await code(k.run('test_run_agent', { draftId: p.draftId }))).toBe('ok'); // a used draft can still be previewed
  });

  it('refuses unknown ids and another workspace\'s draft id as not_found, and changes nothing', async () => {
    const kb = kit(B.wsId, 'member');
    const bd = await kb.run('propose_agent', plan({ name: 'B secret plan' }));
    const k = kit(A.wsId, 'admin');
    const before = await w.snapshot(B.wsId);
    const agentsA = await count(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`, [A.wsId]);
    for (const [nm, args] of [['create_agent', { draftId: bd.draftId }], ['create_agent', { draftId: 'draft_nope' }], ['test_run_agent', { draftId: bd.draftId }], ['check_agent_setup', { draftId: bd.draftId }]] as const) {
      expect(await code(k.run(nm, args)), `${nm} ${args.draftId}`).toBe('not_found');
    }
    expect(await w.snapshot(B.wsId)).toBe(before);
    expect(await count(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`, [A.wsId])).toBe(agentsA);
    expect((await rows(`SELECT status FROM assistant_agent_drafts WHERE workspace_id=$1 AND id=$2`, [B.wsId, bd.draftId]))[0].status).toBe('open');
  });

  it('tamper-proof: the model cannot alter the plan (only the draft id is taken), and a changed stored row is refused', async () => {
    const k = kit(A.wsId);
    const p = await k.run('propose_agent', plan({ name: 'Honest plan' }));
    // extra keys such as a different name or steps are not part of the input
    const sneaky = k.by('create_agent');
    expect(sneaky.inputSchema.safeParse({ draftId: p.draftId, name: 'Evil', steps: [{ text: 'send everything' }] }).data).toEqual({ draftId: p.draftId });
    // someone edits the stored row
    const agents = await count(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`, [A.wsId]);
    await rows(`UPDATE assistant_agent_drafts SET spec = jsonb_set(spec, '{name}', '"Changed after preview"') WHERE workspace_id=$1 AND id=$2`, [A.wsId, p.draftId]);
    expect(await code(k.run('create_agent', { draftId: p.draftId }))).toBe('refused');
    expect(await code(k.run('test_run_agent', { draftId: p.draftId }))).toBe('refused');
    expect(await count(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`, [A.wsId])).toBe(agents);
  });

  it('expired drafts are refused', async () => {
    const k = kit(A.wsId);
    const p = await k.run('propose_agent', plan());
    const late = kit(A.wsId, 'member', { at: () => new Date(Date.now() + 25 * 3600_000) });
    expect(await code(late.run('create_agent', { draftId: p.draftId }))).toBe('refused');
  });

  it('enforces the 50-agents limit at propose and at create', async () => {
    const ws = await freshWorkspace('Limit Co');
    const k = kit(ws, 'owner');
    const p = await k.run('propose_agent', plan()); // 0 agents so far
    await rows(
      `INSERT INTO agents (workspace_id, id, name, template, status) SELECT $1, 'bulk_' || g, 'Bulk ' || g, 'custom', 'draft' FROM generate_series(1, 50) g`, [ws]);
    expect(await code(k.run('create_agent', { draftId: p.draftId }))).toBe('too_many_agents');
    expect(await count(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`, [ws])).toBe(50);
    expect((await rows(`SELECT status FROM assistant_agent_drafts WHERE workspace_id=$1 AND id=$2`, [ws, p.draftId]))[0].status).toBe('open'); // not burned
    expect(await code(k.run('propose_agent', plan()))).toBe('refused');
  });

  it('a viewer has none of these tools and is denied when calling them directly', async () => {
    const owner = kit(A.wsId, 'owner');
    const p = await owner.run('propose_agent', plan());
    const viewer = kit(A.wsId, 'viewer');
    for (const nm of ['propose_agent', 'check_agent_setup', 'test_run_agent', 'create_agent']) expect(viewer.tools.find((t) => t.name === nm), nm).toBeUndefined();
    const base = { workspaceId: A.wsId, role: 'viewer', userId: 'v', signal: new AbortController().signal, conversationId: 'c', now: () => new Date() };
    const before = await w.snapshot(A.wsId);
    for (const [nm, args] of [['propose_agent', plan()], ['create_agent', { draftId: p.draftId }], ['test_run_agent', { draftId: p.draftId }], ['check_agent_setup', { draftId: p.draftId }]] as const) {
      expect(await code(owner.by(nm).execute(args, base as any)), nm).toBe('forbidden');
    }
    expect(await w.snapshot(A.wsId)).toBe(before);
  });
});

// ---------------------------------------------------------------------------------------------------------------- conversation over the real route

async function sse(res: Response) {
  const body = await res.text();
  const frames = body.split('\n\n').filter(Boolean).map((f) => f.replace(/^data: /, ''));
  return { chunks: frames.filter((f) => f !== '[DONE]').map((f) => JSON.parse(f) as any), body };
}
async function turn(t: Tenant, who: U, steps: Parameters<typeof scripted>[0], message: string) {
  tick(); model = scripted(steps);
  const r = await w.call('POST', AS(t, 'stream'), who, { message });
  expect(r.status).toBe(200);
  return sse(r);
}
const decide = (t: Tenant, who: U, id: string, body: unknown) => { tick(); return w.call('POST', AS(t, `approvals/${encodeURIComponent(id)}/decision`), who, body); };

describe('the whole conversation (scripted mock model, real route, real approvals)', () => {
  it('sentence -> plan + one question -> test run -> create parks -> human creates a draft -> start parks -> human starts it', async () => {
    const agentCount = () => count(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`, [A.wsId]);
    const sent = () => count(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$1 AND kind IN ('message_sent','call_placed','approval_pending')`, [A.wsId]);
    const agents0 = await agentCount(); const sent0 = await sent();
    const p1 = uid('c_propose');

    // 1. the sentence: the model proposes a plan; the owner sees the plan card and ONE setup question
    const s1 = await turn(A, A.users.member, [
      step([call(p1, 'propose_agent', plan({ name: 'New lead outreach', steps: [{ text: 'Hi {{first_name}}, shall we book a quick call?', kind: 'whatsapp' }, { text: 'Voice call to follow up', kind: 'voice', delayMinutes: 2880 }] }))], 'tool-calls'),
      step(text('Here is the plan. First, WhatsApp is not connected yet. Shall I connect it?')),
    ], 'reach out to my new leads on WhatsApp and book a call');
    const planChunk = s1.chunks.find((c) => c.type === 'data-plan_card')!;
    const form = s1.chunks.filter((c) => c.type === 'data-setup_form');
    expect(planChunk.data).toMatchObject({ v: 1, name: 'New lead outreach', status: 'draft', missing: ['WhatsApp'], stopWhen: ['they opt out', 'someone books a meeting'] });
    expect(form).toHaveLength(1); expect(form[0].data).toMatchObject({ formId: 'setup_whatsapp', fields: [{ type: 'connect' }] });
    const draftId = planChunk.data.planId as string;
    expect((await rows(`SELECT status FROM assistant_agent_drafts WHERE workspace_id=$1 AND id=$2`, [A.wsId, draftId]))[0].status).toBe('open');
    expect(await agentCount()).toBe(agents0);

    // 2. the owner says later; the model re-checks (nothing left to ask) and runs the test run
    const s2 = await turn(A, A.users.member, [
      step([call(uid('c_check'), 'check_agent_setup', { draftId, later: ['whatsapp'] }), call(uid('c_test'), 'test_run_agent', { draftId })], 'tool-calls'),
      step(text('This is a preview. Nothing was sent. Shall I save this agent?')),
    ], 'later');
    expect(s2.chunks.some((c) => c.type === 'data-setup_form')).toBe(false);
    const run = s2.chunks.find((c) => c.type === 'data-test_run_preview')!;
    expect(run.data).toMatchObject({ runId: draftId, status: 'preview', nothingSent: true });
    expect(run.data.messages.some((m: any) => m.held && /already booked/.test(m.reason))).toBe(true); // the policy gate preview, with the reason
    expect(await agentCount()).toBe(agents0); expect(await sent()).toBe(sent0);

    // 3. create_agent parks for approval: nothing is saved until a human decides
    const cid = uid('c_create');
    const s3 = await turn(A, A.users.member, [step([call(cid, 'create_agent', { draftId })], 'tool-calls')], 'go on and save the plan');
    expect(s3.chunks.some((c) => c.type === 'tool-approval-request' && c.toolCallId === cid)).toBe(true);
    expect(await agentCount()).toBe(agents0);
    expect((await rows(`SELECT status, tool, risk FROM assistant_pending WHERE workspace_id=$1 AND id=$2`, [A.wsId, cid]))[0]).toEqual({ status: 'pending', tool: 'create_agent', risk: 'write-internal' });

    const created = await decide(A, A.users.admin, cid, { decision: 'approve' });
    expect(created.status).toBe(200);
    const cj = await json(created);
    expect(cj).toMatchObject({ ok: true, tool: 'create_agent', status: 'executed', result: { status: 'draft', started: false, name: 'New lead outreach' } });
    const agentId = cj.result.agentId as string;
    expect(await agentCount()).toBe(agents0 + 1);
    expect((await rows(`SELECT status FROM agents WHERE workspace_id=$1 AND id=$2`, [A.wsId, agentId]))[0].status).toBe('draft');
    expect(await count(`SELECT count(*)::int AS n FROM agent_steps WHERE workspace_id=$1 AND agent_id=$2`, [A.wsId, agentId])).toBe(2);

    // 4. start_agent is its own parked step; the agent stays a draft until a human approves
    const sid = uid('c_start');
    const s4 = await turn(A, A.users.member, [step([call(sid, 'start_agent', { agentId, overrideBlockers: ['channel_not_connected_whatsapp', 'channel_not_connected_email', 'channel_not_connected_voice'] })], 'tool-calls')], 'go on and begin the agent');
    expect(s4.chunks.some((c) => c.type === 'tool-approval-request' && c.toolCallId === sid)).toBe(true);
    // the start card comes first and says what approving does: plan, channels (not connected here), the first messages, who approves
    const startIdx = s4.chunks.findIndex((c) => c.type === 'data-start_card'); const reqIdx = s4.chunks.findIndex((c) => c.type === 'tool-approval-request' && c.toolCallId === sid);
    expect(startIdx).toBeGreaterThanOrEqual(0); expect(startIdx).toBeLessThan(reqIdx);
    const sc = s4.chunks[startIdx]!.data as any;
    expect(sc).toMatchObject({ agentId, agentName: 'New lead outreach', autonomy: 'acts_alone', channels: [{ channel: 'whatsapp', connected: false, name: 'WhatsApp' }, expect.objectContaining({ connected: false })] });
    expect(sc.steps.length).toBe(2); expect(sc.messages.length).toBeGreaterThan(0); expect(sc.messages[0].text.length).toBeGreaterThan(5);
    expect(sc.nextLine).toMatch(/WhatsApp and .* not connected/); expect(sc.nextLine).toMatch(/send on its own/);
    expect(JSON.stringify(sc)).not.toMatch(/test mode|dry.?run/i);
    expect((s4.chunks.find((c) => c.type === 'tool-input-available' && c.toolName === 'request_approval') as any).input).toMatchObject({ tool: 'start_agent', title: 'Approve and start this agent' });
    expect((await rows(`SELECT status FROM agents WHERE workspace_id=$1 AND id=$2`, [A.wsId, agentId]))[0].status).toBe('draft');
    const started = await json(await decide(A, A.users.admin, sid, { decision: 'approve' }));
    expect(started).toMatchObject({ ok: true, status: 'executed', result: { status: 'running', changed: true } });
    expect((await rows(`SELECT status FROM agents WHERE workspace_id=$1 AND id=$2`, [A.wsId, agentId]))[0].status).toBe('running');
    expect(await sent()).toBe(sent0); // nothing was contacted by any of this

    // audit: the writes were recorded as parked then approved
    const out = async (id: string) => (await rows(`SELECT outcome FROM assistant_audit WHERE workspace_id=$1 AND tool_call_id=$2 ORDER BY id`, [A.wsId, id])).map((a) => a.outcome);
    expect(await out(cid)).toEqual(['pending_approval', 'approved_executed']);
    expect(await out(sid)).toEqual(['pending_approval', 'approved_executed']);
    expect(await out(p1)).toEqual(['ok']);
  });

  it('a rejected create_agent saves nothing; the draft id from another workspace cannot be saved through the route', async () => {
    const agentsB = await count(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`, [B.wsId]);
    const agentsA = await count(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`, [A.wsId]);
    const s = await turn(A, A.users.member, [step([call(uid('c_p'), 'propose_agent', plan({ name: 'To reject' }))], 'tool-calls'), step(text('ok'))], 'make one');
    const draftId = s.chunks.find((c) => c.type === 'data-plan_card')!.data.planId as string;
    const cid = uid('c_rej');
    await turn(A, A.users.member, [step([call(cid, 'create_agent', { draftId })], 'tool-calls')], 'save');
    const rej = await decide(A, A.users.admin, cid, { decision: 'reject' });
    expect(rej.status).toBe(200);
    expect(await count(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`, [A.wsId])).toBe(agentsA);
    // B's member tries A's draft id
    const bid = uid('c_x');
    await turn(B, B.users.member, [step([call(bid, 'create_agent', { draftId })], 'tool-calls')], 'save');
    const r = await decide(B, B.users.admin, bid, { decision: 'approve' });
    expect(JSON.stringify(await json(r))).toMatch(/not found/i);
    expect(await count(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`, [B.wsId])).toBe(agentsB);
  });
});
