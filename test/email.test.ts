import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  createEmailAdapter, handleUnsubscribeRequest, buildUnsubscribeUrl, parseEmailInbound, parseEmailInboundAsync, stripQuotedReply,
} from '../src/channels/email.js';
import type { Lead } from '../src/types.js';

const env = { RESEND_API_KEY: 're_test', EMAIL_FROM: 'A <a@x.com>', EMAIL_REPLY_TO: 'r@x.com', PUBLIC_URL: 'https://app.example.com/', UNSUBSCRIBE_SECRET: 'sek' } as NodeJS.ProcessEnv;
const lead = { id: 'l1', name: 'Ravi', email: 'Ravi@Acme.in', phone: null } as unknown as Lead;
afterEach(() => vi.unstubAllGlobals());

describe('email send', () => {
  it('returns null without keys', () => {
    expect(createEmailAdapter({} as NodeJS.ProcessEnv)).toBeNull();
    expect(createEmailAdapter({ RESEND_API_KEY: 'k', EMAIL_FROM: 'a@b.c' } as NodeJS.ProcessEnv)).toBeNull();
  });
  it('posts correct shape with unsubscribe headers', async () => {
    const f = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 'abc' }) });
    vi.stubGlobal('fetch', f);
    const r = await createEmailAdapter(env)!.send(lead, { subject: 'Hi', body: 'Hello\n\nthere' });
    expect(r).toEqual({ ok: true, externalId: 'abc' });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe('https://api.resend.com/emails');
    expect(init.headers.Authorization).toBe('Bearer re_test');
    const b = JSON.parse(init.body);
    expect(b.to).toEqual(['Ravi@Acme.in']);
    expect(b.reply_to).toBe('r@x.com');
    expect(b.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    const m = b.headers['List-Unsubscribe'].match(/^<(https:\/\/app\.example\.com\/unsubscribe\?[^>]+)>$/);
    expect(m).toBeTruthy();
    expect(b.text).toContain('Hello');
    expect(b.html).toContain('<p>');
    expect(handleUnsubscribeRequest(new URL(m![1]).searchParams, env)).toEqual({ email: 'ravi@acme.in' });
  });
  it('maps errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 422, json: async () => ({ message: 'bad from' }) }));
    const r = await createEmailAdapter(env)!.send(lead, { body: 'x' });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('422');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('boom')));
    expect((await createEmailAdapter(env)!.send(lead, { body: 'x' })).ok).toBe(false);
    expect((await createEmailAdapter(env)!.send({ ...lead, email: null }, { body: 'x' })).ok).toBe(false);
  });
});

describe('unsubscribe token', () => {
  it('verifies and rejects tampering', () => {
    const q = new URL(buildUnsubscribeUrl('a@b.com', env)!).searchParams;
    expect(handleUnsubscribeRequest(q, env)).toEqual({ email: 'a@b.com' });
    q.set('e', 'other@b.com');
    expect(handleUnsubscribeRequest(q, env)).toBeNull();
    expect(handleUnsubscribeRequest(new URLSearchParams('e=a@b.com&s=zzz'), env)).toBeNull();
    expect(handleUnsubscribeRequest(new URLSearchParams(), env)).toBeNull();
  });
});

describe('inbound', () => {
  it('strips quoted history', () => {
    expect(stripQuotedReply('Sounds good, call me.\n\nOn Mon, 5 Oct 2026 at 10:00, A <a@x.com> wrote:\n> hi\n> there')).toBe('Sounds good, call me.');
    expect(stripQuotedReply('Stop\n\n-----Original Message-----\nFrom: x')).toBe('Stop');
    expect(stripQuotedReply('Yes\n\nFrom: A\nSent: Monday\nTo: B')).toBe('Yes');
  });
  it('parses generic payload without secret', () => {
    const body = JSON.stringify({ from: 'Ravi <Ravi@Acme.in>', text: 'Interested\n> old' });
    expect(parseEmailInbound(body, {}, {} as NodeJS.ProcessEnv)).toEqual([{ email: 'ravi@acme.in', text: 'Interested' }]);
  });
  const secretRaw = Buffer.from('supersecretkey').toString('base64');
  const wenv = { RESEND_WEBHOOK_SECRET: 'whsec_' + secretRaw } as NodeJS.ProcessEnv;
  const sign = (id: string, ts: string, body: string) => 'v1,' + createHmac('sha256', Buffer.from(secretRaw, 'base64')).update(`${id}.${ts}.${body}`).digest('base64');
  it('verifies svix signature', () => {
    const body = JSON.stringify({ from: 'a@b.com', text: 'hi' });
    const ts = String(Math.floor(Date.now() / 1000));
    const good = { 'svix-id': 'm1', 'svix-timestamp': ts, 'svix-signature': sign('m1', ts, body) };
    expect(parseEmailInbound(body, good, wenv)).toHaveLength(1);
    expect(parseEmailInbound(body + ' ', good, wenv)).toEqual([]);
    expect(parseEmailInbound(body, { ...good, 'svix-signature': 'v1,AAAA' }, wenv)).toEqual([]);
    expect(parseEmailInbound(body, {}, wenv)).toEqual([]);
    const old = String(Math.floor(Date.now() / 1000) - 3600);
    expect(parseEmailInbound(body, { 'svix-id': 'm1', 'svix-timestamp': old, 'svix-signature': sign('m1', old, body) }, wenv)).toEqual([]);
  });
  it('fetches resend email.received body', async () => {
    const f = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ text: 'Yes please\n> quoted', html: null }) });
    vi.stubGlobal('fetch', f);
    const body = JSON.stringify({ type: 'email.received', data: { email_id: 'e1', from: 'Ravi <r@a.in>' } });
    const r = await parseEmailInboundAsync(body, {}, { RESEND_API_KEY: 'k' } as NodeJS.ProcessEnv);
    expect(r).toEqual([{ email: 'r@a.in', text: 'Yes please', messageId: 'e1' }]);
    expect(f.mock.calls[0]![0]).toBe('https://api.resend.com/emails/receiving/e1');
  });
});
