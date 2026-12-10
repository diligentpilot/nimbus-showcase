import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { RateLimiter } from '../../src/auth/rate-limit.js';
import { buildWorld, type Tenant, type U, type World } from '../helpers-isolation.js';
import type { ModelResolution } from '../../src/assistant/engine/provider.js';
import { interpretReply } from '../../src/assistant/wire/confirm.js';
import { call, resolved, step, text, type Chunk } from './helpers.js';

// Unit 6.6 end-to-end: the owner's real task, replayed with a scripted model, the REAL tools and routes, and the fake channel adapters (no network).
//   "get WhatsApp connected and an agent to send hi every 5 minutes for 3 times to Prakhar at 91 9876599001", then "looks right", then "yes".
// The model is scripted but not blind: each step can read what the tools returned (as a real model does), so ids are never hard-coded.

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let w: World; let A: Tenant;
let model: MockLanguageModelV4 = new MockLanguageModelV4({ provider: 'mock', modelId: 'gemini-test', doStream: async () => ({ stream: simulateReadableStream({ chunks: step(text('ok')) as any, chunkDelayInMs: null }) }) });
const rm = (): ModelResolution => ({ ok: true, value: resolved(model) });
let clock = 0; const tick = () => { clock += 61_000; };
const AS = (t: Tenant, p: string) => `/api/v1/workspaces/${t.wsId}/assistant/${p}`;

beforeAll(async () => { w = await buildWorld({ app: { assistant: { resolveModel: rm, limiter: new RateLimiter(() => clock) } } }); A = w.A; });
afterAll(async () => { await w?.close(); });

const rows = (sql: string, p: unknown[] = []) => w.app.db.query<any>(sql, p);
const count = async (sql: string, p: unknown[] = []) => Number((await rows(sql, p))[0].n);

/** A model that plays `fn(stepNumber, everythingItHasSeen)` and counts its steps. */
function dynamic(fn: (n: number, seen: string) => Chunk[]) {
  let n = 0;
  const m = new MockLanguageModelV4({ provider: 'mock', modelId: 'gemini-test', doStream: async (o: any) => ({ stream: simulateReadableStream({ chunks: fn(n++, JSON.stringify(o.prompt)) as any, chunkDelayInMs: null }) }) });
  return Object.assign(m, { steps: () => n });
}
const grab = (seen: string, re: RegExp) => { const m = re.exec(seen.replace(/\\"/g, '"')); if (!m) throw new Error(`not in what the model saw: ${re}`); return m[1]!; };

async function say(who: U, message: string, m: MockLanguageModelV4) {
  tick(); model = m;
  const r = await w.call('POST', AS(A, 'stream'), who, { message });
  expect(r.status).toBe(200);
  const body = await r.text();
  const chunks = body.split('\n\n').filter(Boolean).map((f) => f.replace(/^data: /, '')).filter((f) => f !== '[DONE]').map((f) => JSON.parse(f) as any);
  const words = chunks.filter((c) => c.type === 'text-delta').map((c) => c.delta).join('');
  return { chunks, words, body };
}

describe('confirmation words', () => {
  it('only a short, plain yes or no counts; anything else is left to the model', () => {
    for (const y of ['yes', 'Yes!', 'looks right', 'Create it.', 'start it', 'go ahead', "let's go", 'OK', 'move forward', 'do it']) expect(interpretReply(y)).toBe('yes');
    for (const n of ['no', 'Cancel', 'not yet', 'stop']) expect(interpretReply(n)).toBe('no');
    for (const x of ['yes and also change the time to 3pm', 'what does this do', 'I think so, maybe, not sure about it', '']) expect(interpretReply(x)).toBeNull();
    expect(interpretReply('Yes, they are an existing contact', true)).toBe('yes');
    expect(interpretReply('No, it is a cold contact', true)).toBe('no');
    expect(interpretReply('Yes, they are an existing contact', false)).toBeNull();
  });
});

describe('"hi every 5 minutes, 3 times, to Prakhar at 91 9876599001"', () => {
  const planOf = (leadId: string) => ({
    name: 'Say hi to Prakhar', template: 'custom', goal: 'Send hi on WhatsApp three times, five minutes apart.', audienceLeadIds: [leadId],
    steps: [{ text: 'Hi', kind: 'whatsapp', delayMinutes: 0 }, { text: 'Hi', kind: 'whatsapp', delayMinutes: 5 }, { text: 'Hi', kind: 'whatsapp', delayMinutes: 5 }],
  });
  const agents = () => count(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1 AND name='Say hi to Prakhar'`, [A.wsId]);
  const drafts = () => count(`SELECT count(*)::int AS n FROM assistant_agent_drafts WHERE workspace_id=$1 AND user_id=$2`, [A.wsId, A.users.member!.id]);

  it('one agent, running, after the owner says yes twice; consent through a human decision; no duplicate drafts or cards; every turn ends in words', async () => {
    const who = A.users.member!;
    const a0 = await agents();

    // 1. the task. The model adds the contact from the owner's own words, proposes the plan ONCE and asks the consent question (a parked Yes / No).
    const t1 = dynamic((n, seen) => {
      if (n === 0) return step([...text('Let me set that up. '), call('c_add', 'add_contact', { name: 'Prakhar', phone: '91 9876599001' }), call('c_ready', 'check_readiness', { focus: 'whatsapp' })], 'tool-calls');
      if (n === 1) {
        const leadId = grab(seen, /"leadId":"([^"]+)"/);
        return step([...text('Here is the plan. '), call('c_plan', 'propose_agent', planOf(leadId)), call('c_ask', 'confirm_existing_contact', { leadId, name: 'Prakhar' })], 'tool-calls');
      }
      return step(text('Done.'));
    });
    const s1 = await say(who, 'get WhatsApp connected and an agent to send hi every 5 minutes for 3 times to Prakhar at 91 9876599001', t1);
    expect(t1.steps()).toBe(2);
    expect(s1.words.trim().length).toBeGreaterThan(10); // the turn ends in words
    const lead = (await rows(`SELECT id, phone, consent, status FROM leads WHERE workspace_id=$1 AND name='Prakhar'`, [A.wsId]))[0];
    expect(lead).toMatchObject({ phone: '+919876599001', consent: 'cold' }); // normalised to E.164, +91 assumed; cold until the OWNER decides
    expect(s1.chunks.filter((c) => c.type === 'data-plan_card')).toHaveLength(1);
    const ask = s1.chunks.find((c) => c.type === 'tool-input-available' && c.toolName === 'request_approval')!;
    expect(ask.input).toMatchObject({ tool: 'confirm_existing_contact', title: 'Does Prakhar already know you?' });
    expect(JSON.stringify(s1.chunks)).not.toMatch(/test mode|Settings|dry.?run/i);

    // 2. "looks right": exactly one thing is waiting (the Yes / No), so the server applies the yes as the owner's decision, then the model carries on.
    const t2 = dynamic((n, seen) => {
      if (n === 0) { const draftId = grab(seen, /draft (draft_[a-f0-9]+)/); return step([...text('Thanks, that is noted. '), call('c_prev', 'test_run_agent', { draftId }), call('c_launch', 'launch_agent', { draftId, overrideBlockers: ['channel_not_connected_whatsapp'] })], 'tool-calls'); }
      return step(text('Done.'));
    });
    const s2 = await say(who, 'looks right', t2);
    expect((await rows(`SELECT consent FROM leads WHERE workspace_id=$1 AND id=$2`, [A.wsId, lead.id]))[0].consent).toBe('existing_contact');
    const audit1 = await rows(`SELECT tool, outcome, args_preview FROM assistant_audit WHERE workspace_id=$1 AND tool='confirm_existing_contact' ORDER BY id`, [A.wsId]);
    expect(audit1.map((r) => r.outcome)).toEqual(['pending_approval', 'approved_executed']);
    expect(audit1[1]!.args_preview).toContain('[chat_confirmation]');
    expect(s2.chunks.some((c) => c.type === 'approval-decided' && c.decision === 'approved')).toBe(true);
    expect(t2.steps()).toBeLessThanOrEqual(3);
    const card = s2.chunks.find((c) => c.type === 'data-start_card')!;
    expect(card.data).toMatchObject({ agentName: 'Say hi to Prakhar', autonomy: 'acts_alone', audience: 'Prakhar' });
    expect(card.data.steps.map((x: any) => x.timing)).toEqual(['Right away', '+5 min', '+10 min']); // exact times
    // INTENTIONALLY CHANGED (plan-driven pacing, 2026-11-26): the plan decides one person's timing, so nothing is held before launch; the card only says how many the number can send today
    expect(card.data.notes.join(' ')).not.toMatch(/held by your sending rules|20 hours|test contact/);
    expect(card.data.notes.join(' ')).toMatch(/Your number can send up to 5 more today/);
    expect(card.data.messages.some((m: any) => m.held)).toBe(false);
    expect(JSON.stringify(s2.chunks)).not.toMatch(/test mode|dry.?run/i);
    expect(s2.words.trim().length).toBeGreaterThan(10);
    expect(await agents()).toBe(a0); // nothing created yet: the launch waits for the second yes

    // 3. "yes": the ONE approval creates AND starts the agent.
    const t3 = dynamic((n, seen) => (n === 0 ? step(text(`Started. ${grab(seen, /"name":"(Say hi to Prakhar)"/)} is running: the first hi goes out now, the next two five minutes apart.`)) : step(text('Done.'))));
    const s3 = await say(who, 'yes', t3);
    expect(t3.steps()).toBeLessThanOrEqual(3);
    expect(s3.words).toMatch(/running/);
    expect(await agents()).toBe(a0 + 1);
    const ag = (await rows(`SELECT id, status, stop_rules, autonomy FROM agents WHERE workspace_id=$1 AND name='Say hi to Prakhar'`, [A.wsId]))[0];
    expect(ag).toMatchObject({ status: 'running', autonomy: 'acts_alone' });
    expect(ag.stop_rules.onlyLeads).toEqual([lead.id]);
    const stepsDb = await rows(`SELECT delay_minutes FROM agent_steps WHERE workspace_id=$1 AND agent_id=$2 ORDER BY position`, [A.wsId, ag.id]);
    expect(stepsDb.map((r) => Number(r.delay_minutes))).toEqual([0, 5, 5]);
    expect(await drafts()).toBe(1); // one draft row, never a pile of orphans
    const audit2 = await rows(`SELECT outcome, args_preview FROM assistant_audit WHERE workspace_id=$1 AND tool='launch_agent' ORDER BY id`, [A.wsId]);
    expect(audit2.map((r) => r.outcome)).toEqual(['pending_approval', 'approved_executed']);
    expect(audit2[1]!.args_preview).toContain('[chat_confirmation]');

    // 4. the step runner: the first hi goes through the policy gate now; the next is scheduled five minutes after it, and the gate decides when it can go.
    await w.app.runtime.tick();
    const events = await rows(`SELECT kind, channel, payload FROM events WHERE workspace_id=$1 AND lead_id=$2 AND kind IN ('message_sent','policy_block') ORDER BY id`, [A.wsId, lead.id]);
    expect(events.filter((e) => e.kind === 'message_sent').length).toBe(1);
    const enr = (await rows(`SELECT current_step, next_run_at FROM agent_enrollments WHERE workspace_id=$1 AND agent_id=$2`, [A.wsId, ag.id]))[0];
    expect(Number(enr.current_step)).toBe(1);
    // INTENTIONALLY CHANGED (plan-driven pacing): five minutes later the second hi is due and goes out; the old 20-hour per-person hold no longer applies to agent sends
    await rows(`UPDATE agent_enrollments SET next_run_at = '2026-11-02T04:59:00Z'::timestamptz WHERE workspace_id=$1 AND agent_id=$2`, [A.wsId, ag.id]);
    w.setNow(Date.parse('2026-11-02T05:05:00Z')); await w.app.runtime.tick();
    expect(await count(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$1 AND lead_id=$2 AND kind='message_sent'`, [A.wsId, lead.id])).toBe(2);
    expect(await count(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$1 AND lead_id=$2 AND kind='policy_block'`, [A.wsId, lead.id])).toBe(0);
    const held = (await rows(`SELECT current_step, next_run_at FROM agent_enrollments WHERE workspace_id=$1 AND agent_id=$2`, [A.wsId, ag.id]))[0];
    expect(Number(held.current_step)).toBe(2); // on to the third hi
    // the activity line is truthful: WhatsApp is not connected in this world, so the first one was NOT sent
    const act = await (await w.call('GET', `/api/v1/workspaces/${A.wsId}/agents/${ag.id}/activity`, who)).json() as any;
    expect(act.events.some((e: any) => e.result === "Not sent: WhatsApp isn't connected")).toBe(true);
    expect(act.events.some((e: any) => /Waiting until/.test(e.result ?? ''))).toBe(false); // nothing is held
  });

  it('a yes with more than one thing waiting asks which; the model is not run', async () => {
    const who = A.users.member!;
    const m1 = dynamic((n) => (n === 0 ? step([...text('Two questions. '), call('q1', 'confirm_existing_contact', { leadId: 'nope1', name: 'X' }), call('q2', 'confirm_existing_contact', { leadId: 'nope2', name: 'Y' })], 'tool-calls') : step(text('ok'))));
    await say(who, 'ask me two things', m1);
    const m2 = dynamic(() => step(text('should not run')));
    const s = await say(who, 'yes', m2);
    expect(m2.steps()).toBe(0);
    expect(s.words).toMatch(/2 things waiting for you/);
  });
});
