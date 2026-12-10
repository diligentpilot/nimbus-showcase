/** Unit 18: Instagram and other social channels through Zernio. Real app and chat route, fake Zernio, scripted model, no network. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { buildWorld, type Tenant, type World } from './helpers-isolation.js';
import { FakeZernio, comment, dm, messageSent, signZernio } from './helpers-fake-zernio.js';
import { call, resolved, scripted, step, text, type Chunk } from './assistant/helpers.js';
import { runReplies } from '../src/replies/run.js';
import { saveSetting } from '../src/replies/store.js';
import { createSocialService } from '../src/social/service.js';
import { scoped } from '../src/tenancy/scope.js';
import type { ModelResolution } from '../src/assistant/engine/provider.js';
import type { LLM } from '../src/llm/types.js';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

const PUBLIC = 'https://gtm.example.test';
const KEY = 'sk_test_platform';
const zernio = new FakeZernio();
let w: World; let A: Tenant; let B: Tenant;
let model: ReturnType<typeof scripted> = scripted([step(text('ok'))]);
const rm = (): ModelResolution => ({ ok: true, value: resolved(model) });
let asked = '';
const PLAIN = { action: 'reply', body: 'Happy to help. What would you like to know?' };
let decided: Record<string, unknown> = PLAIN;
const replyModel: LLM = { async generate(req) { asked = JSON.stringify(req); return { text: JSON.stringify(decided), toolCalls: [] }; } };
const logs: string[] = [];

beforeAll(async () => {
  w = await buildWorld({ sending: 'free', env: { PUBLIC_URL: PUBLIC, AUTH_COOKIE_SECURE: 'false', ZERNIO_API_KEY: KEY }, app: { replyModel, assistant: { resolveModel: rm }, fetch: zernio.fetch as typeof fetch, dryRunOnly: false, echoWait: async () => {} } });
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { logs.push(JSON.stringify(a)); });
  A = w.A; B = w.B;
});
afterAll(async () => { await w?.close(); });

const db = (t: Tenant) => scoped(w.app.db, t.wsId);
const eng = async (t: Tenant) => (await w.app.runtime.get(t.wsId)).engine;
const api = async (m: string, p: string, t: Tenant = A, who: any = t.users.admin, body?: unknown) => { const r = await w.call(m, `/api/v1/workspaces/${t.wsId}${p}`, who, body); const raw = await r.text(); return { status: r.status, raw, body: raw ? JSON.parse(raw) : null }; };
const secret = () => zernio.hooks[0]!.secret as string;
const profile = (t: Tenant) => { const p = zernio.profiles.find((x) => x.externalId === t.wsId)!; return { id: p._id, externalId: t.wsId }; };
let accountA = '';
async function deliver(_t: Tenant, ev: unknown, key = secret()) {
  const raw = JSON.stringify(ev);
  const r = await fetch(`${w.base}/webhooks/zernio`, { method: 'POST', headers: { 'content-type': 'application/json', ...signZernio(key, raw) }, body: raw });
  await w.app.settled();
  return r.status;
}

async function replies(t: Tenant = A) { w.setNow(w.nowMs() + 60_000); const n = await runReplies(await eng(t)); await w.app.settled(); return n; }
const leadBy = async (t: Tenant, social: string) => (await db(t).query<any>(`SELECT * FROM leads WHERE workspace_id=$WS AND jsonb_exists(attrs->'socialIds', $1)`, [social]))[0];
const handoffs = async (t: Tenant, lead: string) => db(t).query<any>(`SELECT * FROM handoffs WHERE workspace_id=$WS AND lead_id=$1 AND status='open'`, [lead]);
const events = async (t: Tenant, lead: string, kind: string) => db(t).query<any>(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind=$2 ORDER BY id`, [lead, kind]);
async function say(t: Tenant, message: string, steps: Chunk[][]) {
  model = scripted(steps);
  const r = await w.call('POST', `/api/v1/workspaces/${t.wsId}/assistant/stream`, t.users.owner, { message });
  expect(r.status).toBe(200);
  const chunks = (await r.text()).split('\n\n').filter((f) => f.startsWith('data: {')).map((f) => JSON.parse(f.slice(6)) as any);
  await w.app.settled();
  return chunks;
}
const approve = async (t: Tenant, id: string) => { const r = await api('POST', `/assistant/approvals/${id}/decision`, t, t.users.owner, { decision: 'approve' }); expect(r.status, r.raw).toBe(200); return r.body; };
const respond = async (t: Tenant, channels: any[]) => saveSetting(db(t), { agentId: null, enabled: true, audience: 'everyone', newPeoplePerDay: 200, autonomy: 'acts_alone', instructions: '', channels, bookingLink: null }, new Date(w.nowMs()));

describe('connecting Instagram on the platform account', () => {
  it('only admins may connect, and another business is invisible', async () => {
    for (const who of [A.users.viewer, A.users.member]) expect((await api('POST', '/channels/instagram/connect', A, who)).status).toBe(403);
    expect((await w.call('POST', `/api/v1/workspaces/${B.wsId}/channels/instagram/connect`, A.users.owner)).status).toBe(404);
    expect((await api('GET', '/channels/instagram')).body).toEqual({ available: true, connected: false, accounts: [] });
    expect(zernio.calls).toEqual([]);
  });
  it('one click gives a sign-in link; the platform sets up the profile and one webhook, and no business sees a key', async () => {
    const link = await api('POST', '/channels/instagram/connect', A, A.users.admin);
    expect(link.status, link.raw).toBe(200);
    expect(link.body.url).toMatch(/^https:\/\/zernio\.com\/oauth\/instagram/);
    expect(zernio.profiles.map((p) => p.externalId)).toEqual([A.wsId]);
    expect(zernio.hooks).toHaveLength(1);
    expect(zernio.hooks[0]).toMatchObject({ url: `${PUBLIC}/webhooks/zernio`, events: ['message.received', 'comment.received', 'message.sent'], isActive: true });
    expect(zernio.hooks[0]!.profileIds ?? []).toEqual([]);
    accountA = zernio.addAccount(A.wsId)._id;
    const list = await api('GET', '/channels/instagram', A, A.users.viewer);
    expect(list.body).toEqual({ available: true, connected: true, accounts: [{ id: accountA, platform: 'instagram', username: 'acme', active: true }] });
    for (const raw of [link.raw, list.raw, (await api('GET', '/channels')).raw]) { expect(raw).not.toContain(KEY); expect(raw).not.toContain(secret()); }
    
    expect(logs.join('\n')).not.toContain(KEY);
    expect((await api('POST', '/channels/tiktok/connect', A, A.users.admin)).status).toBe(404);
  });
  it('a second business shares the one webhook, gets its own profile and sees only its own accounts', async () => {
    expect((await api('POST', '/channels/instagram/connect', B, B.users.admin)).status).toBe(200);
    expect(zernio.hooks).toHaveLength(1);
    expect(zernio.profiles).toHaveLength(2);
    zernio.addAccount(B.wsId, 'instagram', 'bravo');
    expect((await api('GET', '/channels/instagram', B, B.users.admin)).body.accounts.map((a: any) => a.username)).toEqual(['bravo']);
    expect((await api('GET', '/channels/instagram', A, A.users.admin)).body.accounts.map((a: any) => a.username)).toEqual(['acme']);
  });
  it('a webhook that was switched off or carries an old secret is put right on the next connect', async () => {
    const good = secret();
    Object.assign(zernio.hooks[0]!, { isActive: false, secret: 'old', name: 'Nimbus old' });
    expect((await api('POST', '/channels/instagram/connect', A, A.users.admin)).status).toBe(200);
    expect(zernio.hooks).toHaveLength(1);
    expect(zernio.hooks[0]).toMatchObject({ isActive: true, secret: good });
  });
  it('a business cannot choose its own key or profile', async () => {
    for (const key of ['ZERNIO_API_KEY', 'ZERNIO_PROFILE_ID']) expect((await api('PUT', '/settings', A, A.users.admin, { values: { [key]: profile(B).id } })).status).toBe(400);
    expect((await api('PUT', '/channels/instagram', A, A.users.admin, { apiKey: 'sk_mine' })).status).toBe(405);
  });
});

describe('messages and comments', () => {
  it('a delivery with a wrong signature is refused', async () => {
    expect(await deliver(A, dm({ profile: profile(A), accountId: accountA, text: 'hi' }), 'wrong-secret')).toBe(401);
  });
  it('a delivery reaches only the business that owns the profile', async () => {
    await respond(B, ['instagram']);
    const mixed = dm({ profile: { id: profile(A).id, externalId: B.wsId }, accountId: accountA, text: 'x', from: { id: 'ig_mix', username: 'mix.m' } });
    expect(await deliver(B, mixed)).toBe(200);
    expect(await leadBy(B, 'instagram:ig_mix')).toBeUndefined();
    expect(await leadBy(A, 'instagram:ig_mix')).toBeUndefined();
    await saveSetting(db(B), { agentId: null, enabled: false, audience: 'everyone', newPeoplePerDay: 200, autonomy: 'acts_alone', instructions: '', channels: ['instagram'], bookingLink: null }, new Date(w.nowMs()));
  });
  it('nothing is answered until a responder includes Instagram', async () => {
    await respond(A, ['email']);
    expect(await deliver(A, dm({ profile: profile(A), accountId: accountA, text: 'are you open?' }))).toBe(200);
    expect(await leadBy(A, 'instagram:ig_meera')).toBeUndefined();
    await replies();
    expect(zernio.sent).toHaveLength(0);
  });
  it('answers a direct message once, by direct message', async () => {
    await respond(A, ['email', 'instagram']);
    const ev = dm({ profile: profile(A), accountId: accountA, text: 'Do you take walk-ins?', messageId: 'pm_walkin' });
    expect(await deliver(A, ev)).toBe(200);
    expect(await deliver(A, ev)).toBe(200); // redelivered
    const lead = await leadBy(A, 'instagram:ig_meera');
    expect(lead.name).toBe('Meera');
    expect(await events(A, lead.id, 'message_received')).toHaveLength(1);
    await replies(); await replies();
    expect(zernio.sent).toHaveLength(1);
    expect(zernio.sent[0]).toMatchObject({ kind: 'dm', path: '/inbox/conversations/conv_meera/messages', body: { accountId: accountA, message: 'Happy to help. What would you like to know?' }, key: KEY });
    expect(zernio.calls.at(-1)!.idempotency).toBeTruthy();
    expect(asked).not.toContain('public');
    expect((await events(A, lead.id, 'message_sent'))[0].channel).toBe('instagram');
    expect(await handoffs(A, lead.id)).toHaveLength(0);
  });
  it('answers a comment in public, under the comment, and the writer knows it is public', async () => {
    zernio.sent.length = 0;
    await deliver(A, comment({ profile: profile(A), accountId: accountA, text: 'what are your timings?', commentId: 'c_timings' }));
    await replies();
    expect(zernio.sent).toHaveLength(1);
    expect(zernio.sent[0]).toMatchObject({ kind: 'comment', path: '/inbox/comments/post_1', body: { accountId: accountA, commentId: 'c_timings' } });
    expect(asked).toMatch(/public comment/i);
  });
  it('never answers its own comments, standby deliveries or another profile', async () => {
    zernio.sent.length = 0;
    const before = (await db(A).query(`SELECT 1 FROM inbound_messages WHERE workspace_id=$WS`)).length;
    await deliver(A, comment({ profile: profile(A), accountId: accountA, text: 'Happy to help.', author: { id: 'ig_acme', username: 'acme', isOwnAccount: true } }));
    await deliver(A, { ...dm({ profile: profile(A), accountId: accountA, text: 'x' }), metadata: { standby: true } });
    await deliver(A, dm({ profile: { id: 'prof_other', externalId: 'ws_nobody' }, accountId: 'acc_other', text: 'x' }));
    await replies();
    expect((await db(A).query(`SELECT 1 FROM inbound_messages WHERE workspace_id=$WS`)).length).toBe(before);
    expect(zernio.sent).toHaveLength(0);
    expect((await db(B).query(`SELECT 1 FROM inbound_messages WHERE workspace_id=$WS`)).length).toBe(0);
  });
  it('a refusal from the platform goes to the owner with the draft', async () => {
    zernio.sent.length = 0;
    zernio.sendError = { status: 400, body: { error: 'Outside the allowed window', code: 'invalid_request' } };
    await deliver(A, dm({ profile: profile(A), accountId: accountA, text: 'hello?', from: { id: 'ig_late', username: 'late.l', name: 'Late' }, conversationId: 'conv_late' }));
    await replies();
    const lead = await leadBy(A, 'instagram:ig_late');
    const [h] = await handoffs(A, lead.id);
    expect(JSON.stringify(h)).toContain('Happy to help');
    expect(zernio.sent).toHaveLength(0);
  });
  it('an echo of our own reply is nothing, but a message the owner typed takes the conversation over', async () => {
    const lead = await leadBy(A, 'instagram:ig_meera');
    const ours = (await events(A, lead.id, 'message_sent'))[0].payload.externalId as string;
    await deliver(A, messageSent({ profile: profile(A), accountId: accountA, messageId: ours, text: 'Happy to help.' }));
    expect(await handoffs(A, lead.id)).toHaveLength(0);
    await deliver(A, messageSent({ profile: profile(A), accountId: accountA, messageId: 'from_a_sequence', text: 'Weekly note', sentVia: 'sequence' }));
    expect(await handoffs(A, lead.id)).toHaveLength(0);
    await deliver(A, messageSent({ profile: profile(A), accountId: accountA, messageId: 'typed_by_owner', text: 'I will take this one', sentVia: 'human' }));
    expect((await handoffs(A, lead.id))[0].reason).toBe('You wrote to them yourself, so the agent has stepped back.');
  });
});

describe('Instagram and Facebook are separate channels', () => {
  const fb = (accountId: string, text: string) => { const e = dm({ profile: profile(A), accountId, text, from: { id: 'fb_nila', username: 'nila.f', name: 'Nila' }, conversationId: 'conv_nila' }) as any; e.message.platform = 'facebook'; e.account.platform = 'facebook'; return e; };
  let page = '';
  it('connecting one says nothing about the other', async () => {
    expect((await api('POST', '/channels/facebook/connect')).status).toBe(200);
    expect((await api('GET', '/channels/facebook')).body).toMatchObject({ connected: false, accounts: [] });
    page = zernio.addAccount(A.wsId, 'facebook', 'acme.page')._id;
    expect((await api('GET', '/channels/facebook')).body.accounts.map((a: any) => a.username)).toEqual(['acme.page']);
    expect((await api('GET', '/channels/instagram')).body.accounts.map((a: any) => a.username)).toEqual(['acme']);
  });
  it('Facebook is only answered once the responder includes it', async () => {
    zernio.sent.length = 0;
    await deliver(A, fb(page, 'hello from facebook'));
    await replies();
    expect(zernio.sent).toHaveLength(0);
    expect(await leadBy(A, 'facebook:fb_nila')).toBeUndefined();
    await respond(A, ['email', 'instagram', 'facebook']);
    await deliver(A, fb(page, 'anyone there?'));
    await replies();
    expect(zernio.sent).toHaveLength(1);
    expect(zernio.sent[0]!.body.accountId).toBe(page);
    const lead = await leadBy(A, 'facebook:fb_nila');
    expect((await events(A, lead.id, 'message_sent'))[0].channel).toBe('facebook');
  });
  it('disconnecting Facebook leaves Instagram connected', async () => {
    const r = await api('DELETE', '/channels/facebook');
    expect(r.status, r.raw).toBe(200);
    expect((await api('GET', '/channels/facebook')).body.accounts).toEqual([]);
    expect((await api('GET', '/channels/instagram')).body.connected).toBe(true);
    await respond(A, ['email', 'instagram']);
  });
  it('other platforms are not taken in', async () => {
    const e = fb('acc_x', 'x') as any; e.message.platform = 'tiktok'; e.account.platform = 'tiktok';
    const before = (await db(A).query(`SELECT 1 FROM inbound_messages WHERE workspace_id=$WS`)).length;
    expect(await deliver(A, e)).toBe(200);
    expect((await db(A).query(`SELECT 1 FROM inbound_messages WHERE workspace_id=$WS`)).length).toBe(before);
  });
});

describe('comment to direct message', () => {
  it('is set up on one approval card and a covered comment is not also answered', async () => {
    const proposed = await say(A, 'when someone comments PRICE send them our price list', [
      step([call('cd1', 'set_comment_to_dm', { accountId: accountA, name: 'Price list', keywords: ['price'], message: 'Here is our price list.', publicReply: 'Sent you a message.' })], 'tool-calls'),
      step(text('Waiting for you.'))]);
    expect(zernio.automations).toHaveLength(0);
    expect(JSON.stringify(proposed)).toContain('Here is our price list.');
    await approve(A, 'cd1');
    expect(zernio.automations).toHaveLength(1);
    expect(zernio.automations[0]).toMatchObject({ accountId: accountA, profileId: profile(A).id, keywords: ['price'], matchMode: 'word', dmMessage: 'Here is our price list.', commentReply: 'Sent you a message.' });
    zernio.sent.length = 0;
    const author = { id: 'ig_asha', username: 'asha.p', name: 'Asha' };
    await deliver(A, comment({ profile: profile(A), accountId: accountA, text: 'PRICE please', author }));
    await replies();
    expect(zernio.sent).toHaveLength(0);
    const lead = await leadBy(A, 'instagram:ig_asha');
    expect(await events(A, lead.id, 'message_received')).toHaveLength(0);
    expect(JSON.stringify(await events(A, lead.id, 'note'))).toContain('Price list');
    // the message Zernio then sends is recorded as the automation's, not as the owner stepping in
    await deliver(A, messageSent({ profile: profile(A), accountId: accountA, messageId: 'auto_dm_1', conversationId: 'conv_asha', text: 'Here is our price list.', automationId: zernio.automations[0].id, to: author }));
    expect(await handoffs(A, lead.id)).toHaveLength(0);
    expect((await events(A, lead.id, 'message_sent'))[0].payload.body).toBe('Here is our price list.');
    // her answer by direct message is answered
    await deliver(A, dm({ profile: profile(A), accountId: accountA, from: author, conversationId: 'conv_asha', text: 'and for two people?' }));
    await replies();
    expect(zernio.sent.map((s) => s.kind)).toEqual(['dm']);
    expect((await events(A, lead.id, 'message_received'))).toHaveLength(1);
  });
  it('is listed, and stopping it asks first', async () => {
    const [row] = await db(A).query<any>(`SELECT id FROM social_automations WHERE workspace_id=$WS`);
    await say(A, 'list them', [step([call('ls1', 'list_comment_to_dm', {})], 'tool-calls'), step(text('One.'))]);
    expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).toContain('Price list');
    await say(A, 'stop it', [step([call('st1', 'stop_comment_to_dm', { id: row.id })], 'tool-calls'), step(text('Waiting.'))]);
    expect(zernio.automations[0].isActive).toBe(true);
    await approve(A, 'st1');
    expect(zernio.automations[0].isActive).toBe(false);
  });
  it('another business cannot see or stop it', async () => {
    const [row] = await db(A).query<any>(`SELECT id FROM social_automations WHERE workspace_id=$WS`);
    zernio.automations[0].isActive = true;
    const chunks = await say(B, 'stop it', [step([call('stb', 'stop_comment_to_dm', { id: row.id })], 'tool-calls'), step(text('No.'))]);
    expect(JSON.stringify(chunks)).not.toContain('Price list');
    expect(zernio.automations[0].isActive).toBe(true);
    expect((await db(B).query(`SELECT 1 FROM social_automations WHERE workspace_id=$WS`)).length).toBe(0);
  });
});

describe('when the owner is involved', () => {
  it('a drafted reply waits for approval, shows as social, and goes out once approved', async () => {
    zernio.sent.length = 0;
    await saveSetting(db(A), { agentId: null, enabled: true, audience: 'everyone', newPeoplePerDay: 200, autonomy: 'asks_first', instructions: '', channels: ['email', 'instagram'], bookingLink: null }, new Date(w.nowMs()));
    await deliver(A, dm({ profile: profile(A), accountId: accountA, text: 'do you deliver?', from: { id: 'ig_dev', username: 'dev.d', name: 'Dev' }, conversationId: 'conv_dev' }));
    await replies();
    expect(zernio.sent).toHaveLength(0);
    const lead = await leadBy(A, 'instagram:ig_dev');
    const [row] = await db(A).query<any>(`SELECT id FROM approvals WHERE workspace_id=$WS AND lead_id=$1 AND status='pending'`, [lead.id]);
    await say(A, 'what needs me', [step([call('la1', 'who_needs_me', {})], 'tool-calls'), step(text('One.'))]);
    expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).toContain('instagram');
    const listed = await api('GET', '/assistant/approvals', A, A.users.owner);
    expect(listed.raw).toContain('Dev');
    await approve(A, String(row.id));
    expect(zernio.sent).toHaveLength(1);
    expect(zernio.sent[0]).toMatchObject({ kind: 'dm', path: '/inbox/conversations/conv_dev/messages' });
    await respond(A, ['email', 'instagram']);
  });
  it('the owner can answer a social person from the inbox', async () => {
    zernio.sent.length = 0;
    const lead = await leadBy(A, 'instagram:ig_late');
    const r = await api('POST', `/threads/${lead.id}/messages`, A, A.users.member, { text: 'Sorry for the wait, yes we are.' });
    expect(r.status, r.raw).toBe(200);
    expect(r.body).toMatchObject({ channel: 'instagram', recorded: false });
    expect(zernio.sent).toHaveLength(1);
    expect(zernio.sent[0]).toMatchObject({ kind: 'dm', path: '/inbox/conversations/conv_late/messages', body: { message: 'Sorry for the wait, yes we are.' } });
    expect(r.body.thread.channel).toBe('instagram');
  });
  it('turning on social replies without a connected account says nothing will arrive yet', async () => {
    await api('DELETE', '/channels/instagram', B, B.users.admin);
    const chunks = await say(B, 'answer instagram', [step([call('sr1', 'set_replies', { enabled: true, channels: ['instagram'] })], 'tool-calls'), step(text('Waiting.'))]);
    expect(JSON.stringify(chunks)).toMatch(/Instagram is not connected/);
    expect(JSON.stringify(chunks)).not.toMatch(/zernio/i);
  });
});

describe('reply buttons (pills) under a direct message', () => {
  const OFFERED = ['See prices', 'Book a visit', '  see prices ', 'This one is far too long for a button', 'Only ₹99 today', 'Talk to a person', 'Fourth'];
  const SHOWN = ['See prices', 'Book a visit', 'Talk to a person'];
  const from = (id: string) => ({ profile: profile(A), accountId: accountA, from: { id: `ig_${id}`, username: `${id}.p`, name: id }, conversationId: `conv_${id}` });
  beforeAll(async () => { await respond(A, ['email', 'instagram']); decided = { ...PLAIN, pills: OFFERED }; });
  afterAll(async () => { decided = PLAIN; await respond(A, ['email', 'instagram']); });

  it('sends up to three short ones the agent wrote, drops any stating something unknown, and shows them in the Inbox', async () => {
    zernio.sent.length = 0;
    await deliver(A, dm({ ...from('pia'), text: 'hi there' }));
    await replies();
    expect(asked).toContain('pills');
    expect(zernio.sent).toHaveLength(1);
    expect(zernio.sent[0]!.body.quickReplies).toEqual(SHOWN.map((title, i) => ({ title, payload: `nimbus:${i + 1}` })));
    const lead = await leadBy(A, 'instagram:ig_pia');
    expect((await events(A, lead.id, 'message_sent'))[0].payload.pills).toEqual(SHOWN);
    const thread = await api('GET', `/threads/${lead.id}`, A, A.users.viewer);
    expect(thread.status, thread.raw).toBe(200);
    expect(thread.raw).toContain(JSON.stringify(SHOWN));
  });
  it('a public comment gets none, and the writer is not asked for any', async () => {
    zernio.sent.length = 0;
    await deliver(A, comment({ profile: profile(A), accountId: accountA, text: 'nice!', commentId: 'c_nice', author: { id: 'ig_com', username: 'com.c', name: 'Com', isOwnAccount: false } }));
    await replies();
    expect(zernio.sent).toHaveLength(1);
    expect(zernio.sent[0]!.body.quickReplies).toBeUndefined();
    expect(asked).not.toMatch(/buttons the person can tap/);
  });
  it('when the platform refuses the buttons, the words still go out', async () => {
    zernio.sent.length = 0;
    zernio.sendError = { status: 400, body: { error: 'quickReplies not allowed here', code: 'invalid_request' } };
    await deliver(A, dm({ ...from('rex'), text: 'hello' }));
    await replies();
    expect(zernio.sent).toHaveLength(1);
    expect(zernio.sent[0]!.body).toEqual({ accountId: accountA, message: PLAIN.body });
    const lead = await leadBy(A, 'instagram:ig_rex');
    expect(await handoffs(A, lead.id)).toHaveLength(0);
    expect((await events(A, lead.id, 'message_sent'))[0].payload.pills).toBeUndefined();
  });
  it('a draft waiting for approval names its buttons, and they go with it', async () => {
    zernio.sent.length = 0;
    await saveSetting(db(A), { agentId: null, enabled: true, audience: 'everyone', newPeoplePerDay: 200, autonomy: 'asks_first', instructions: '', channels: ['instagram'], bookingLink: null }, new Date(w.nowMs()));
    await deliver(A, dm({ ...from('sam'), text: 'price?' }));
    await replies();
    const lead = await leadBy(A, 'instagram:ig_sam');
    const [row] = await db(A).query<any>(`SELECT id FROM approvals WHERE workspace_id=$WS AND lead_id=$1 AND status='pending'`, [lead.id]);
    expect((await api('GET', '/assistant/approvals', A, A.users.owner)).raw).toContain(`Buttons under it: ${SHOWN.join(' · ')}`);
    await approve(A, String(row.id));
    expect(zernio.sent[0]!.body.quickReplies.map((q: any) => q.title)).toEqual(SHOWN);
  });
});

describe('disconnecting', () => {
  it('keeps the business connected when its account cannot be removed, so it is not left being billed', async () => {
    zernio.removeError = { status: 500, body: { error: 'boom' } };
    const r = await api('DELETE', '/channels/instagram', A, A.users.admin);
    expect(r.status, r.raw).toBe(502);
    expect(r.raw).not.toMatch(/zernio/i);
    expect((await api('GET', '/channels/instagram')).body.connected).toBe(true);
  });
  it('removes the accounts, stops the automations, and nothing more comes in for this business only', async () => {
    await db(A).query(`UPDATE social_automations SET active=true WHERE workspace_id=$WS`);
    const mine = profile(A);
    const r = await api('DELETE', '/channels/instagram', A, A.users.admin);
    expect(r.status, r.raw).toBe(200);
    expect(r.body).toMatchObject({ connected: false });
    expect(zernio.accounts.filter((a) => a.profileId === mine.id)).toEqual([]);
    expect(zernio.automations[0].isActive).toBe(false);
    expect(zernio.hooks).toHaveLength(1);
    const before = (await db(A).query(`SELECT 1 FROM inbound_messages WHERE workspace_id=$WS`)).length;
    expect(await deliver(A, dm({ profile: mine, accountId: accountA, text: 'still there?' }))).toBe(200);
    expect((await db(A).query(`SELECT 1 FROM inbound_messages WHERE workspace_id=$WS`)).length).toBe(before);
  });
});

describe('without a platform key', () => {
  it('Instagram is simply not available', async () => {
    const s = createSocialService({ db: w.app.db, env: () => ({}) });
    expect(s.available()).toBe(false);
    expect(await s.saved(A.wsId)).toBeNull();
  });
});
