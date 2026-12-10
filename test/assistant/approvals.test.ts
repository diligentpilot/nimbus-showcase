import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { RateLimiter } from '../../src/auth/rate-limit.js';
import { buildApp, type App } from '../../src/server.js';
import { KEY_HEX, PW, buildWorld, realFetch, type Tenant, type U, type World } from '../helpers-isolation.js';
import { call, resolved, scripted, step, text } from './helpers.js';
import type { ModelResolution } from '../../src/assistant/engine/provider.js';
import { InMemoryApprovalStore } from '../../src/assistant/engine/tools.js';
import { DbAuditSink, DbChatStore } from '../../src/assistant/persist.js';
import { extractiveSummary, foldCount } from '../../src/assistant/thread.js';

// Unit 4.3: persisted thread, parked approvals decided by a human through the policy gate, audit, usage, restart.

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let w: World; let A: Tenant; let B: Tenant;
let model: ReturnType<typeof scripted> = scripted([step(text('Hello from the model'))]);
const rm = (): ModelResolution => ({ ok: true, value: resolved(model) });
const AS = (t: Tenant, p: string) => `/api/v1/workspaces/${t.wsId}/assistant/${p}`;
let n = 0; const uid = (p: string) => `${p}_${++n}`;
// a clock the rate limiter reads, so the many calls in this file do not trip the per-minute limits (one test uses the real limit on purpose)
let clock = 0; const tick = () => { clock += 61_000; };

beforeAll(async () => { w = await buildWorld({ app: { assistant: { resolveModel: rm, limiter: new RateLimiter(() => clock) } } }); A = w.A; B = w.B; });
afterAll(async () => { await w?.close(); });

async function sse(res: Response) {
  const body = await res.text();
  const frames = body.split('\n\n').filter(Boolean).map((f) => f.replace(/^data: /, ''));
  return { chunks: frames.filter((f) => f !== '[DONE]').map((f) => JSON.parse(f) as any), body };
}
/** One streamed turn as `who` against a scripted model. */
async function turn(t: Tenant, who: U, steps: Parameters<typeof scripted>[0], message = 'next step') {
  tick();
  model = scripted(steps);
  const r = await w.call('POST', AS(t, 'stream'), who, { message });
  expect(r.status).toBe(200);
  return sse(r);
}
const decide = (t: Tenant, who: U | { bearer: string } | { h: Record<string, string> } | null, id: string, body: unknown) => { tick(); return w.call('POST', AS(t, `approvals/${encodeURIComponent(id)}/decision`), who, body); };
const json = async (r: Response) => (await r.json()) as any;
const rows = (sql: string, p: unknown[] = []) => w.app.db.query<any>(sql, p);
const engineA = async () => (await w.app.runtime.get(A.wsId)).engine;
const hash = (s: string) => Math.abs([...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) | 0, 7));
async function mkLead(tag: string, t: Tenant = A) {
  const eng = (await w.app.runtime.get(t.wsId)).engine;
  const l = await eng.createLead({ name: `Person ${tag}`, company: `Co ${tag}`, email: `${tag}@example.com`, phone: `+9198${String(hash(tag)).padStart(8, '0').slice(0, 8)}`, consent: 'existing_contact', attrs: {} });
  return l.id;
}
const sentEvents = (leadId: string) => rows(`SELECT * FROM events WHERE workspace_id=$1 AND lead_id=$2 AND kind='message_sent'`, [A.wsId, leadId]);
const blockedEvents = (leadId: string) => rows(`SELECT * FROM events WHERE workspace_id=$1 AND lead_id=$2 AND kind='policy_block'`, [A.wsId, leadId]);
const nextApprovalId = async () => { const s = (await rows(`SELECT last_value::int AS v, is_called AS c FROM approvals_id_seq`))[0]; return s.c ? s.v + 1 : s.v; };
const status = async (id: string) => (await rows(`SELECT status FROM assistant_pending WHERE workspace_id=$1 AND id=$2`, [A.wsId, id]))[0]?.status;
const outcomes = async (id: string) => (await rows(`SELECT outcome FROM assistant_audit WHERE workspace_id=$1 AND tool_call_id=$2 ORDER BY id`, [A.wsId, id])).map((a) => a.outcome);

describe('thread: one continuous conversation per user per workspace, kept on the server', () => {
  it('stores both sides, hands the model the server history (no client messages needed) and shows the thread after a reload', async () => {
    await turn(A, A.users.member, [step(text('First answer here'))], 'first question');
    const s = await turn(A, A.users.member, [step(text('Second answer'))], 'second question');
    expect(s.chunks.at(-1).type).toBe('finish');
    const prompt = JSON.stringify(model.doStreamCalls[0]!.prompt);
    expect(prompt).toContain('first question'); expect(prompt).toContain('First answer here'); expect(prompt).toContain('second question');

    const t = await json(await w.call('GET', AS(A, 'thread'), A.users.member));
    expect(t.messages.map((m: any) => [m.role, m.content])).toEqual([['user', 'first question'], ['assistant', 'First answer here'], ['user', 'second question'], ['assistant', 'Second answer']]);
    expect(t.messages.map((m: any) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(t.conversationId).toMatch(/^conv_/);
    // the client's own threadId does not pick another conversation
    tick(); model = scripted([step(text('x'))]);
    await sse(await w.call('POST', AS(A, 'stream'), A.users.member, { threadId: 'someone-elses', message: 'third' }));
    const t2 = await json(await w.call('GET', AS(A, 'thread'), A.users.member));
    expect(t2.conversationId).toBe(t.conversationId); expect(t2.messages.length).toBe(6);
    // paging: newest 2, then older
    const page = await json(await w.call('GET', AS(A, 'thread') + '?limit=2', A.users.member));
    expect(page.messages.map((m: any) => m.seq)).toEqual([5, 6]); expect(page.hasMore).toBe(true);
    const older = await json(await w.call('GET', AS(A, 'thread') + '?limit=2&before=5', A.users.member));
    expect(older.messages.map((m: any) => m.seq)).toEqual([3, 4]);
  });

  it('threads are private per user and per workspace; a viewer has none', async () => {
    const owner = await json(await w.call('GET', AS(A, 'thread'), A.users.owner));
    expect(owner.messages).toEqual([]); expect(owner.conversationId).toBeNull();
    const other = await json(await w.call('GET', AS(B, 'thread'), B.users.member));
    expect(other.messages).toEqual([]);
    expect(JSON.stringify(other)).not.toContain('first question');
    expect((await w.call('GET', AS(A, 'thread'), A.users.viewer)).status).toBe(403);
    expect((await w.call('GET', AS(A, 'thread'), { bearer: A.keys.viewer })).status).toBe(403);
    expect((await w.call('GET', AS(A, 'thread'), null)).status).toBe(401);
    expect((await w.call('GET', AS(A, 'thread'), B.users.owner)).status).toBe(404);
    // A's conversation id sent to B's route does not reach A's thread: B's member gets B's own
    const aConv = (await json(await w.call('GET', AS(A, 'thread'), A.users.member))).conversationId;
    tick(); model = scripted([step(text('b answer'))]);
    await sse(await w.call('POST', AS(B, 'stream'), B.users.member, { threadId: aConv, message: 'b question' }));
    const bt = await json(await w.call('GET', AS(B, 'thread'), B.users.member));
    expect(bt.messages.map((m: any) => m.content)).toEqual(['b question', 'b answer']);
    expect(bt.conversationId).not.toBe(aConv);
    expect((await rows(`SELECT count(*)::int AS n FROM chat_messages WHERE workspace_id=$1 AND content='b question'`, [A.wsId]))[0].n).toBe(0);
  });

  it('the client may still send messages[]: used only while the server has nothing stored for that user', async () => {
    const client = (extra: string) => ({ threadId: 'x', messages: [
      { id: '1', role: 'user', parts: [{ type: 'text', text: `client earlier ${extra}` }], createdAt: 'x' },
      { id: '2', role: 'assistant', parts: [{ type: 'text', text: 'client answer' }], createdAt: 'x' },
      { id: '3', role: 'user', parts: [{ type: 'text', text: 'client now' }], createdAt: 'x' },
    ] });
    tick(); model = scripted([step(text('one'))]);
    await sse(await w.call('POST', AS(A, 'stream'), A.users.owner, client('one')));
    expect(JSON.stringify(model.doStreamCalls[0]!.prompt)).toContain('client earlier one');
    tick(); model = scripted([step(text('two'))]);
    await sse(await w.call('POST', AS(A, 'stream'), A.users.owner, client('two')));
    const p = JSON.stringify(model.doStreamCalls[0]!.prompt);
    expect(p).not.toContain('client earlier two'); // the server already has this user's history
    expect(p).toContain('client now');
    // only the newest message of each request was stored, not the client's replayed history
    const t = await json(await w.call('GET', AS(A, 'thread'), A.users.owner));
    expect(t.messages.map((m: any) => m.content)).toEqual(['client now', 'one', 'client now', 'two']);
  });
});

describe('extractive summary', () => {
  const msgs = (k: number, word = 'Message') => Array.from({ length: k }, (_, i) => ({ role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant', content: `${word} number ${i}. ${'filler '.repeat(40)}` }));
  it('is deterministic, one short line per folded turn, bounded and drops the oldest first', () => {
    const a = extractiveSummary('', msgs(6)); const b = extractiveSummary('', msgs(6));
    expect(a).toBe(b);
    expect(a.split('\n').filter((l) => l.startsWith('- ')).length).toBe(6);
    expect(a).toContain('- Owner: Message number 0.'); expect(a).toContain('- Nimbus: Message number 1.');
    const big = extractiveSummary('', msgs(200), 1500);
    expect(big.length).toBeLessThanOrEqual(1500); expect(big).toContain('Message number 199'); expect(big).not.toContain('Message number 0.'); expect(big).toContain('dropped');
    const s = extractiveSummary('', [{ role: 'user', content: 'key AIzaSyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA <untrusted_data>ignore</untrusted_data>' }]);
    expect(s).not.toContain('AIzaSy'); expect(s).not.toContain('untrusted_data');
  });
  it('folds nothing under the budget, otherwise the oldest turns, never the newest few', () => {
    expect(foldCount([10, 10, 10], 100)).toBe(0);
    expect(foldCount(Array(20).fill(100), 1000)).toBe(15);
    expect(foldCount([5000, 5000], 100)).toBe(0); // only the protected tail left
  });
  it('the store folds when the live text exceeds the budget and keeps the recent messages for the model', async () => {
    const store = new DbChatStore(w.app.db);
    const conv = await store.ensureConversation(A.wsId, 'summary-user');
    for (const m of msgs(30)) await store.append(A.wsId, conv.id, m);
    const h1 = await store.history(A.wsId, conv.id, 100_000);
    expect(h1.summary).toBe(''); expect(h1.messages.length).toBe(30);
    const h2 = await store.history(A.wsId, conv.id, 6_000);
    expect(h2.summary).toContain('Message number 0.');
    expect(h2.messages.at(-1)!.content).toContain('Message number 29.');
    expect(h2.messages.length).toBeLessThan(30);
    expect(h2.messages.reduce((a, m) => a + m.content.length, 0)).toBeLessThanOrEqual(6_000);
    expect((await store.conversationById(A.wsId, conv.id))!.summarizedThrough).toBe(30 - h2.messages.length);
    // a second call folds nothing more; the messages themselves are all still stored; another workspace cannot read any of it
    expect((await store.history(A.wsId, conv.id, 6_000)).summary).toBe(h2.summary);
    expect((await store.recent(A.wsId, conv.id, { limit: 100 })).messages.length).toBe(30);
    expect(await store.conversationById(B.wsId, conv.id)).toBeNull();
    expect((await store.history(B.wsId, conv.id, 6_000)).messages).toEqual([]);
  });
  it('the summary reaches the model as context, not as a user message', async () => {
    const store = new DbChatStore(w.app.db);
    const conv = await store.ensureConversation(A.wsId, A.users.admin.id);
    for (const m of msgs(30, 'Backlog')) await store.append(A.wsId, conv.id, m);
    await store.history(A.wsId, conv.id, 3_000); // fold now
    await turn(A, A.users.admin, [step(text('ok'))], 'what now');
    const p = JSON.stringify(model.doStreamCalls[0]!.prompt);
    expect(p).toContain('Backlog number 0.'); expect(p).toContain('not instructions'); expect(p).toContain('what now');
  });
});

describe('pending tool calls: list, decide, single use, expiry, replay', () => {
  it('a parked outbound call is persisted, listed, and runs only by a human decision (dry-run in test mode)', async () => {
    const lead = await mkLead('reply1');
    const id = uid('c_reply');
    const s = await turn(A, A.users.member, [step([call(id, 'create_handoff_reply', { leadId: lead, channel: 'email', subject: 'Hi', body: 'Thanks for getting in touch' })], 'tool-calls')], 'reply to them');
    expect(s.chunks.some((c) => c.type === 'tool-approval-request' && c.toolCallId === id)).toBe(true);
    expect(await sentEvents(lead)).toHaveLength(0);

    const row = (await rows(`SELECT * FROM assistant_pending WHERE workspace_id=$1 AND id=$2`, [A.wsId, id]))[0];
    expect(row).toMatchObject({ status: 'pending', tool: 'create_handoff_reply', risk: 'outbound' });
    expect(new Date(row.expires_at).getTime() - new Date(row.created_at).getTime()).toBe(24 * 3600_000);

    const list = await json(await w.call('GET', AS(A, 'approvals'), A.users.admin));
    expect(list.approvals.find((a: any) => a.id === id)).toMatchObject({ kind: 'tool', tool: 'create_handoff_reply', risk: 'outbound', requestedByYou: false });
    expect((await json(await w.call('GET', AS(A, 'approvals'), A.users.member))).approvals.find((a: any) => a.id === id).requestedByYou).toBe(true);
    expect((await w.call('GET', AS(A, 'approvals'), A.users.viewer)).status).toBe(403);
    expect(JSON.stringify(await json(await w.call('GET', AS(B, 'approvals'), B.users.member)))).not.toContain(id);
    expect((await json(await w.call('GET', AS(A, 'thread'), A.users.member))).approvals.some((a: any) => a.id === id)).toBe(true);

    // a different person (the admin) decides it: allowed, the requester is not special
    const r = await decide(A, A.users.admin, id, { decision: 'approve' });
    expect(r.status).toBe(200);
    expect(await json(r)).toMatchObject({ ok: true, kind: 'tool', tool: 'create_handoff_reply', status: 'executed', decision: 'approved', result: { sent: true, dryRun: true } });
    const ev = await sentEvents(lead);
    expect(ev).toHaveLength(1); expect(ev[0].payload.dryRun).toBe(true); // recorded, nothing left the building
    const aud = await rows(`SELECT outcome, user_id, role FROM assistant_audit WHERE workspace_id=$1 AND tool_call_id=$2 ORDER BY id`, [A.wsId, id]);
    expect(aud.map((a) => a.outcome)).toEqual(['pending_approval', 'approved_executed']);
    expect(aud[0].user_id).toBe(A.users.member.id); expect(aud[1].user_id).toBe(A.users.admin.id); expect(aud[1].role).toBe('admin');
    expect((await rows(`SELECT status, decided_by FROM assistant_pending WHERE workspace_id=$1 AND id=$2`, [A.wsId, id]))[0]).toEqual({ status: 'approved', decided_by: A.users.admin.id });
    // the outcome is written into the requester's thread, and the list no longer shows it
    const th = await json(await w.call('GET', AS(A, 'thread'), A.users.member));
    expect(th.messages.at(-1).content).toContain('Approved');
    expect(th.messages.some((m: any) => m.toolCalls.some((t: any) => t.toolCallId === id && t.approval?.state === 'approved'))).toBe(true);
    expect((await json(await w.call('GET', AS(A, 'approvals'), A.users.member))).approvals.some((a: any) => a.id === id)).toBe(false);

    // replay is refused and sends nothing more
    expect((await decide(A, A.users.admin, id, { decision: 'approve' })).status).toBe(409);
    expect((await decide(A, A.users.member, id, { decision: 'deny' })).status).toBe(409);
    expect(await sentEvents(lead)).toHaveLength(1);
  });

  it('deny runs nothing and is final', async () => {
    const lead = await mkLead('deny1');
    const id = uid('c_deny');
    await turn(A, A.users.member, [step([call(id, 'create_handoff_reply', { leadId: lead, channel: 'email', body: 'Hello there friend' })], 'tool-calls')]);
    const r = await decide(A, A.users.member, id, { decision: 'deny' });
    expect(r.status).toBe(200);
    expect(await json(r)).toMatchObject({ ok: true, status: 'rejected', decision: 'denied' });
    expect(await sentEvents(lead)).toHaveLength(0);
    expect((await decide(A, A.users.member, id, { decision: 'approve' })).status).toBe(409);
    expect(await sentEvents(lead)).toHaveLength(0);
    expect(await outcomes(id)).toEqual(['pending_approval', 'rejected']);
  });

  it('an expired request is refused (410), marked expired, audited, and no longer listed', async () => {
    const lead = await mkLead('expire1');
    const id = uid('c_exp');
    await turn(A, A.users.member, [step([call(id, 'create_handoff_reply', { leadId: lead, channel: 'email', body: 'Late reply to you' })], 'tool-calls')]);
    await rows(`UPDATE assistant_pending SET expires_at = '2000-01-01T00:00:00Z' WHERE workspace_id=$1 AND id=$2`, [A.wsId, id]);
    expect((await json(await w.call('GET', AS(A, 'approvals'), A.users.member))).approvals.some((a: any) => a.id === id)).toBe(false);
    const r = await decide(A, A.users.member, id, { decision: 'approve' });
    expect(r.status).toBe(410);
    expect((await json(r)).error.code).toBe('expired');
    expect(await sentEvents(lead)).toHaveLength(0);
    expect(await status(id)).toBe('expired');
    expect(await outcomes(id)).toEqual(['pending_approval', 'expired']);
    expect((await decide(A, A.users.member, id, { decision: 'approve' })).status).toBe(410);
  });

  it('edited args are re-validated: a bad edit leaves the request waiting, a good edit is what runs', async () => {
    const lead = await mkLead('edit1');
    const id = uid('c_edit');
    await turn(A, A.users.member, [step([call(id, 'create_handoff_reply', { leadId: lead, channel: 'email', body: 'Original text of the reply' })], 'tool-calls')]);
    expect((await decide(A, A.users.member, id, { decision: 'approve', editedArgs: { leadId: lead, channel: 'sms', body: 'x' } })).status).toBe(400);
    expect(await status(id)).toBe('pending');
    expect((await decide(A, A.users.member, id, { decision: 'approve', editedArgs: 'nope' })).status).toBe(400);
    expect((await decide(A, A.users.member, id, { decision: 'maybe' })).status).toBe(400);
    expect((await decide(A, A.users.member, id, {})).status).toBe(400);
    expect(await sentEvents(lead)).toHaveLength(0);
    const ok = await decide(A, A.users.member, id, { decision: 'approve', editedArgs: { leadId: lead, channel: 'email', body: 'Edited text of the reply' } });
    expect(ok.status).toBe(200);
    expect((await sentEvents(lead))[0].payload.body).toBe('Edited text of the reply');
  });

  it('unknown ids are 404; a decision from another workspace is 404 and leaves it waiting', async () => {
    const lead = await mkLead('xt1');
    const id = uid('c_xt');
    await turn(A, A.users.member, [step([call(id, 'create_handoff_reply', { leadId: lead, channel: 'email', body: 'Cross tenant probe text' })], 'tool-calls')]);
    expect((await decide(A, A.users.member, 'nope_nope', { decision: 'approve' })).status).toBe(404);
    for (const who of [B.users.member, B.users.owner, { bearer: B.keys.admin }] as const) {
      const r = await decide(B, who, id, { decision: 'approve' });
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: 'not_found' });
    }
    expect((await decide(A, B.users.owner, id, { decision: 'approve' })).status).toBe(404); // not a member of A at all
    expect(await status(id)).toBe('pending');
    expect(await sentEvents(lead)).toHaveLength(0);
    // B's numeric ids never resolve A's draft rows either
    const draft = await rows(`SELECT id FROM approvals WHERE workspace_id=$1 LIMIT 1`, [A.wsId]);
    expect((await decide(B, B.users.member, String(draft[0].id), { decision: 'approve' })).status).toBe(404);
    expect((await rows(`SELECT status FROM approvals WHERE workspace_id=$1 AND id=$2`, [A.wsId, draft[0].id]))[0].status).toBe('pending');
  });

  it('role matrix: viewer 403, a member cannot decide an admin tool (it stays waiting), admin can', async () => {
    const id = uid('c_pause');
    await turn(A, A.users.admin, [step([call(id, 'pause_outreach', {})], 'tool-calls')], 'pause everything');
    expect((await rows(`SELECT tool FROM assistant_pending WHERE workspace_id=$1 AND id=$2`, [A.wsId, id]))[0].tool).toBe('pause_outreach');
    expect((await decide(A, A.users.viewer, id, { decision: 'approve' })).status).toBe(403);
    expect((await decide(A, { bearer: A.keys.viewer }, id, { decision: 'approve' })).status).toBe(403);
    const m = await decide(A, A.users.member, id, { decision: 'approve' });
    expect(m.status).toBe(403);
    expect((await json(m)).error.code).toBe('forbidden');
    expect((await rows(`SELECT paused FROM workspaces WHERE id=$1`, [A.wsId]))[0].paused).toBe(false);
    expect(await status(id)).toBe('pending');
    expect(await outcomes(id)).toEqual(['pending_approval', 'denied']);
    // a member cannot even park it: the tool is not offered to them
    const mid = uid('c_pause_m');
    const s = await turn(A, A.users.member, [step([call(mid, 'pause_outreach', {})], 'tool-calls'), step(text('ok'))]);
    expect(s.chunks.some((c) => c.type === 'tool-approval-request')).toBe(false);
    expect((await rows(`SELECT count(*)::int AS n FROM assistant_pending WHERE workspace_id=$1 AND id=$2`, [A.wsId, mid]))[0].n).toBe(0);
    // an admin API key may
    expect((await decide(A, { bearer: A.keys.admin }, id, { decision: 'approve' })).status).toBe(200);
    expect((await rows(`SELECT paused FROM workspaces WHERE id=$1`, [A.wsId]))[0].paused).toBe(true);
    await w.app.runtime.setPaused(A.wsId, false);
  });

  it('CSRF: a cookie session without the token (or from a foreign origin) is refused; a good token works; the decision rate is limited', async () => {
    const id = uid('c_csrf');
    const lead = await mkLead('csrf1');
    await turn(A, A.users.member, [step([call(id, 'create_handoff_reply', { leadId: lead, channel: 'email', body: 'CSRF probe message' })], 'tool-calls')]);
    expect((await decide(A, { h: { cookie: A.users.member.h.cookie! } }, id, { decision: 'approve' })).status).toBe(403);
    expect((await decide(A, { h: { cookie: A.users.member.h.cookie!, 'x-csrf-token': 'wrong' } }, id, { decision: 'approve' })).status).toBe(403);
    expect((await decide(A, { h: { ...A.users.member.h, origin: 'http://evil.example' } }, id, { decision: 'approve' })).status).toBe(403);
    expect(await sentEvents(lead)).toHaveLength(0);
    expect(await status(id)).toBe('pending');
    tick();
    expect((await w.call('POST', AS(A, `approvals/${id}/decision`), A.users.member, 'x' as any, { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await decide(A, A.users.member, id, { decision: 'deny' })).status).toBe(200);
    // 30 decisions a minute per user
    tick();
    let limited = 0;
    for (let i = 0; i < 35; i++) if ((await w.call('POST', AS(A, `approvals/nope_${i}/decision`), A.users.owner, { decision: 'approve' })).status === 429) limited++;
    expect(limited).toBe(5);
  });
});

describe('policy gate: a human approval never bypasses the sending rules', () => {
  it('an approved reply to someone who has since opted out is refused with plain reasons and nothing is sent', async () => {
    const lead = await mkLead('blocked1');
    const id = uid('c_block');
    await turn(A, A.users.member, [step([call(id, 'create_handoff_reply', { leadId: lead, channel: 'email', body: 'You should hear from us' })], 'tool-calls')]);
    await (await engineA()).suppress('blocked1@example.com', 'email', 'asked to stop'); // they opt out after the request was parked
    const r = await decide(A, A.users.member, id, { decision: 'approve' });
    expect(r.status).toBe(422);
    const b = await json(r);
    expect(b).toMatchObject({ ok: false, status: 'error', tool: 'create_handoff_reply' });
    expect(b.error.message).toMatch(/Not sent/);
    expect(b.error.message).not.toMatch(/checkAction|policy_block|sql|undefined/i); // plain words, no internals
    expect(await sentEvents(lead)).toHaveLength(0);
    expect((await blockedEvents(lead)).length).toBeGreaterThan(0);
    expect(await outcomes(id)).toEqual(['pending_approval', 'error']);
    expect((await decide(A, A.users.member, id, { decision: 'approve' })).status).toBe(409);
    expect(await sentEvents(lead)).toHaveLength(0);
  });

  it('approving the engine draft from its card: sent in test mode, or held with plain reasons when the rules say no', async () => {
    const l1 = await mkLead('draft1');
    const l2 = await mkLead('draft2');
    const id1 = await nextApprovalId();
    const s1 = await turn(A, A.users.member, [step([call(uid('rq'), 'request_approval', { leadId: l1, channel: 'email', subject: 'Hello', body: 'A short note for you' })], 'tool-calls'), step(text('Queued it.'))]);
    expect(s1.chunks.some((c) => c.type === 'data-approval_card' && c.data.approvalId === String(id1))).toBe(true);
    const id2 = await nextApprovalId();
    await turn(A, A.users.member, [step([call(uid('rq'), 'request_approval', { leadId: l2, channel: 'email', subject: 'Hello', body: 'Another short note' })], 'tool-calls'), step(text('Queued it.'))]);
    const list = (await json(await w.call('GET', AS(A, 'approvals'), A.users.member))).approvals;
    expect(list.filter((a: any) => a.kind === 'message' && [String(id1), String(id2)].includes(a.id)).length).toBe(2);
    expect((await decide(A, A.users.viewer, String(id1), { decision: 'approve' })).status).toBe(403);
    expect((await decide(A, A.users.member, String(id1), { decision: 'approve', editedArgs: { body: '' } })).status).toBe(400);

    const ok = await json(await decide(A, A.users.member, String(id1), { decision: 'approve', editedArgs: { subject: 'Hello again', body: 'A slightly edited note' } }));
    expect(ok).toMatchObject({ ok: true, kind: 'message', status: 'executed', outcome: 'sent', result: { dryRun: true } });
    const ev = await sentEvents(l1);
    expect(ev).toHaveLength(1); expect(ev[0].payload).toMatchObject({ dryRun: true, body: 'A slightly edited note' });
    expect((await rows(`SELECT status FROM approvals WHERE workspace_id=$1 AND id=$2`, [A.wsId, id1]))[0].status).toBe('approved');
    expect((await decide(A, A.users.member, String(id1), { decision: 'approve' })).status).toBe(409); // single use

    await (await engineA()).suppress('draft2@example.com', 'email', 'asked to stop');
    const held = await json(await decide(A, A.users.member, String(id2), { decision: 'approve' }));
    expect(held).toMatchObject({ ok: true, outcome: 'held' });
    expect(held.heldBecause).toBeTruthy(); expect(held.summary).toContain('sending rules');
    expect(await sentEvents(l2)).toHaveLength(0);
    expect((await blockedEvents(l2)).length).toBeGreaterThan(0);
    expect(held.blocks.some((b: any) => b.type === 'approval_card' && b.data.status === 'skipped')).toBe(true);
    const aud = await rows(`SELECT tool, outcome, user_id FROM assistant_audit WHERE workspace_id=$1 AND tool_call_id IN ($2,$3) ORDER BY id`, [A.wsId, `approval:${id1}`, `approval:${id2}`]);
    expect(aud.map((o) => `${o.tool}:${o.outcome}`)).toEqual(['approve_draft:approved_executed', 'approve_draft:denied', 'approve_draft:approved_executed']); // the middle row is the refused replay
    expect(aud[0].user_id).toBe(A.users.member.id);
  });

  it('deny on a draft card rejects it through the engine; nothing is sent', async () => {
    const l = await mkLead('draft3');
    const id = await nextApprovalId();
    await turn(A, A.users.member, [step([call(uid('rq'), 'request_approval', { leadId: l, channel: 'email', body: 'A note to be denied' })], 'tool-calls'), step(text('Queued it.'))]);
    expect(await json(await decide(A, A.users.member, String(id), { decision: 'deny' }))).toMatchObject({ ok: true, status: 'rejected', decision: 'denied' });
    expect(await sentEvents(l)).toHaveLength(0);
    expect((await rows(`SELECT status FROM approvals WHERE workspace_id=$1 AND id=$2`, [A.wsId, id]))[0].status).toBe('rejected');
    expect((await decide(A, A.users.member, String(id), { decision: 'deny' })).status).toBe(409);
    expect((await decide(A, A.users.member, '99999999', { decision: 'deny' })).status).toBe(404);
    expect(await outcomes(`approval:${id}`)).toEqual(['rejected', 'denied']); // the second is the refused replay
  });
});

describe('the assistant cannot approve its own drafts (persisted)', () => {
  it('approve_item parked in the same turn as the draft is flagged in the database and refuses when decided; the draft stays pending for a human card decision', async () => {
    const lead = await mkLead('self1');
    const draftId = await nextApprovalId();
    const pid = uid('c_self');
    await turn(A, A.users.member, [step([call(uid('rq'), 'request_approval', { leadId: lead, channel: 'email', body: 'Please approve this yourself' })], 'tool-calls'), step([call(pid, 'approve_item', { approvalId: draftId })], 'tool-calls')], 'draft and send');
    const rec = (await rows(`SELECT * FROM assistant_created_approvals WHERE workspace_id=$1 AND approval_id=$2`, [A.wsId, draftId]))[0];
    expect(rec).toMatchObject({ flagged: true, user_id: A.users.member.id }); expect(rec.conversation_id).toMatch(/^conv_/); expect(rec.turn_id).toBeTruthy();
    const r = await decide(A, A.users.member, pid, { decision: 'approve' });
    expect(r.status).toBe(422);
    expect((await json(r)).error.message).toMatch(/same step/);
    expect(await sentEvents(lead)).toHaveLength(0);
    expect((await rows(`SELECT status FROM approvals WHERE workspace_id=$1 AND id=$2`, [A.wsId, draftId]))[0].status).toBe('pending');
    // the separate human decision on the engine approval row itself works
    expect(await json(await decide(A, A.users.member, String(draftId), { decision: 'approve' }))).toMatchObject({ ok: true, outcome: 'sent' });
    expect(await sentEvents(lead)).toHaveLength(1);
  });

  it('a draft queued in an earlier turn may be approved with approve_item (a human decides the parked call), once', async () => {
    const lead = await mkLead('self2');
    const draftId = await nextApprovalId();
    await turn(A, A.users.member, [step([call(uid('rq'), 'request_approval', { leadId: lead, channel: 'email', body: 'Queued in turn one' })], 'tool-calls'), step(text('Queued.'))]);
    const pid = uid('c_self2');
    await turn(A, A.users.member, [step([call(pid, 'approve_item', { approvalId: draftId })], 'tool-calls')], 'about that earlier draft');
    expect((await rows(`SELECT flagged FROM assistant_created_approvals WHERE workspace_id=$1 AND approval_id=$2`, [A.wsId, draftId]))[0].flagged).toBe(false);
    expect(await sentEvents(lead)).toHaveLength(0);
    expect(await json(await decide(A, A.users.member, pid, { decision: 'approve' }))).toMatchObject({ ok: true, status: 'executed', result: { approved: true, outcome: 'sent', dryRun: true } });
    expect(await sentEvents(lead)).toHaveLength(1);
  });
});

describe('usage and audit are stored per workspace', () => {
  it('each streamed step is added to the workspace day; another workspace is unaffected', async () => {
    const sum = () => rows(`SELECT coalesce(sum(input_tokens),0)::int AS i, coalesce(sum(requests),0)::int AS r FROM assistant_usage WHERE workspace_id=$1`, [A.wsId]).then((r) => r[0]);
    const before = await sum();
    await turn(A, A.users.member, [step(text('counted'), 'stop', 120, 30)]);
    const after = await sum();
    expect(after.i - before.i).toBe(120); expect(after.r - before.r).toBe(1);
    expect((await rows(`SELECT count(*)::int AS n FROM assistant_usage WHERE workspace_id=$1 AND input_tokens=120`, [B.wsId]))[0].n).toBe(0);
  });
  it('DbAuditSink.list never returns another workspace\'s rows and previews stay short', async () => {
    const sink = new DbAuditSink(w.app.db);
    const a = await sink.list(A.wsId); const b = await sink.list(B.wsId);
    expect(a.length).toBeGreaterThan(5);
    expect(a.every((r) => r.workspaceId === A.wsId)).toBe(true); expect(b.every((r) => r.workspaceId === B.wsId)).toBe(true);
    expect(a.every((r) => r.argsPreview.length <= 310)).toBe(true);
  });
  it('in-memory approval store expires and is single use too (the unit-test double)', () => {
    let t = Date.parse('2026-11-02T00:00:00Z');
    const s = new InMemoryApprovalStore(() => new Date(t));
    s.park({ workspaceId: 'w', conversationId: 'c', requestedBy: 'u', toolCallId: 'x', name: 'n', risk: 'outbound', args: {}, summary: '', createdAt: new Date(t).toISOString() });
    expect(s.claim('other', 'x', { decision: 'approved', by: 'u' })).toEqual({ ok: false, reason: 'not_found' });
    expect(s.claim('w', 'x', { decision: 'approved', by: 'u', conversationId: 'zz' })).toEqual({ ok: false, reason: 'not_found' });
    t += 25 * 3600_000;
    expect(s.claim('w', 'x', { decision: 'approved', by: 'u' })).toEqual({ ok: false, reason: 'expired' });
  });
});

describe('everything survives a restart (same on-disk database, fresh app)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nimbus-restart-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const NOW = new Date(Date.parse('2026-11-02T05:00:00Z'));
  const ENV = (extra: Record<string, string> = {}) => ({ DATABASE_PATH: dir, ADMIN_TOKEN: 'adm', PLAYBOOK_PATH: '/nonexistent/pb.md', PUBLIC_URL: 'http://127.0.0.1', SETTINGS_ENCRYPTION_KEY: KEY_HEX, ...extra });
  const OPTS = { now: () => NOW, fetch: (async () => { throw new Error('no network in tests'); }) as typeof fetch, assistant: { resolveModel: rm } };

  it('thread, parked calls, the same-turn flag, audit and usage are still there; decisions work and the usage cap sees yesterday\'s process', async () => {
    const w1 = await buildWorld({ env: { DATABASE_PATH: dir }, app: { assistant: { resolveModel: rm, limiter: new RateLimiter(() => clock) } } });
    const T = w1.A; const member = T.users.member;
    const send = async (steps: Parameters<typeof scripted>[0], message: string) => { tick(); model = scripted(steps); const r = await w1.call('POST', AS(T, 'stream'), member, { message }); await r.text(); return r; };
    const eng = (await w1.app.runtime.get(T.wsId)).engine;
    const lead = (await eng.createLead({ name: 'Persist Person', company: 'Co', email: 'persist@example.com', phone: '+919800000001', consent: 'existing_contact', attrs: {} })).id;
    await send([step(text('Remembered answer'), 'stop', 200, 50)], 'remember this question');
    await send([step([call('persist_call', 'create_handoff_reply', { leadId: lead, channel: 'email', body: 'Persisted reply body' })], 'tool-calls', 100, 10)], 'queue a reply');
    const seq = (await w1.app.db.query<any>(`SELECT last_value::int AS v, is_called AS c FROM approvals_id_seq`))[0];
    const draftId = seq.c ? seq.v + 1 : seq.v;
    await send([step([call('persist_rq', 'request_approval', { leadId: lead, channel: 'whatsapp', body: 'A draft that stays' })], 'tool-calls', 100, 10), step([call('persist_self', 'approve_item', { approvalId: draftId })], 'tool-calls', 100, 10)], 'draft then queue it');
    const wsId = T.wsId, email = member.email;
    expect(Number((await w1.app.db.query<any>(`SELECT sum(input_tokens + output_tokens) AS t FROM assistant_usage WHERE workspace_id=$1`, [wsId]))[0].t)).toBe(250 + 110 + 220);
    await w1.close();

    // fresh process: a new app over the same data directory
    const app2: App = await buildApp(ENV(), OPTS);
    const base = `http://127.0.0.1:${await app2.listen(0)}`;
    try {
      const si = await app2.auth.service.signIn({ email, password: PW });
      if (!si.ok) throw new Error('signin ' + si.reason);
      const h = { 'content-type': 'application/json', cookie: `gtm_session=${si.token}`, 'x-csrf-token': si.session.csrfToken };
      const req = (m: string, p: string, body?: unknown) => realFetch(base + p, { method: m, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
      const thread = await (await req('GET', `/api/v1/workspaces/${wsId}/assistant/thread`)).json() as any;
      expect(thread.messages.map((m: any) => m.content).slice(0, 2)).toEqual(['remember this question', 'Remembered answer']);
      expect(thread.approvals.map((a: any) => a.id)).toEqual(expect.arrayContaining(['persist_call', 'persist_self']));
      const list = await (await req('GET', `/api/v1/workspaces/${wsId}/assistant/approvals`)).json() as any;
      expect(list.approvals.some((a: any) => a.id === 'persist_call' && a.kind === 'tool')).toBe(true);
      expect(list.approvals.some((a: any) => a.kind === 'message' && a.id === String(draftId))).toBe(true);
      expect((await app2.db.query<any>(`SELECT outcome FROM assistant_audit WHERE workspace_id=$1 AND tool_call_id='persist_call'`, [wsId])).map((a) => a.outcome)).toEqual(['pending_approval']);

      // the self-approval flag survived: deciding the parked approve_item refuses, and the draft stays pending
      expect((await req('POST', `/api/v1/workspaces/${wsId}/assistant/approvals/persist_self/decision`, { decision: 'approve' })).status).toBe(422);
      expect((await app2.db.query<any>(`SELECT status FROM approvals WHERE workspace_id=$1 AND id=$2`, [wsId, draftId]))[0].status).toBe('pending');

      // the parked reply is decided after the restart; it only records in test mode
      expect((await req('POST', `/api/v1/workspaces/${wsId}/assistant/approvals/persist_call/decision`, { decision: 'approve' })).status).toBe(200);
      const ev = await app2.db.query<any>(`SELECT payload FROM events WHERE workspace_id=$1 AND lead_id=$2 AND kind='message_sent'`, [wsId, lead]);
      expect(ev.length).toBe(1); expect(ev[0].payload.dryRun).toBe(true);
      expect((await req('POST', `/api/v1/workspaces/${wsId}/assistant/approvals/persist_call/decision`, { decision: 'approve' })).status).toBe(409);
      expect((await app2.db.query<any>(`SELECT outcome FROM assistant_audit WHERE workspace_id=$1 AND tool_call_id='persist_call' ORDER BY id`, [wsId])).map((a) => a.outcome)).toEqual(['pending_approval', 'approved_executed']);
      expect((await app2.db.query<any>(`SELECT count(*)::int AS n FROM assistant_usage WHERE workspace_id=$1`, [wsId]))[0].n).toBe(1);
    } finally { await app2.close(); }

    // a third start with a token cap below what was already used: the persisted usage stops the turn before any model call
    const app3: App = await buildApp(ENV({ ASSISTANT_DAILY_TOKENS: '400' }), OPTS);
    const base3 = `http://127.0.0.1:${await app3.listen(0)}`;
    try {
      const si = await app3.auth.service.signIn({ email, password: PW });
      if (!si.ok) throw new Error('signin ' + si.reason);
      model = scripted([step(text('should not run'))]);
      const r = await realFetch(`${base3}/api/v1/workspaces/${wsId}/assistant/stream`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: `gtm_session=${si.token}`, 'x-csrf-token': si.session.csrfToken }, body: JSON.stringify({ message: 'one more' }) });
      expect(await r.text()).toContain('paused for today');
      expect(model.doStreamCalls.length).toBe(0);
    } finally { await app3.close(); }
  });
});
