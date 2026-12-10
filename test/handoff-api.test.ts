import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { buildApp, policyFromEnv, type App } from '../src/server.js';
import { createAnalyst } from '../src/agents/analyst.js';
import { buildReport } from '../src/ops/analytics.js';
import { defaultPolicy } from '../src/policy.js';
import { makeStrategist, strategistSystemPrompt, toolCallsToActions } from '../src/agents/strategist.js';
import { makeWriter, claimsConfirmedMeeting } from '../src/agents/writer.js';
import { MockLLM } from '../src/llm/mock.js';
import type { LeadContext, LeadEvent } from '../src/types.js';

const ENV = {
  DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm-token', APPROVAL_MODE: 'all', TZ: 'Asia/Kolkata',
  CONTACT_WINDOW_START: '0', CONTACT_WINDOW_END: '24',
};
const ROOT = join(import.meta.dirname, '..');
const lib: any = await import(pathToFileURL(join(ROOT, 'ui/lib.js')).href);
const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>';

let app: App;
let base: string;
beforeEach(async () => { app = await buildApp(ENV); base = `http://127.0.0.1:${await app.listen(0)}`; });
afterEach(async () => { await app.close(); });
const admin = (path: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { authorization: 'Bearer adm-token', ...(init.headers as any) } });
const post = (path: string, body?: unknown) =>
  admin(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json' } });

async function waitingLead(text = 'Haan interested hun. Kal shaam 5 baje ke baad? Pricing bhi bhej do.') {
  const lead = await app.engine.createLead({ name: 'Riya', company: 'Zerodha', email: 'riya@broker.example.com', consent: 'inbound', attrs: { inbound: true }, wakeAt: null });
  await app.engine.log(lead.id, 'message_sent', 'email', 'out', { body: 'ack', tag: 'ack_email' });
  await app.engine.handleInbound({ leadId: lead.id, channel: 'email', text });
  await app.engine.openHandoff(lead.id, 'needs pricing', 'Riya wants pricing and a call after 5pm tomorrow.');
  return lead;
}

describe('handoff admin routes', () => {
  it('are 401 without a token and with a wrong one', async () => {
    const routes: [string, string][] = [['GET', '/admin/handoffs'], ['POST', '/admin/handoffs/x/resolve'], ['POST', '/admin/leads/x/reply']];
    for (const [m, p] of routes) {
      expect((await fetch(base + p, { method: m })).status, `${m} ${p}`).toBe(401);
      expect((await fetch(base + p, { method: m, headers: { authorization: 'Bearer nope' } })).status, `${m} ${p} bad`).toBe(401);
    }
  });

  it('GET /admin/handoffs lists the card: lead, reason, summary, last reply, conversation, usable channels', async () => {
    const lead = await waitingLead();
    const d: any = await (await admin('/admin/handoffs')).json();
    expect(d.open).toBe(1);
    const c = d.handoffs[0];
    expect(c).toMatchObject({ leadId: lead.id, status: 'open', reason: 'needs pricing', lead: { name: 'Riya', company: 'Zerodha', email: 'riya@broker.example.com' } });
    expect(c.summary).toContain('pricing');
    expect(c.lastReply).toMatchObject({ channel: 'email', intent: 'unclear' });
    expect(c.lastReply.text).toContain('Pricing bhi bhej do');
    expect(c.channels).toEqual(['email']); // no phone: only email is usable
    expect(c.conversation.map((x: any) => x.kind)).toContain('message_received');
    expect((await (await admin('/admin/handoffs?status=resolved')).json() as any).handoffs).toEqual([]);
    expect((await admin('/admin/handoffs?status=bogus')).status).toBe(400);
  });

  it('status, dashboard and report carry the open count; the lead page carries the handoff', async () => {
    const lead = await waitingLead();
    expect(((await (await admin('/admin/status')).json()) as any).openHandoffs).toBe(1);
    const dash: any = await (await admin('/admin/dashboard?range=all')).json();
    expect(dash.openHandoffs).toBe(1);
    expect(dash.report.openHandoffs).toBe(1);
    expect((await buildReport(app.db, ENV)).openHandoffs).toBe(1);
    const l: any = await (await admin(`/admin/leads/${lead.id}`)).json();
    expect(l.handoff).toMatchObject({ status: 'open', reason: 'needs pricing' });
    await post(`/admin/handoffs/${lead.id}/resolve`, { resolution: 'closed' });
    expect(((await (await admin(`/admin/leads/${lead.id}`)).json()) as any).handoff).toBeNull();
    expect(((await (await admin('/admin/status')).json()) as any).openHandoffs).toBe(0);
  });

  it('resolve validates input and covers resume, booked (with a time), closed and dnc', async () => {
    const a = await waitingLead();
    expect((await post(`/admin/handoffs/${a.id}/resolve`, { resolution: 'nope' })).status).toBe(400);
    expect((await post(`/admin/handoffs/${a.id}/resolve`, { resolution: 'booked', startsAt: 'not a date' })).status).toBe(400);
    expect((await admin(`/admin/handoffs/${a.id}/resolve`, { method: 'POST', body: '{bad' })).status).toBe(400);
    expect((await post('/admin/handoffs/missing/resolve', { resolution: 'resume' })).status).toBe(404);
    const r: any = await (await post(`/admin/handoffs/${a.id}/resolve`, { resolution: 'booked', startsAt: '2026-11-05T10:00:00Z', note: 'agreed on the phone' })).json();
    expect(r).toMatchObject({ ok: true, status: 'BOOKED', openHandoffs: 0 });
    expect((await app.db.query(`SELECT starts_at, source FROM bookings WHERE lead_id=$1`, [a.id]))[0].source).toBe('human');
    expect((await post(`/admin/handoffs/${a.id}/resolve`, { resolution: 'resume' })).status).toBe(404); // nothing open any more

    const b = await app.engine.createLead({ name: 'B', email: 'b@x.in', consent: 'inbound', wakeAt: null });
    await app.engine.openHandoff(b.id, 'r', 's');
    expect(((await (await post(`/admin/handoffs/${b.id}/resolve`, { resolution: 'resume', note: 'send brochure' })).json()) as any).ok).toBe(true);
    expect((await app.db.query(`SELECT 1 FROM wakeups WHERE lead_id=$1 AND status='pending'`, [b.id])).length).toBe(1);
    const c = await app.engine.createLead({ name: 'C', email: 'c@x.in', consent: 'inbound', wakeAt: null });
    await app.engine.openHandoff(c.id, 'r', 's');
    expect(((await (await post(`/admin/handoffs/${c.id}/resolve`, { resolution: 'dnc' })).json()) as any).status).toBe('DNC');
  });

  it('reply sends through the adapter (test mode says recorded), bypasses approvals, and uses the fast-lane', async () => {
    const lead = await waitingLead();
    const r: any = await (await post(`/admin/leads/${lead.id}/reply`, { channel: 'email', subject: 'Re: pricing', body: 'Hi Riya, tomorrow 5:30pm works.' })).json();
    expect(r).toMatchObject({ ok: true, channel: 'email', recorded: true, conversational: true });
    expect((app.adapters.email as any).sent.at(-1).body).toContain('5:30pm');
    expect((await app.db.query(`SELECT 1 FROM approvals`)).length).toBe(0); // APPROVAL_MODE=all, still no queue for an operator action
    expect(lib.replyOutcome(r, 'email', {}).text).toBe('Recorded only: Email is in test mode, nothing was sent.');
    expect(lib.replyOutcome({ ok: true, recorded: false, conversational: true }, 'email', {})).toMatchObject({ ok: true });
  });

  it('reply validates, refuses while paused, and refuses DNC leads', async () => {
    const lead = await waitingLead();
    expect((await post(`/admin/leads/${lead.id}/reply`, { channel: 'voice', body: 'x' })).status).toBe(400);
    expect((await post(`/admin/leads/${lead.id}/reply`, { channel: 'email', body: '  ' })).status).toBe(400);
    expect((await post('/admin/leads/nope/reply', { channel: 'email', body: 'x' })).status).toBe(404);
    await post('/admin/pause');
    const paused = await post(`/admin/leads/${lead.id}/reply`, { channel: 'email', body: 'hello' });
    expect(paused.status).toBe(409);
    expect(((await paused.json()) as any).error).toMatch(/paused/i);
    expect((app.adapters.email as any).sent.length).toBe(0);
    // deciding is allowed while paused (it does not send)
    expect((await post(`/admin/handoffs/${lead.id}/resolve`, { resolution: 'dnc' })).status).toBe(200);
    await post('/admin/resume');
    const dnc = await post(`/admin/leads/${lead.id}/reply`, { channel: 'email', body: 'hello' });
    expect(dnc.status).toBe(409);
    expect(((await dnc.json()) as any)).toMatchObject({ ok: false, reason: 'lead is DNC' });
    expect((app.adapters.email as any).sent.length).toBe(0);
  });

  it('hostile reply text stays inert data end to end', async () => {
    const lead = await waitingLead(evil);
    const d: any = await (await admin('/admin/handoffs')).json();
    expect(d.handoffs[0].lastReply.text).toBe(evil);
    const item = d.handoffs[0].conversation.find((x: any) => x.kind === 'message_received');
    expect(lib.describeConversationItem(item).text).toBe(evil); // untouched string, destined for textContent
    expect(lib.describeEvent({ kind: 'handoff', payload: { action: 'inbound', text: evil } })).toMatchObject({ tone: 'warn', text: evil });
    void lead;
  });

  it('timeline events for handoffs read well', () => {
    expect(lib.describeEvent({ kind: 'handoff', payload: { action: 'opened', reason: 'needs pricing', summary: 'Riya wants a price' } })).toMatchObject({ tone: 'warn', title: 'Waiting on you' });
    expect(lib.describeEvent({ kind: 'handoff', payload: { action: 'resolved', resolution: 'booked', note: 'Thu 5pm' } })).toMatchObject({ tone: 'good', text: 'Your note: Thu 5pm' });
  });
});

describe('Needs you UI source', () => {
  // The old standalone Needs-you page was folded into Today and Conversations (docs/UI-REDESIGN.md).
  const src = ['today.js', 'conversations.js'].map((f) => readFileSync(join(ROOT, 'ui', f), 'utf8')).join('\n');
  it('uses the handoff routes and offers the five actions, built with textContent only', () => {
    expect(src).toContain('/handoff`');
    expect(src).toContain('/resolve`');
    expect(src).toContain('/reply`');
    for (const label of ['Send', 'Hand back to AI', 'Mark meeting booked', 'Close as not interested', 'Mark do-not-contact']) expect(src).toContain(`'${label}'`);
    expect(src).toContain('confirmDialog(`Mark ${data.lead.name} do-not-contact?`');
    expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
    expect(readFileSync(join(ROOT, 'ui/lib.js'), 'utf8')).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
  });
});

describe('analyst get_handoffs', () => {
  it('is read-only, lists who is waiting and marks lead text untrusted', async () => {
    await waitingLead(evil);
    const a = createAnalyst({ db: app.db, env: ENV, policy: defaultPolicy, now: () => new Date(), getState: () => ({ paused: false, approvalMode: 'all' }), llm: null });
    const before = Number((await app.db.query(`SELECT count(*)::int n FROM handoffs`))[0].n);
    const out: any = await a.runTool('get_handoffs', {});
    expect(out.count).toBe(1);
    expect(out.waitingOnYou[0]).toMatchObject({ lead: 'Riya', reason: 'needs pricing' });
    expect(out.waitingOnYou[0].lastReply.untrusted_lead_text).toBe(evil);
    expect(Number((await app.db.query(`SELECT count(*)::int n FROM handoffs`))[0].n)).toBe(before);
    expect(a.tools.find((t) => t.name === 'get_handoffs')).toMatchObject({ readOnly: true });
  });
});

describe('configuration', () => {
  it('CONVERSATION_MAX_REPLIES_24H sets the cap (default 6)', () => {
    expect(policyFromEnv({}).maxConversationalRepliesPer24h).toBe(6);
    expect(policyFromEnv({ CONVERSATION_MAX_REPLIES_24H: '3' }).maxConversationalRepliesPer24h).toBe(3);
  });
});

// ---------------- agents ----------------
const NOW = '2026-11-02T05:00:00.000Z';
const ev = (id: number, kind: LeadEvent['kind'], channel: LeadEvent['channel'], direction: LeadEvent['direction'], payload: Record<string, unknown>, ts = NOW): LeadEvent =>
  ({ id, leadId: 'l1', ts, kind, channel, direction, payload });
function ctxWithReply(over: Partial<LeadContext> = {}): LeadContext {
  return {
    lead: { id: 'l1', name: 'Riya Sharma', company: 'Zerodha', email: 'r@z.in', phone: null, status: 'ACTIVE', attrs: { inbound: true }, consent: 'inbound', createdAt: NOW },
    timeline: [
      ev(1, 'message_sent', 'email', 'out', { body: 'ack' }, '2026-11-02T04:40:00.000Z'),
      ev(2, 'message_received', 'email', 'in', { text: 'Haan interested hun. Kal shaam 5 baje ke baad baat kar sakte hain? Pricing bhi bhej do please.', intent: 'interested' }, '2026-11-02T04:53:00.000Z'),
    ],
    now: NOW, stepsDone: { email: 1, whatsapp: 0, voice: 0 }, channelsAvailable: ['email'], playbook: 'We help SMEs automate follow-ups. No pricing is published.',
    ...over,
  };
}

describe('strategist: reply before escalating', () => {
  it('the prompt tells it to acknowledge first, restate the ask, not invent facts, then escalate once', () => {
    const p = strategistSystemPrompt();
    expect(p).toMatch(/FIRST call send_message on the SAME channel/);
    expect(p).toMatch(/restates what they asked/);
    expect(p).toMatch(/NOT invent or state any fact, price/);
    expect(p).toMatch(/must NOT say a meeting time is confirmed/);
    expect(p).toMatch(/one-paragraph founder summary/);
    expect(p).toMatch(/NEVER call complete for a lead who replied/);
    expect(p).toMatch(/call mark_dnc/);
    expect(p).toMatch(/Never escalate the same lead again/);
  });
  it('shows the model the unanswered reply, its triage and the language it was written in', async () => {
    const llm = new MockLLM({ toolCalls: [{ name: 'send_message', args: { channel: 'email', intent: 'ack' } }, { name: 'escalate', args: { note: 'n' } }] });
    await makeStrategist(llm)(ctxWithReply());
    const user = llm.calls[0]!.messages[0]!.content;
    expect(user).toContain('"awaitingReply"');
    expect(user).toContain('Pricing bhi bhej do');
    expect(user).toContain('[triage: interested]');
  });
  it('an ack plus escalate keeps both, in that order, and adds no wake-up (the handoff pauses the lead)', () => {
    const acts = toolCallsToActions([
      { name: 'schedule_wake', args: { at: '2026-11-03T05:00:00.000Z', reason: 'later' } },
      { name: 'escalate', args: { note: 'Riya wants a call after 5pm and the price.' } },
      { name: 'send_message', args: { channel: 'email', intent: 'acknowledge: after 5pm tomorrow, team will confirm' } },
    ], ctxWithReply());
    expect(acts.map((a) => a.type).sort()).toEqual(['escalate', 'send_message']);
  });
});

describe('writer: conversational reply', () => {
  const action = { type: 'send_message' as const, channel: 'email' as const, intent: 'acknowledge the after-5pm request, team will confirm' };
  it('rejects a draft that states a confirmed meeting when no booking exists, and falls back to a safe acknowledgement', async () => {
    const llm = new MockLLM({ text: JSON.stringify({ subject: 'Re: your enquiry', body: 'Hi Riya, your meeting is confirmed for 5 pm tomorrow.' }) });
    const d = await makeWriter(llm)(ctxWithReply(), action);
    expect(d.body).not.toMatch(/confirmed/);
    expect(d.body).toMatch(/person from our team/);
    expect(d.body).not.toMatch(/15-minute|founder this week/); // not a pitch
  });
  it('accepts a draft that says the team will confirm', async () => {
    const body = 'Hi Riya, kal shaam 5 baje ke baad theek hai. Hamari team time confirm karke pricing aur details bhejegi.';
    const d = await makeWriter(new MockLLM({ text: JSON.stringify({ subject: 'Re: your enquiry', body }) }))(ctxWithReply(), action);
    expect(d.body).toContain('5 baje');
  });
  it('allows the word once a booking exists', () => {
    const c = ctxWithReply({ timeline: [...ctxWithReply().timeline, ev(3, 'booked', null, 'system', { startsAt: NOW })] });
    expect(claimsConfirmedMeeting({ body: 'Your meeting is confirmed for 5 pm.' }, c)).toBe(false);
    expect(claimsConfirmedMeeting({ body: 'Your meeting is confirmed for 5 pm.' }, ctxWithReply())).toBe(true);
    expect(claimsConfirmedMeeting({ body: 'The time will be confirmed by our team.' }, ctxWithReply())).toBe(false);
    expect(claimsConfirmedMeeting({ body: 'Meeting confirm ho gaya hai, kal 5 baje.' }, ctxWithReply())).toBe(true);
  });
  it('the writer prompt carries the conversational rules', async () => {
    const llm = new MockLLM({ text: JSON.stringify({ body: 'Hi Riya, thanks. A person from our team will confirm.' }) });
    await makeWriter(llm)(ctxWithReply(), action);
    expect(llm.calls[0]!.system).toMatch(/CONVERSATIONAL REPLY/);
    expect(llm.calls[0]!.system).toMatch(/NEVER say a meeting is confirmed/);
    expect(llm.calls[0]!.messages[0]!.content).toContain('"awaitingReply"');
  });
});
