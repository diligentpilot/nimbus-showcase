import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { buildApp, type App } from '../src/server.js';
import { handleUiApi } from '../src/ops/ui-api.js';
import { parseTranscript, plainReason, normaliseTimeline } from '../src/ops/conversations.js';

const ENV = { DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm-token', APPROVAL_MODE: 'all', TZ: 'Asia/Kolkata', CONTACT_WINDOW_START: '0', CONTACT_WINDOW_END: '24', EA_API_KEY: 'sekret-ea-key', COMPANY_NAME: 'Acme' };
const ROOT = join(import.meta.dirname, '..');
const lib: any = await import(pathToFileURL(join(ROOT, 'ui/lib.js')).href);
const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>';

let app: App;
let base: string;
beforeEach(async () => { app = await buildApp(ENV); base = `http://127.0.0.1:${await app.listen(0)}`; });
afterEach(async () => { await app.close(); });
const admin = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { authorization: 'Bearer adm-token', ...(init.headers as any) } });
const post = (path: string, body?: unknown) => admin(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const get = async (path: string) => (await (await admin(path)).json()) as any;

async function richLead() {
  const e = app.engine;
  const lead = await e.createLead({ name: 'Riya Sen', company: 'Zerodha', email: 'riya@z.in', phone: '+919876543210', consent: 'inbound', attrs: { source: 'webhook' }, wakeAt: null });
  await e.log(lead.id, 'message_sent', 'whatsapp', 'out', { body: 'Hi Riya', dryRun: true });
  await e.log(lead.id, 'message_received', 'whatsapp', 'in', { text: evil });
  await e.log(lead.id, 'message_sent', 'email', 'out', { subject: 'Intro', body: 'Email body', by: 'human', dryRun: true });
  await e.log(lead.id, 'call_placed', 'voice', 'out', { objective: 'Book a demo', dryRun: true });
  await e.log(lead.id, 'call_ended', 'voice', 'in', { answered: true, durationSec: 95, transcript: 'agent: Hello Riya\nuser: Hi, send pricing\nplease\nagent: Sure', qualification: { summary: 'Wants pricing', interestLevel: 'high' } });
  await e.log(lead.id, 'policy_block', 'email', 'system', { reason: 'too soon after last touch on this channel' });
  await app.db.query(`INSERT INTO approvals (lead_id, action, draft) VALUES ($1,$2::jsonb,$3::jsonb)`, [lead.id, JSON.stringify({ type: 'send_message', channel: 'email', intent: 'x' }), JSON.stringify({ subject: 'Follow up', body: 'Draft text' })]);
  await e.openHandoff(lead.id, 'needs pricing', 'Riya wants pricing.\nSecond line');
  return lead;
}

describe('new routes need the admin token', () => {
  it('401 without or with a wrong token', async () => {
    const routes: [string, string][] = [['GET', '/admin/conversations'], ['GET', '/admin/conversations/x'], ['GET', '/admin/setup'], ['GET', '/admin/today'], ['POST', '/admin/leads/x/handoff'], ['POST', '/admin/setup/test-email']];
    for (const [m, p] of routes) {
      expect((await fetch(base + p, { method: m })).status, p).toBe(401);
      expect((await fetch(base + p, { method: m, headers: { authorization: 'Bearer nope' } })).status, p).toBe(401);
    }
  });
});

describe('GET /admin/conversations', () => {
  it('lists people with status chips, preview, counts; filters and searches', async () => {
    const riya = await richLead();
    await app.engine.createLead({ name: 'Asha', company: 'Verma', email: 'asha@v.in', consent: 'inbound', wakeAt: null });
    const d = await get('/admin/conversations');
    expect(d.total).toBe(2);
    expect(d.conversations[0]).toMatchObject({ leadId: riya.id, status: 'needs_you', statusLabel: 'Needs you', drafts: 1, lastChannel: 'voice' });
    expect(d.counts).toMatchObject({ all: 2, needs_you: 1, new: 1 });
    expect((await get('/admin/conversations?status=needs_you')).total).toBe(1);
    expect((await get('/admin/conversations?q=verma')).conversations[0].name).toBe('Asha');
    expect((await get('/admin/conversations?q=98765')).conversations[0].name).toBe('Riya Sen');
    expect((await get('/admin/conversations?q=%25')).total).toBe(0);
    expect((await get('/admin/conversations?channel=whatsapp')).total).toBe(1);
    expect((await get('/admin/conversations?limit=1&offset=1')).conversations.length).toBe(1);
    expect((await get('/admin/conversations?limit=100000')).limit).toBe(100);
    expect((await admin('/admin/conversations?status=bogus')).status).toBe(400);
    expect((await admin('/admin/conversations?channel=bogus')).status).toBe(400);
  });
  it('status words: waiting for OK, you are replying, booked, stopped', async () => {
    const a = await app.engine.createLead({ name: 'A', email: 'a@x.in', consent: 'inbound', wakeAt: null });
    await app.db.query(`INSERT INTO approvals (lead_id, action, draft) VALUES ($1,$2::jsonb,$3::jsonb)`, [a.id, JSON.stringify({ type: 'send_message', channel: 'email', intent: 'x' }), JSON.stringify({ body: 'b' })]);
    const b = await app.engine.createLead({ name: 'B', email: 'b@x.in', consent: 'inbound', wakeAt: null });
    await post(`/admin/leads/${b.id}/handoff`, {});
    const c = await app.engine.createLead({ name: 'C', email: 'c@x.in', consent: 'inbound', wakeAt: null });
    await app.engine.markBooked(c.id, null, 'cal');
    const dn = await app.engine.createLead({ name: 'D', email: 'd@x.in', consent: 'inbound', wakeAt: null });
    await app.engine.markDnc(dn.id, 'asked to stop on whatsapp');
    const by = Object.fromEntries((await get('/admin/conversations')).conversations.map((x: any) => [x.name, x.status]));
    expect(by).toEqual({ A: 'waiting_ok', B: 'you', C: 'booked', D: 'stopped' });
  });
});

describe('GET /admin/conversations/:leadId', () => {
  it('merges every channel, drafts and the handoff into one ordered, typed timeline', async () => {
    const lead = await richLead();
    const d = await get(`/admin/conversations/${lead.id}`);
    expect(d.lead).toMatchObject({ name: 'Riya Sen', company: 'Zerodha', source: 'a form on your website' });
    expect(d.status).toBe('needs_you');
    expect(d.handoff).toMatchObject({ reason: 'needs pricing', tookOver: false });
    const t = d.timeline as any[];
    const types = t.map((x) => x.type);
    expect(types).toEqual(expect.arrayContaining(['message', 'email', 'call', 'system', 'draft']));
    const times = t.map((x) => new Date(x.at).getTime());
    expect(times).toEqual([...times].sort((x, y) => x - y)); // chronological
    const msgs = t.filter((x) => x.type === 'message');
    expect(msgs[0]).toMatchObject({ direction: 'out', author: 'ai', label: 'AI', dryRun: true, channel: 'whatsapp' });
    expect(msgs[1]).toMatchObject({ direction: 'in', author: 'lead', label: 'Riya Sen', text: evil, dryRun: false });
    expect(t.find((x) => x.type === 'email')).toMatchObject({ author: 'human', label: 'You', subject: 'Intro', dryRun: true });
    const call = t.filter((x) => x.type === 'call');
    expect(call.length).toBe(1); // placed + ended merged into one card
    expect(call[0]).toMatchObject({ direction: 'out', answered: true, durationSec: 95, dryRun: true, outcome: 'Wants pricing' });
    expect(call[0].transcript).toEqual([{ who: 'ai', text: 'Hello Riya' }, { who: 'lead', text: 'Hi, send pricing please' }, { who: 'ai', text: 'Sure' }]);
    expect(t.map((x) => x.text)).toContain('Held back: too soon after the last email');
    expect(t.find((x) => x.type === 'system' && /handed this over/.test(x.text)).text).toBe('AI handed this over to you: needs pricing');
    expect(t.find((x) => x.type === 'draft')).toMatchObject({ channel: 'email', subject: 'Follow up', text: 'Draft text', canEdit: true, approvalId: expect.any(Number) });
  });
  it('404 for an unknown person; caps the thread size', async () => {
    expect((await admin('/admin/conversations/nope')).status).toBe(404);
    const lead = await app.engine.createLead({ name: 'Big', email: 'big@x.in', consent: 'inbound', wakeAt: null });
    for (let i = 0; i < 320; i++) await app.engine.log(lead.id, 'note', null, 'system', { text: 'n' + i });
    const d = await get(`/admin/conversations/${lead.id}`);
    expect(d.timeline.length).toBeLessThanOrEqual(300);
    expect(d.truncated).toBe(true);
  });
  it('says why a channel cannot be used', async () => {
    const noPhone = await app.engine.createLead({ name: 'NoPhone', email: 'np@x.in', consent: 'inbound', wakeAt: null });
    const ch = (await get(`/admin/conversations/${noPhone.id}`)).channels as any[];
    expect(ch.find((c) => c.channel === 'whatsapp')).toMatchObject({ usable: false, reason: 'No phone number for this person' });
    expect(ch.find((c) => c.channel === 'email')).toMatchObject({ usable: true, testMode: true, note: expect.stringContaining('Test mode') });
    expect(ch.find((c) => c.channel === 'voice').usable).toBe(false);
    const noMail = await app.engine.createLead({ name: 'NoMail', phone: '+919876500001', consent: 'inbound', wakeAt: null });
    expect(((await get(`/admin/conversations/${noMail.id}`)).channels as any[]).find((c) => c.channel === 'email').reason).toBe('No email address for this person');
    const stopped = await app.engine.createLead({ name: 'Stop', email: 's@x.in', phone: '+919876500002', consent: 'inbound', wakeAt: null });
    await app.engine.markDnc(stopped.id, 'asked to stop on email');
    const sc = (await get(`/admin/conversations/${stopped.id}`)).channels as any[];
    expect(sc.filter((c) => c.channel !== 'voice').every((c) => !c.usable && /asked us to stop/i.test(c.reason))).toBe(true);
    expect((await get(`/admin/conversations/${stopped.id}`)).timeline.map((x: any) => x.text)).toContain('They asked us to stop');
  });
  it('returns the research brief clipped, never env values', async () => {
    const lead = await app.engine.createLead({ name: 'R', email: 'r@x.in', consent: 'inbound', wakeAt: null });
    await app.engine.log(lead.id, 'research', null, 'system', { brief: { companySummary: 'Makes widgets', recentSignals: [{ text: 'Raised', sourceUrl: 'https://ok.com' }], sources: [{ url: 'javascript:1', title: 't' }] } });
    const d = await get(`/admin/conversations/${lead.id}`);
    expect(d.research.companySummary).toBe('Makes widgets');
    expect(JSON.stringify(d)).not.toContain('sekret-ea-key');
    expect(JSON.stringify(d)).not.toContain('adm-token');
  });
});

describe('take over / hand back', () => {
  it('opens a "you took over" handoff, which then resolves with resume', async () => {
    const lead = await app.engine.createLead({ name: 'T', email: 't@x.in', consent: 'inbound', wakeAt: null });
    const r: any = await (await post(`/admin/leads/${lead.id}/handoff`, {})).json();
    expect(r).toMatchObject({ ok: true, already: false, openHandoffs: 1 });
    expect((await app.engine.getOpenHandoff(lead.id))!.reason).toBe('you took over');
    expect(((await (await post(`/admin/leads/${lead.id}/handoff`, {})).json()) as any).already).toBe(true);
    const c = await get(`/admin/conversations/${lead.id}`);
    expect(c).toMatchObject({ status: 'you', handoff: { tookOver: true } });
    expect(c.timeline.map((x: any) => x.text)).toContain('You took over from the AI');
    expect((await post(`/admin/handoffs/${lead.id}/resolve`, { resolution: 'resume' })).status).toBe(200);
    expect((await get(`/admin/conversations/${lead.id}`)).timeline.map((x: any) => x.text)).toContain('You handed this back to the AI');
    expect((await post('/admin/leads/nope/handoff', {})).status).toBe(404);
    await app.engine.markBooked(lead.id, null, 'cal');
    expect((await post(`/admin/leads/${lead.id}/handoff`, {})).status).toBe(409);
  });
});

describe('GET /admin/today and the nav badge', () => {
  it('counts what needs you and the three numbers', async () => {
    expect((await get('/admin/today')).needsYou).toEqual([]);
    const lead = await richLead();
    const other = await app.engine.createLead({ name: 'Drafty', email: 'd@x.in', consent: 'inbound', wakeAt: null });
    await app.db.query(`INSERT INTO approvals (lead_id, action, draft) VALUES ($1,$2::jsonb,$3::jsonb)`, [other.id, JSON.stringify({ type: 'send_message', channel: 'email', intent: 'x' }), JSON.stringify({ body: 'b' })]);
    await app.engine.markBooked((await app.engine.createLead({ name: 'Bk', email: 'bk@x.in', consent: 'inbound', wakeAt: null })).id, new Date(Date.now() + 86400e3).toISOString(), 'cal');
    const d = await get('/admin/today');
    expect(d.needsYou).toHaveLength(1);
    expect(d.needsYou[0]).toMatchObject({ leadId: lead.id, name: 'Riya Sen', summary: 'Riya wants pricing. Second line', lastChannel: 'voice' });
    expect(d.drafts).toMatchObject({ count: 2, people: 2 });
    expect(d.needsYouCount).toBe(3); // 1 handoff + 2 people with drafts
    expect(d.counts).toMatchObject({ newLeadsToday: 3, meetingsUpcoming: 1 });
    expect(d.dryRun).toEqual({ email: true, whatsapp: true, voice: true, instagram: true, facebook: true });
    expect((await get('/admin/status')).needsYou).toBe(3);
  });
});

describe('GET /admin/setup', () => {
  it('returns per-step state and never a secret', async () => {
    const d = await get('/admin/setup');
    expect(d.steps.map((s: any) => s.id)).toEqual(['business', 'email', 'whatsapp', 'calls']);
    expect(d.progress.total).toBe(4);
    expect(d.steps.find((s: any) => s.id === 'email').done).toBe(false);
    expect(d.testMode).toEqual({ email: true, whatsapp: true, voice: true });
    expect(d.webhooks.map((w: any) => w.path)).toContain('/webhooks/whatsapp');
    const text = JSON.stringify(d);
    expect(text).not.toContain('sekret-ea-key');
    expect(text).not.toContain('adm-token');
    expect(d.steps[0].details[0]).toMatchObject({ label: 'Company name', value: 'Acme' });
  });
});

describe('test email', () => {
  const mk = (over: any = {}) => {
    const sent: any[] = [];
    const ctx: any = { db: app.db, engine: app.engine, env: ENV, policy: {}, state: { paused: false }, dryRun: { email: false, whatsapp: true, voice: true }, approval: 'all', baileys: null, analyst: {}, readBody: async () => JSON.stringify({ to: 'me@example.com' }), adapters: { email: { send: async (l: any, m: any) => { sent.push({ l, m }); return { ok: true, externalId: 'x' }; } } }, ...over };
    return { ctx, sent };
  };
  it('refuses in test mode with a clear message and sends nothing', async () => {
    const r = await post('/admin/setup/test-email', { to: 'me@example.com' });
    expect(r.status).toBe(409);
    expect(((await r.json()) as any).error).toMatch(/test mode/);
    expect((await post('/admin/setup/test-email', { to: 'not an email' })).status).toBe(400);
    expect((await post('/admin/setup/test-email', { to: 'a@b.co, c@d.co' })).status).toBe(400);
  });
  it('sends exactly one email to the typed address when live, and is rate limited', async () => {
    const bad = mk({ adapters: { email: { send: async () => ({ ok: false, error: 'nope' }) } } });
    expect(((await handleUiApi(bad.ctx, 'POST', ['setup', 'test-email'], new URLSearchParams())) as any).status).toBe(502);
    const { ctx, sent } = mk();
    // the failed attempt above counts toward the limit (3 per 10 minutes): two more succeed, then 429
    const r: any = await handleUiApi(ctx, 'POST', ['setup', 'test-email'], new URLSearchParams());
    expect(r.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].l.email).toBe('me@example.com');
    await handleUiApi(ctx, 'POST', ['setup', 'test-email'], new URLSearchParams());
    expect(((await handleUiApi(ctx, 'POST', ['setup', 'test-email'], new URLSearchParams())) as any).status).toBe(429);
    expect(sent).toHaveLength(2);
  });
});

describe('plain-language helpers on the server', () => {
  it('turns policy reasons into plain words', () => {
    expect(plainReason('too soon after last touch on this channel', 'email')).toBe('too soon after the last email');
    expect(plainReason('outside contact window')).toBe('outside calling hours');
    expect(plainReason('identifier on suppression list')).toBe('they asked us to stop');
    expect(plainReason('weird new rule')).toBe('weird new rule');
  });
  it('parses transcripts and keeps hostile text as plain strings', () => {
    expect(parseTranscript(`agent: ${evil}\nuser: ok`)).toEqual([{ who: 'ai', text: evil }, { who: 'lead', text: 'ok' }]);
    expect(parseTranscript('')).toEqual([]);
    expect(parseTranscript(Array.from({ length: 500 }, () => 'user: x').join('\n')).length).toBe(200);
  });
  it('an unpaired inbound call is its own card', () => {
    const t = normaliseTimeline([{ id: 1, ts: '2026-01-01T10:00:00Z', kind: 'call_ended', channel: 'voice', direction: 'in', payload: { answered: false } } as any], [], { name: 'X' }, {}, 'Asia/Kolkata');
    expect(t[0]).toMatchObject({ type: 'call', direction: 'in', answered: false, outcome: 'Not answered' });
  });
});

describe('render helpers keep hostile text inert', () => {
  it('timeline views pass outside text through untouched', () => {
    const now = new Date('2026-01-02T10:00:00Z');
    const mk = (o: any) => lib.timelineItemView({ id: 'e1', at: '2026-01-02T09:00:00Z', direction: 'in', author: 'lead', label: evil, dryRun: false, ...o }, 'Asia/Kolkata', now);
    expect(mk({ type: 'message', channel: 'whatsapp', text: evil })).toMatchObject({ kind: 'bubble', side: 'left', text: evil, author: evil });
    expect(mk({ type: 'email', channel: 'email', subject: evil, text: evil })).toMatchObject({ kind: 'email', subject: evil, text: evil });
    expect(mk({ type: 'system', text: evil, tone: 'warn' })).toMatchObject({ kind: 'system', text: evil });
    const call = mk({ type: 'call', direction: 'out', answered: true, outcome: evil, transcript: [{ who: 'lead', text: evil }], qualification: { interest: evil } });
    expect(call.transcript[0].text).toBe(evil);
    expect(call.outcome).toBe(evil);
    expect(mk({ type: 'draft', approvalId: 1, text: evil, subject: evil, canEdit: true }).text).toBe(evil);
  });
  it('channel chips never hide system moments', () => {
    const items = [{ type: 'system', channel: null }, { type: 'message', channel: 'whatsapp' }, { type: 'email', channel: 'email' }, { type: 'call', channel: 'voice' }];
    expect(lib.filterTimeline(items, 'email').map((i: any) => i.type)).toEqual(['system', 'email']);
    expect(lib.filterTimeline(items, 'voice').map((i: any) => i.type)).toEqual(['system', 'call']);
    expect(lib.filterTimeline(items, 'all')).toHaveLength(4);
  });
  it('reply choices keep unusable channels visible with the reason; test mode is flagged', () => {
    const c = lib.replyChoices([{ channel: 'whatsapp', label: 'WhatsApp', usable: false, reason: 'Outside the 24-hour WhatsApp window' }, { channel: 'email', label: 'Email', usable: true, testMode: true }], { preferred: 'whatsapp' });
    expect(c.selected).toBe('email');
    expect(c.options[0]).toMatchObject({ disabled: true, reason: 'Outside the 24-hour WhatsApp window' });
    expect(c.reasons).toEqual(['WhatsApp: Outside the 24-hour WhatsApp window']);
    expect(lib.replyChoices([{ channel: 'email', label: 'Email', usable: true }], { paused: true }).selected).toBeNull();
  });
  it('approve outcome is honest about test mode and held-back sends', () => {
    expect(lib.approveOutcome([{ eid: 5, type: 'email', direction: 'out', dryRun: true }], 1)).toEqual({ ok: false, text: 'Recorded in test mode. Nothing was sent.' });
    expect(lib.approveOutcome([{ eid: 5, type: 'email', direction: 'out', dryRun: false }], 1)).toEqual({ ok: true, text: 'Sent.' });
    expect(lib.approveOutcome([{ eid: 5, type: 'system', tone: 'warn', text: 'Held back: outside calling hours' }], 1)).toEqual({ ok: false, text: 'Held back: outside calling hours' });
    expect(lib.approveOutcome([{ eid: 1, type: 'email', direction: 'out' }], 1)).toEqual({ ok: true, text: 'Approved.' });
  });
  it('small formatting helpers', () => {
    const now = new Date('2026-01-02T10:00:00Z');
    expect(lib.timeLabel('2026-01-02T09:00:00Z', 'Asia/Kolkata', now)).toMatch(/^2:30 pm$/);
    expect(lib.timeLabel('2026-01-01T09:00:00Z', 'Asia/Kolkata', now)).toMatch(/^Yesterday /);
    expect(lib.shortAge('2026-01-02T09:00:00Z', now)).toBe('1h');
    expect(lib.setupProgressText({ done: 2, total: 4 })).toBe('2 of 4 ready to go live');
    expect(lib.webhookUrl('https://x.in/', 'http://o', '/webhooks/a')).toBe('https://x.in/webhooks/a');
    expect(lib.webhookUrl('', 'http://o', '/webhooks/a')).toBe('http://o/webhooks/a');
    expect(lib.statusChipView('needs_you').label).toBe('Needs you');
    expect(lib.needsBadgeLabel(0)).toBe('Nothing needs you');
  });
});

describe('static assets and source rules', () => {
  const files = readdirSync(join(ROOT, 'ui')).filter((f) => f.endsWith('.js'));
  it('serves every module with the CSP headers', async () => {
    for (const f of files) {
      const r = await fetch(`${base}/legacy/${f}`);
      expect(r.status, f).toBe(200);
      expect(r.headers.get('content-security-policy')).toContain("script-src 'self'");
      expect(r.headers.get('content-type')).toContain('javascript');
    }
  });
  it('no ui script uses HTML-string APIs, inline styles or external URLs', () => {
    for (const f of files) {
      const src = readFileSync(join(ROOT, 'ui', f), 'utf8');
      expect(src, f).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|createContextualFragment|DOMParser/);
      expect(src, f).not.toMatch(/setAttribute\('style'|https?:\/\/(?!localhost)/);
    }
  });
  it('old pages are gone from the nav and redirect to the new screens', () => {
    const app = readFileSync(join(ROOT, 'ui/app.js'), 'utf8');
    expect(app).toMatch(/const NAV = \[\['today', 'Today'.*\['conversations', 'Conversations'.*\['leads', 'Leads'.*\['setup', 'Setup'/s);
    expect(app).not.toMatch(/\['approvals', 'Approvals'\]|\['upload', |\['whatsapp', 'WhatsApp'\]/);
    for (const [from, to] of [['dashboard', '#/details'], ['handoffs', '#/conversations?status=needs_you'], ['approvals', '#/conversations?status=waiting_ok'], ['upload', '#/leads'], ['whatsapp', '#/setup']]) {
      expect(app).toContain(`${from}: '${to}'`);
    }
    expect(readFileSync(join(ROOT, 'ui/app.js'), 'utf8')).toContain("'Sign out'");
  });
  it('the old routes the UI used before still answer', async () => {
    for (const p of ['/admin/status', '/admin/handoffs', '/admin/approvals', '/admin/leads', '/admin/dashboard', '/admin/whatsapp/status', '/admin/report']) expect((await admin(p)).status, p).toBe(200);
  });
});
