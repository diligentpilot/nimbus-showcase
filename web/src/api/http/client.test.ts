import { beforeEach, describe, expect, it } from 'vitest';
import { createHttpClient } from './client';
import { ApiError, NotAvailableError } from './errors';

type Call = { method: string; url: string; headers: Record<string, string>; body: any; credentials?: string };
type Handler = (c: Call) => { status?: number; body?: unknown } | undefined;

const ME = { user: { id: 'u1', name: 'Priya', email: 'priya@x.test' }, workspaces: [{ id: 'ws_1', name: 'Sharma', slug: 's', status: 'active', createdAt: 'x', role: 'owner' }], activeWorkspaceId: 'ws_1', csrfToken: 'tok1' };
const BASE = '/api/v1';
const W = `${BASE}/workspaces/ws_1`;

let calls: Call[];
let routes: Record<string, Handler | { status?: number; body?: unknown }>;

const fake: typeof fetch = async (input, init) => {
  const url = String(input);
  const call: Call = { method: init?.method ?? 'GET', url, headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined, credentials: init?.credentials };
  calls.push(call);
  const key = `${call.method} ${url.replace(BASE, '')}`;
  const r = routes[key];
  const out = typeof r === 'function' ? r(call) : r;
  if (!out) return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
  return new Response(JSON.stringify(out.body ?? {}), { status: out.status ?? 200 });
};
const mk = () => createHttpClient({ fetch: fake, pollIntervalMs: 0, pollAttempts: 3, pendingStore: (() => { let v: string | null = null; return { get: () => v, set: (x: string | null) => { v = x; } }; })() });
const last = () => calls[calls.length - 1]!;
const signedIn = async () => { const c = mk(); await c.session.current(); calls.length = 0; return c; };

beforeEach(() => { calls = []; routes = { 'GET /auth/me': { body: ME } }; });

describe('session and auth', () => {
  it('reads /auth/me, adapts the session, keeps the workspace id and sends credentials', async () => {
    const c = mk();
    const s = await c.session.current();
    expect(s).toEqual({ user: { id: 'u1', name: 'Priya', email: 'priya@x.test' }, workspaceId: 'ws_1', role: 'owner' }); // the role is carried so a viewer does not see change toggles
    expect(c.session.getWorkspaceId()).toBe('ws_1');
    expect(last().credentials).toBe('include');
    expect(last().headers.Accept).toBe('application/json');
  });
  it('returns null on 401 and clears the workspace id', async () => {
    const c = await signedIn();
    routes['GET /auth/me'] = { status: 401, body: { error: 'unauthenticated' } };
    expect(await c.session.current()).toBeNull();
    expect(c.session.getWorkspaceId()).toBe('');
  });
  it('signs in with /auth/signin and uses the returned csrf token', async () => {
    routes['POST /auth/signin'] = { body: ME };
    routes['POST /auth/signout'] = { body: { ok: true } };
    const c = mk();
    const s = await c.session.login('a@b.test', 'pw');
    expect(last()).toMatchObject({ method: 'POST', url: `${BASE}/auth/signin`, body: { email: 'a@b.test', password: 'pw' } });
    expect(last().headers['Content-Type']).toBe('application/json');
    expect(s.workspaceId).toBe('ws_1');
    await c.session.logout();
    expect(last()).toMatchObject({ method: 'POST', url: `${BASE}/auth/signout` });
    expect(last().headers['X-CSRF-Token']).toBe('tok1');
    expect(c.session.getWorkspaceId()).toBe('');
  });
  it('maps sign-in errors to plain messages', async () => {
    routes['POST /auth/signin'] = { status: 401, body: { error: 'invalid_credentials' } };
    await expect(mk().session.login('a@b.test', 'bad')).rejects.toMatchObject({ code: 'invalid_credentials', status: 401, message: expect.stringContaining('not right') });
    routes['POST /auth/signin'] = { status: 403, body: { error: 'email_not_verified' } };
    await expect(mk().session.login('a@b.test', 'pw')).rejects.toMatchObject({ code: 'email_not_verified', message: expect.stringContaining('Verify your email') });
    routes['POST /auth/signin'] = { status: 429, body: { error: 'rate_limited' } };
    await expect(mk().session.login('a@b.test', 'pw')).rejects.toMatchObject({ status: 429, message: expect.stringContaining('Too many') });
  });
  it('sign-in without a workspace does not create one; the first-run screen does, prefilled from the sign-up business name', async () => {
    routes['POST /auth/signup'] = { status: 202, body: { ok: true } };
    routes['POST /auth/signin'] = { body: { ...ME, workspaces: [], activeWorkspaceId: null } };
    routes['POST /workspaces'] = { status: 201, body: { workspace: { id: 'ws_new', name: 'Sharma Cooling', slug: 'sc', status: 'active', role: 'owner' } } };
    const c = mk();
    expect(c.session.suggestedBusinessName()).toBe('');
    expect(await c.session.signup({ name: 'Priya', email: 'p@x.test', password: 'longenoughpw', business: 'Sharma Cooling' })).toBeNull();
    expect(calls[0]).toMatchObject({ url: `${BASE}/auth/signup`, body: { name: 'Priya', email: 'p@x.test', password: 'longenoughpw' } });
    expect(calls[0]!.body.business).toBeUndefined();
    expect(c.session.suggestedBusinessName()).toBe('Sharma Cooling');
    const s = await c.session.login('p@x.test', 'longenoughpw');
    expect(calls.some((x) => x.url === `${BASE}/workspaces`)).toBe(false);
    expect(s.workspaceId).toBe('');
    const w = await c.workspaces.create('Sharma Cooling');
    expect(last()).toMatchObject({ url: `${BASE}/workspaces`, body: { name: 'Sharma Cooling' } });
    expect(w.name).toBe('Sharma Cooling');
    expect(c.session.suggestedBusinessName()).toBe(''); // consumed
  });
  it('accepts an invite for the signed-in person, switches to the invited workspace and reloads the session', async () => {
    const c = await signedIn();
    routes['POST /auth/accept-invite'] = { body: { ok: true, workspaceId: 'ws_2' } };
    routes['POST /workspaces/ws_2/switch'] = { body: { ok: true, activeWorkspaceId: 'ws_2', role: 'member' } };
    routes['GET /auth/me'] = { body: { ...ME, workspaces: [...ME.workspaces, { id: 'ws_2', name: 'Invited Co', status: 'active', role: 'member' }], activeWorkspaceId: 'ws_2' } };
    const s = await c.session.joinWithInvite('tok-123');
    expect(calls.map((x) => `${x.method} ${x.url.replace(BASE, '')}`)).toEqual(['POST /auth/accept-invite', 'POST /workspaces/ws_2/switch', 'GET /auth/me']);
    expect(calls[0]!.body).toEqual({ token: 'tok-123' });
    expect(calls[0]!.headers['X-CSRF-Token']).toBe('tok1');
    expect(s.workspaceId).toBe('ws_2');
    expect(c.session.getWorkspaceId()).toBe('ws_2');
  });
  it('explains an invite for a different email and an expired invite in plain words', async () => {
    const c = await signedIn();
    routes['POST /auth/accept-invite'] = { status: 400, body: { error: 'email_mismatch' } };
    await expect(c.session.joinWithInvite('t')).rejects.toMatchObject({ code: 'email_mismatch', message: expect.stringContaining('different email address') });
    routes['POST /auth/accept-invite'] = { status: 400, body: { error: 'invalid_token' } };
    await expect(c.session.joinWithInvite('t')).rejects.toMatchObject({ code: 'invalid_token', status: 400 });
    routes['POST /auth/accept-invite'] = { status: 401, body: { error: 'unauthenticated' } };
    await expect(c.session.joinWithInvite('t')).rejects.toMatchObject({ status: 401 });
  });
  it('signing out costs one /auth/me, however many queries were waiting on the workspace id', async () => {
    routes['POST /auth/signout'] = { body: { ok: true } };
    const c = mk(); // nothing loaded yet: eight screens ask for their data at once
    routes['GET /auth/me'] = { status: 401, body: { error: 'unauthenticated' } };
    const reads = await Promise.allSettled(Array.from({ length: 8 }, () => c.agents.list()));
    expect(reads.every((r) => r.status === 'rejected')).toBe(true);
    expect(calls.filter((x) => x.url.endsWith('/auth/me'))).toHaveLength(1);
    // later queries fail fast without asking again, but session.current() always asks (session refresh keeps working)
    calls.length = 0;
    await expect(c.agents.list()).rejects.toMatchObject({ status: 401 });
    expect(calls).toHaveLength(0);
    routes['GET /auth/me'] = { body: ME };
    expect(await c.session.current()).toMatchObject({ workspaceId: 'ws_1' });
    expect(calls.filter((x) => x.url.endsWith('/auth/me'))).toHaveLength(1);
    routes['GET /workspaces/ws_1/agents'] = { body: { agents: [] } };
    expect(await c.agents.list()).toEqual([]);
  });
  it('forgot, reset and verify-email post to /auth/*', async () => {
    routes['POST /auth/forgot'] = { status: 202, body: { ok: true } };
    routes['POST /auth/reset'] = { body: { ok: true } };
    routes['POST /auth/verify-email'] = { body: { ok: true } };
    const c = mk();
    await c.session.forgot('a@b.test');
    expect(last()).toMatchObject({ url: `${BASE}/auth/forgot`, body: { email: 'a@b.test' } });
    await c.session.reset('tkn', 'newpassword1');
    expect(last()).toMatchObject({ url: `${BASE}/auth/reset`, body: { token: 'tkn', password: 'newpassword1' } });
    await c.session.verifyEmail('v1');
    expect(last()).toMatchObject({ url: `${BASE}/auth/verify-email`, body: { token: 'v1' } });
    routes['POST /auth/reset'] = { status: 400, body: { error: 'invalid_token' } };
    await expect(c.session.reset('old', 'newpassword1')).rejects.toMatchObject({ message: expect.stringContaining('no longer valid') });
  });
  it('the preview and sign-up-by-invite calls do not exist on the real backend', async () => {
    const c = mk();
    await expect(c.session.invite('t')).rejects.toBeInstanceOf(NotAvailableError);
    await expect(c.session.acceptInvite('t', { name: 'a', password: 'b' })).rejects.toBeInstanceOf(NotAvailableError);
    expect(calls).toHaveLength(0);
  });
});

describe('transport', () => {
  it('retries a mutation once after a csrf failure with a fresh token', async () => {
    const c = await signedIn();
    let n = 0;
    routes['GET /auth/me'] = { body: { ...ME, csrfToken: 'tok2' } };
    routes[`POST /workspaces/ws_1/pause`] = (call) => (call.headers['X-CSRF-Token'] === 'tok2' ? { body: { paused: true } } : (n++, { status: 403, body: { error: 'csrf' } }));
    await c.settings.setPaused(true);
    expect(n).toBe(1);
    expect(calls.filter((x) => x.url.endsWith('/pause')).map((x) => x.headers['X-CSRF-Token'])).toEqual(['tok1', 'tok2']);
  });
  it('maps network failures, server errors and field errors', async () => {
    const down = createHttpClient({ fetch: (async () => { throw new TypeError('x'); }) as typeof fetch });
    await expect(down.session.forgot('a@b.test')).rejects.toMatchObject({ code: 'network' });
    routes['GET /workspaces'] = { status: 500, body: {} };
    await expect(mk().workspaces.list()).rejects.toMatchObject({ status: 500, message: expect.stringContaining('our side') });
    const c = await signedIn();
    routes['PUT /workspaces/ws_1/channels/whatsapp/api'] = { status: 400, body: { error: 'invalid', errors: ['Phone number ID is required'] } };
    const e = await c.channels.connectWhatsappApi({ phoneNumberId: '', token: '' }).catch((x) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e.details).toEqual(['Phone number ID is required']);
    expect(e.message).toBe('Phone number ID is required');
  });
});

describe('workspaces', () => {
  it('lists, adapts, switches, creates and lists members', async () => {
    const c = await signedIn();
    routes['GET /workspaces'] = { body: { workspaces: [{ ...ME.workspaces[0]! }, { id: 'ws_2', name: 'Two', slug: 't', status: 'active', role: 'viewer' }], activeWorkspaceId: 'ws_1' } };
    const list = await c.workspaces.list();
    expect(list).toEqual([
      { id: 'ws_1', name: 'Sharma', city: 'Owner', plan: 'Active', business: 'Sharma' },
      { id: 'ws_2', name: 'Two', city: 'Viewer', plan: 'Active', business: 'Two' },
    ]);
    let ticks = 0; c.session.subscribe(() => ticks++);
    routes['POST /workspaces/ws_2/switch'] = { body: { ok: true, activeWorkspaceId: 'ws_2', role: 'viewer' } };
    await c.workspaces.switchTo('ws_2');
    expect(last()).toMatchObject({ method: 'POST', url: `${W.replace('ws_1', 'ws_2')}/switch`, body: {} });
    expect(c.session.getWorkspaceId()).toBe('ws_2'); expect(ticks).toBe(1);
    routes['POST /workspaces'] = { status: 201, body: { workspace: { id: 'ws_3', name: 'Three', slug: 't3', status: 'active', role: 'owner' } } };
    expect((await c.workspaces.create('Three')).id).toBe('ws_3');
    expect(last().body).toEqual({ name: 'Three' });
    routes['GET /workspaces/ws_2/members'] = { body: { members: [{ userId: 'u1', email: 'a@b.test', name: null, role: 'owner', joinedAt: '2026-01-01T00:00:00Z' }] } };
    expect(await c.workspaces.members()).toEqual([{ id: 'u1', name: 'a', email: 'a@b.test', role: 'owner', lastActive: '2026-01-01T00:00:00Z' }]);
  });
});

describe('channels', () => {
  const state = (wa: object = {}) => ({ whatsapp: { status: 'not_connected', mode: null, webhookUrl: '', ...wa }, email: { connected: false, provider: 'resend' }, voice: { managed: true, status: 'Test mode', number: null, callsToday: 0 }, testMode: true, channels: {} });
  it('get, start pairing, confirm by polling, api connect, disconnect', async () => {
    const c = await signedIn();
    routes['GET /workspaces/ws_1/channels'] = { body: state() };
    const got = await c.channels.get();
    expect(Object.keys(got).sort()).toEqual(['email', 'voice', 'whatsapp']);
    routes['POST /workspaces/ws_1/channels/whatsapp/pair'] = { body: state({ status: 'waiting', mode: 'qr', qr: 'QR' }) };
    expect((await c.channels.startWhatsappPairing()).whatsapp.qr).toBe('QR');
    expect(last()).toMatchObject({ method: 'POST', body: {} });
    let polls = 0;
    routes['GET /workspaces/ws_1/channels/whatsapp/pair'] = () => ({ body: state(++polls < 3 ? { status: 'waiting' } : { status: 'connected', mode: 'qr', number: '+91 98xxx' }) });
    const done = await c.channels.confirmWhatsappPairing();
    expect(polls).toBe(3); expect(done.whatsapp.status).toBe('connected');
    routes['PUT /workspaces/ws_1/channels/whatsapp/api'] = { body: state({ status: 'connected', mode: 'api' }) };
    await c.channels.connectWhatsappApi({ phoneNumberId: '12345678', token: 'secret-token' });
    expect(last().body).toEqual({ phoneNumberId: '12345678', token: 'secret-token' });
    routes['DELETE /workspaces/ws_1/channels/whatsapp'] = { body: state() };
    await c.channels.disconnect('whatsapp');
    expect(last()).toMatchObject({ method: 'DELETE', body: undefined });
    expect(last().headers['X-CSRF-Token']).toBe('tok1');
    routes['DELETE /workspaces/ws_1/channels/email'] = { body: state() };
    await c.channels.disconnect('email');
    expect(last().url).toBe(`${W}/channels/email`);
  });
  it('stops polling after the attempt limit', async () => {
    const c = await signedIn();
    let polls = 0;
    routes['GET /workspaces/ws_1/channels/whatsapp/pair'] = () => { polls++; return { body: state({ status: 'waiting' }) }; };
    expect((await c.channels.confirmWhatsappPairing()).whatsapp.status).toBe('waiting');
    expect(polls).toBe(3);
  });
  it('saves email (drops blanks, rejects smtp), sends a test', async () => {
    const c = await signedIn();
    routes['PUT /workspaces/ws_1/channels/email'] = { body: state() };
    await c.channels.saveEmail({ provider: 'resend', host: 'ignored', secret: '', fromName: 'Sharma', fromEmail: 'hi@x.test', replyTo: '' });
    expect(last().body).toEqual({ provider: 'resend', fromName: 'Sharma', fromEmail: 'hi@x.test' });
    await expect(c.channels.saveEmail({ provider: 'smtp', fromName: 'a', fromEmail: 'b@c.test' })).rejects.toMatchObject({ code: 'smtp_not_supported' });
    // EmailingAgents: the organization key goes as `apiKey`, the sender fields are not sent
    await c.channels.saveEmail({ provider: 'emailingagents', secret: 'am_org_key_000000', inboxName: 'hello', fromName: '', fromEmail: '' });
    expect(last().body).toEqual({ provider: 'emailingagents', apiKey: 'am_org_key_000000', username: 'hello' });
    routes['PUT /workspaces/ws_1/channels/email'] = { status: 409, body: { error: 'username_taken', message: 'That inbox name is already taken. Choose another.', errors: [{ key: 'username', message: 'That inbox name is already taken. Choose another.' }] } };
    await expect(c.channels.saveEmail({ provider: 'emailingagents', secret: 'am_org_key_000000', fromName: '', fromEmail: '' })).rejects.toMatchObject({ code: 'username_taken', message: 'That inbox name is already taken. Choose another.' });
    routes['POST /workspaces/ws_1/channels/email/test'] = { body: { recorded: true } };
    expect(await c.channels.sendTestEmail('me@x.test')).toEqual({ recorded: true });
    expect(last().body).toEqual({ to: 'me@x.test' });
    routes['POST /workspaces/ws_1/channels/email/test'] = { status: 429, body: { error: 'rate_limited' } };
    await expect(c.channels.sendTestEmail('me@x.test')).rejects.toMatchObject({ status: 429 });
  });
});

describe('home, memory, settings', () => {
  it('unwraps the home feed, stats and yesterday', async () => {
    const c = await signedIn();
    routes['GET /workspaces/ws_1/home/feed'] = { body: { items: [{ id: 'f1' }] } };
    routes['GET /workspaces/ws_1/home/stats'] = { body: { contactedToday: 3 } };
    routes['GET /workspaces/ws_1/home/summary/yesterday'] = { body: { label: 'Yesterday' } };
    expect(await c.home.feed()).toEqual([{ id: 'f1' }]);
    expect(await c.home.stats()).toEqual({ contactedToday: 3 });
    expect(await c.home.yesterday()).toEqual({ label: 'Yesterday' });
  });
  it('lists and forgets memory', async () => {
    const c = await signedIn();
    routes['GET /workspaces/ws_1/memory'] = { body: { memory: [{ id: 'm1' }] } };
    routes['DELETE /workspaces/ws_1/memory/m1'] = { body: { ok: true } };
    expect(await c.memory.list()).toEqual([{ id: 'm1' }]);
    await c.memory.forget('m1');
    expect(last()).toMatchObject({ method: 'DELETE', url: `${W}/memory/m1` });
  });
  it('builds settings from channels and pause, and sets pause', async () => {
    const c = await signedIn();
    routes['GET /workspaces/ws_1/channels'] = { body: { whatsapp: { status: 'connected', number: '+91 1' }, email: { connected: false }, voice: { number: null } } };
    routes['GET /workspaces/ws_1/pause'] = { body: { paused: true } };
    const s = await c.settings.get();
    expect(s.paused).toBe(true); expect(s.channels.whatsapp).toMatchObject({ connected: true, detail: '+91 1' }); expect(s.channels.email.connected).toBe(false);
    routes['POST /workspaces/ws_1/pause'] = { body: { paused: false } };
    await c.settings.setPaused(false);
    expect(last().body).toEqual({ paused: false });
    await expect(c.settings.update({ playbook: 'x' })).rejects.toBeInstanceOf(NotAvailableError);
  });
});

describe('agents', () => {
  it('maps list, get (404 to null), templates, create, update, steps, activity, people', async () => {
    const c = await signedIn();
    routes['GET /workspaces/ws_1/agents'] = { body: { agents: [{ id: 'a1' }] } };
    expect(await c.agents.list()).toEqual([{ id: 'a1' }]);
    routes['GET /workspaces/ws_1/agents?limit=50&offset=50&q=quote&state=paused&archived=hide'] = { body: { agents: [{ id: 'a1' }], total: 1 } };
    expect(await c.agents.page({ limit: 50, offset: 50, q: ' quote ', state: 'paused' })).toEqual({ agents: [{ id: 'a1' }], total: 1 });
    expect(last().url).toBe(`${BASE}/workspaces/ws_1/agents?limit=50&offset=50&q=quote&state=paused&archived=hide`);
    routes['GET /workspaces/ws_1/agents?archived=hide'] = { body: { agents: [{ id: 'a1' }], total: 80 } };
    expect((await c.agents.page({})).total).toBe(80);
    routes['GET /workspaces/ws_1/agents/a1'] = { body: { agent: { id: 'a1' } } };
    expect(await c.agents.get('a1')).toEqual({ id: 'a1' });
    expect(await c.agents.get('nope')).toBeNull();
    routes['GET /workspaces/ws_1/agent-templates'] = { body: { templates: [{ id: 'follow_up' }] } };
    expect(await c.agents.templates()).toEqual([{ id: 'follow_up' }]);
    routes['POST /workspaces/ws_1/agents'] = { status: 201, body: { agent: { id: 'a2' } } };
    expect(await c.agents.create({ name: 'N', template: 'follow_up', goal: '' })).toEqual({ id: 'a2' });
    expect(last().body).toEqual({ name: 'N', template: 'follow_up' });
    routes['PATCH /workspaces/ws_1/agents/a1'] = { body: { agent: { id: 'a1', status: 'running' } } };
    await c.agents.update('a1', { status: 'running', schedule: 'Every day', goal: 'g', window: { days: 'weekdays', from: '10:00', to: '18:00' } });
    expect(last().body).toEqual({ goal: 'g', window: { days: 'weekdays', from: '10:00', to: '18:00' }, status: 'running' });
    await c.agents.update('a1', { status: 'draft' });
    expect(last().body).toEqual({});
    routes['PUT /workspaces/ws_1/agents/a1/steps'] = { body: { agent: { id: 'a1' } } };
    await c.agents.setSteps('a1', [{ id: 's1', text: 'Call' }]);
    expect(last()).toMatchObject({ method: 'PUT', body: { steps: [{ id: 's1', text: 'Call' }] } });
    routes['GET /workspaces/ws_1/agents/a1/activity'] = { body: { events: [{ id: 'e1' }] } };
    expect(await c.agents.activity('a1')).toEqual([{ id: 'e1' }]);
    routes['GET /workspaces/ws_1/agents/a1/flow/n2/people'] = { body: { contacts: [{ id: 'c1' }] } };
    expect(await c.agents.peopleAtNode('a1', 'n2')).toEqual([{ id: 'c1' }]);
    routes['POST /workspaces/ws_1/agents/a1/start'] = { body: { agent: {} } };
  });
  it('surfaces no_steps on start', async () => {
    const c = await signedIn();
    routes['PATCH /workspaces/ws_1/agents/a1'] = { status: 409, body: { error: 'no_steps' } };
    await expect(c.agents.update('a1', { status: 'running' })).rejects.toMatchObject({ code: 'no_steps', message: expect.stringContaining('Add at least one step') });
  });
});

describe('contacts and inbox', () => {
  it('lists contacts with filters and pages until the total', async () => {
    const c = await signedIn();
    const rows = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ id: `c${from + i}` }));
    routes['GET /workspaces/ws_1/people?search=ra&status=replied&agentId=a1&limit=200&offset=0'] = { body: { total: 250, limit: 200, offset: 0, contacts: rows(200) } };
    routes['GET /workspaces/ws_1/people?search=ra&status=replied&agentId=a1&limit=200&offset=200'] = { body: { total: 250, limit: 200, offset: 200, contacts: rows(50, 200) } };
    expect(await c.contacts.list({ search: ' ra ', status: 'replied', agentId: 'a1' })).toHaveLength(250);
    routes['GET /workspaces/ws_1/people?limit=200&offset=0'] = { body: { total: 1, contacts: [{ id: 'x' }] } };
    expect(await c.contacts.list({ status: 'all' })).toEqual([{ id: 'x' }]);
  });
  it('gets, timeline, transcript', async () => {
    const c = await signedIn();
    routes['GET /workspaces/ws_1/people/c1'] = { body: { contact: { id: 'c1' } } };
    expect(await c.contacts.get('c1')).toEqual({ id: 'c1' });
    expect(await c.contacts.get('zz')).toBeNull();
    routes['GET /workspaces/ws_1/people/c1/timeline'] = { body: { events: [{ id: 'e' }] } };
    routes['GET /workspaces/ws_1/people/c1/transcript'] = { body: { messages: [{ id: 'm' }] } };
    expect(await c.contacts.timeline('c1')).toEqual([{ id: 'e' }]);
    expect(await c.contacts.transcript('c1')).toEqual([{ id: 'm' }]);
  });
  it('threads: list by channel, get, handler, reply', async () => {
    const c = await signedIn();
    routes['GET /workspaces/ws_1/threads?channel=call&limit=100&offset=0'] = { body: { total: 1, threads: [{ id: 't1' }] } };
    expect(await c.inbox.list('call')).toEqual([{ id: 't1' }]);
    routes['GET /workspaces/ws_1/threads/t1'] = { body: { thread: { id: 't1' } } };
    expect(await c.inbox.get('t1')).toEqual({ id: 't1' });
    expect(await c.inbox.get('zz')).toBeNull();
    routes['POST /workspaces/ws_1/threads/t1/handler'] = { body: { thread: { id: 't1', handler: 'owner' } } };
    expect((await c.inbox.setHandler('t1', 'owner')).handler).toBe('owner');
    expect(last().body).toEqual({ handler: 'owner' });
    routes['POST /workspaces/ws_1/threads/t1/messages'] = { body: { thread: { id: 't1' }, recorded: true } };
    expect(await c.inbox.reply('t1', 'Hello')).toMatchObject({ id: 't1', notSent: true }); // the server only recorded it: the channel is not connected
    expect(last().body).toEqual({ text: 'Hello' });
    routes['POST /workspaces/ws_1/threads/t1/messages'] = { status: 409, body: { error: 'paused' } };
    await expect(c.inbox.reply('t1', 'Hi')).rejects.toMatchObject({ code: 'paused', message: expect.stringContaining('paused') });
  });
});

describe('assistant', () => {
  it('lists pending approvals from the real route; other statuses are empty', async () => {
    routes['GET /workspaces/ws_1/assistant/approvals'] = { body: { approvals: [{ id: 'tc1', kind: 'tool', tool: 'start_outreach', risk: 'outbound', summary: 'Start outreach', createdAt: 'x' }, { id: '7', kind: 'message', channel: 'whatsapp', leadName: 'Rajesh', body: 'Hi', summary: 'Reply' }] } };
    const c = await signedIn();
    const list = await c.approvals.list();
    expect(list.map((a) => [a.id, a.kind, a.risk])).toEqual([['tc1', 'tool', 'outbound'], ['7', 'message', undefined]]);
    expect(await c.approvals.list('approved')).toEqual([]);
    expect(calls).toHaveLength(1);
  });
  it('decides through the decision route and sends edits only for drafted messages', async () => {
    routes['POST /workspaces/ws_1/assistant/approvals/7/decision'] = { body: { ok: true, kind: 'message', status: 'executed', summary: 'Sent', outcome: 'sent', blocks: [] } };
    routes['POST /workspaces/ws_1/assistant/approvals/tc1/decision'] = { body: { ok: true, kind: 'tool', status: 'executed', summary: 'Saved', blocks: [{ type: 'notice', data: { level: 'success', text: 'ok' } }] } };
    const c = await signedIn();
    const a = await c.approvals.decide('7', 'approve', ' Better text ');
    expect(last().body).toEqual({ decision: 'approve', editedArgs: { body: 'Better text' } });
    expect(a).toMatchObject({ status: 'approved', result: { outcome: 'sent', summary: 'Sent' } });
    const t = await c.approvals.decide('tc1', 'approve', 'ignored');
    expect(last().body).toEqual({ decision: 'approve' });
    expect(t.result?.blocks[0]).toMatchObject({ type: 'notice' });
    expect((await c.approvals.decide('tc1', 'deny')).status).toBe('denied');
  });
  it('turns decision failures into plain messages', async () => {
    const c = await signedIn();
    const fail = async (status: number, body: unknown) => { routes['POST /workspaces/ws_1/assistant/approvals/x/decision'] = { status, body }; return c.approvals.decide('x', 'approve').catch((e) => e as ApiError); };
    expect(await fail(410, { error: { code: 'expired', message: 'old' } })).toMatchObject({ status: 410, message: expect.stringContaining('expired') });
    expect(await fail(409, { error: 'already_decided' })).toMatchObject({ status: 409, message: 'This was already decided.' });
    expect(await fail(403, { error: 'forbidden' })).toMatchObject({ status: 403, message: expect.stringContaining('role') });
    expect(await fail(422, { error: { code: 'refused', message: 'Outside sending hours.' } })).toMatchObject({ status: 422, message: expect.stringContaining('Outside sending hours.') });
  });
  it('loads the stored thread once and hands it to the store', async () => {
    routes['GET /workspaces/ws_1/assistant/thread?limit=40'] = { body: { conversationId: 'conv1', messages: [{ id: 'm1', role: 'user', content: 'hi', createdAt: '2026-11-25T10:00:00Z' }] } };
    const c = await signedIn();
    const list = await c.chat.threads.list();
    expect(list).toEqual([{ id: 'conv1', title: 'Nimbus', updatedAt: '2026-11-25T10:00:00Z' }]);
    expect((await c.chat.threads.get('conv1'))?.messages).toHaveLength(1);
    expect(calls).toHaveLength(1);
    await c.chat.threads.upsert({} as never);
  });
  it('an empty or unreadable thread opens empty', async () => {
    const c = await signedIn();
    expect(await c.chat.threads.list()).toEqual([]); // 404 from the fake
    routes['GET /workspaces/ws_1/assistant/thread?limit=40'] = { body: { conversationId: null, messages: [] } };
    expect(await (await signedIn()).chat.threads.list()).toEqual([]);
  });
  it('posts the stream request with the csrf token and reads the answer', async () => {
    const frames = ['data: {"type":"start","messageId":"a1"}\n\n', 'data: {"type":"finish"}\n\n', 'data: [DONE]\n\n'].join('');
    const f: typeof fetch = async (input, init) => { calls.push({ method: init?.method ?? 'GET', url: String(input), headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined }); return String(input).endsWith('/auth/me') ? new Response(JSON.stringify(ME)) : new Response(frames, { headers: { 'Content-Type': 'text/event-stream' } }); };
    const c = createHttpClient({ fetch: f, pollIntervalMs: 0, pollAttempts: 1 });
    await c.session.current();
    calls.length = 0;
    const out: string[] = [];
    for await (const ch of c.chat.stream({ threadId: 't', trigger: 'submit', messages: [{ id: 'u', role: 'user', createdAt: '', parts: [{ type: 'text', text: 'hello' }] }] }, new AbortController().signal)) out.push(ch.type);
    expect(out).toEqual(['start', 'finish']);
    expect(last()).toMatchObject({ method: 'POST', url: `${W}/assistant/stream`, body: { message: 'hello' } });
    expect(last().headers['X-CSRF-Token']).toBe('tok1');
    expect(last().headers.Accept).toBe('text/event-stream');
  });
});

describe('people import', () => {
  it('posts the CSV, the chosen consent and the optional DND list to people/import and returns the summary', async () => {
    const c = await signedIn();
    const summary = { created: 2, duplicates: 1, skipped: 0, invalid: [{ row: 4, reason: 'No valid email or phone number' }], invalidCount: 1, consent: 'cold' };
    routes['POST /workspaces/ws_1/people/import'] = { body: summary };
    const r = await c.contacts.import({ csv: 'name,phone\nA,9876543210', consent: 'cold', dnd: '9876543210' });
    expect(last()).toMatchObject({ method: 'POST', url: `${W}/people/import`, body: { csv: 'name,phone\nA,9876543210', consent: 'cold', dnd: '9876543210' } });
    expect(last().headers['X-CSRF-Token']).toBe('tok1');
    expect(r).toEqual(summary);
    await c.contacts.import({ csv: 'name,phone\nA,9876543210', consent: 'inbound', dnd: '  ' });
    expect(last().body.dnd).toBeUndefined();
  });
  it('maps the import errors to plain English', async () => {
    const c = await signedIn();
    routes['POST /workspaces/ws_1/people/import'] = { status: 403, body: { error: 'forbidden' } };
    await expect(c.contacts.import({ csv: 'x', consent: 'cold' })).rejects.toMatchObject({ message: expect.stringContaining('permission') });
    routes['POST /workspaces/ws_1/people/import'] = { status: 413, body: { error: 'too_many_rows', maxRows: 5000 } };
    await expect(c.contacts.import({ csv: 'x', consent: 'cold' })).rejects.toMatchObject({ message: expect.stringContaining('5000') });
    routes['POST /workspaces/ws_1/people/import'] = { status: 429, body: { error: 'rate_limited', retryAfterSec: 30 } };
    await expect(c.contacts.import({ csv: 'x', consent: 'cold' })).rejects.toMatchObject({ status: 429 });
  });
});

describe('whatsapp QR image', () => {
  it('passes the server-drawn qrSvg through to the channel state', async () => {
    const c = await signedIn();
    routes['POST /workspaces/ws_1/channels/whatsapp/pair'] = { body: { status: 'waiting', qr: 'p', qrSvg: '<svg viewBox="0 0 1 1"></svg>', whatsapp: { status: 'waiting', mode: 'qr', qr: 'p', qrSvg: '<svg viewBox="0 0 1 1"></svg>', webhookUrl: '' }, email: {}, voice: {} } };
    const s = await c.channels.startWhatsappPairing();
    expect(s.whatsapp.qrSvg).toContain('<svg');
  });
});

describe('gaps', () => {
  it('workspace routes need a session', async () => {
    routes['GET /auth/me'] = { status: 401, body: { error: 'unauthenticated' } };
    await expect(mk().memory.list()).rejects.toMatchObject({ status: 401 });
  });
});
