import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { createWhatsappAdapter, normalizePhone, parseWhatsappWebhook, verifyWhatsappChallenge } from '../src/channels/whatsapp.js';
import type { Lead } from '../src/types.js';

const env = { WHATSAPP_TOKEN: 'tok', WHATSAPP_PHONE_NUMBER_ID: '123', WHATSAPP_APP_SECRET: 'appsec', WHATSAPP_VERIFY_TOKEN: 'vt', WHATSAPP_TEMPLATE_NAME: 'intro_v1', WHATSAPP_TEMPLATE_LANG: 'en_US' } as NodeJS.ProcessEnv;
const lead = { id: 'l1', name: 'Ravi Kumar', phone: '98765 43210', email: null } as unknown as Lead;
afterEach(() => vi.unstubAllGlobals());
const ok = () => vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.1' }] }) });

describe('whatsapp send', () => {
  it('null without keys', () => expect(createWhatsappAdapter({} as NodeJS.ProcessEnv)).toBeNull());
  it('sends template when no open window', async () => {
    const f = ok(); vi.stubGlobal('fetch', f);
    const r = await createWhatsappAdapter(env, { hasOpenWindow: async () => false })!.send(lead, { body: 'Hello\nthere' });
    expect(r).toEqual({ ok: true, externalId: 'wamid.1' });
    expect(f.mock.calls[0]![0]).toBe('https://graph.facebook.com/v25.0/123/messages');
    expect(f.mock.calls[0]![1].headers.Authorization).toBe('Bearer tok');
    const b = JSON.parse(f.mock.calls[0]![1].body);
    expect(b.type).toBe('template');
    expect(b.to).toBe('919876543210');
    expect(b.template.language.code).toBe('en_US');
    expect(b.template.components[0].parameters.map((p: any) => p.text)).toEqual(['Ravi', 'Hello there']);
  });
  it('defaults to template when no window callback', async () => {
    const f = ok(); vi.stubGlobal('fetch', f);
    await createWhatsappAdapter(env)!.send(lead, { body: 'x' });
    expect(JSON.parse(f.mock.calls[0]![1].body).type).toBe('template');
  });
  it('sends text inside window', async () => {
    const f = ok(); vi.stubGlobal('fetch', f);
    await createWhatsappAdapter({ ...env, WHATSAPP_API_VERSION: 'v26.0' }, { hasOpenWindow: async () => true })!.send(lead, { body: 'hi' });
    expect(f.mock.calls[0]![0]).toContain('/v26.0/');
    const b = JSON.parse(f.mock.calls[0]![1].body);
    expect(b.type).toBe('text');
    expect(b.text.body).toBe('hi');
  });
  it('never free-form outside window without a template', async () => {
    const f = ok(); vi.stubGlobal('fetch', f);
    const { WHATSAPP_TEMPLATE_NAME, ...noTpl } = env; void WHATSAPP_TEMPLATE_NAME;
    const r = await createWhatsappAdapter(noTpl as NodeJS.ProcessEnv)!.send(lead, { body: 'x' });
    expect(r.ok).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });
  it('maps API errors and bad phone', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 400, json: async () => ({ error: { message: 'bad', code: 131047 } }) }));
    const r = await createWhatsappAdapter(env)!.send(lead, { body: 'x' });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('131047');
    expect((await createWhatsappAdapter(env)!.send({ ...lead, phone: null }, { body: 'x' })).ok).toBe(false);
  });
});

describe('whatsapp inbound', () => {
  it('normalises phones', () => {
    expect(normalizePhone('9876543210')).toBe('+919876543210');
    expect(normalizePhone('+91 98765-43210')).toBe('+919876543210');
    expect(normalizePhone('919876543210')).toBe('+919876543210');
    expect(normalizePhone('abc')).toBeNull();
  });
  it('challenge handshake', () => {
    expect(verifyWhatsappChallenge(new URLSearchParams('hub.mode=subscribe&hub.verify_token=vt&hub.challenge=42'), env)).toBe('42');
    expect(verifyWhatsappChallenge(new URLSearchParams('hub.mode=subscribe&hub.verify_token=no&hub.challenge=42'), env)).toBeNull();
    expect(verifyWhatsappChallenge(new URLSearchParams('hub.verify_token=vt&hub.challenge=42'), env)).toBeNull();
  });
  const payload = {
    entry: [{ changes: [{ value: {
      messages: [
        { from: '919876543210', type: 'text', text: { body: ' STOP ' } },
        { from: '919811111111', type: 'button', button: { text: 'Yes, interested', payload: 'p' } },
        { from: '919822222222', type: 'interactive', interactive: { button_reply: { title: 'Call me' } } },
        { from: '919833333333', type: 'image' },
      ],
      statuses: [{ id: 'x', status: 'delivered' }],
    } }] }],
  };
  const raw = JSON.stringify(payload);
  const sig = 'sha256=' + createHmac('sha256', 'appsec').update(raw).digest('hex');
  it('verifies signature and extracts messages', () => {
    expect(parseWhatsappWebhook(raw, { 'X-Hub-Signature-256': sig }, env)).toEqual([
      { phone: '+919876543210', text: 'STOP' },
      { phone: '+919811111111', text: 'Yes, interested' },
      { phone: '+919822222222', text: 'Call me' },
    ]);
  });
  it('rejects bad/missing signature', () => {
    expect(parseWhatsappWebhook(raw, { 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) }, env)).toEqual([]);
    expect(parseWhatsappWebhook(raw + ' ', { 'x-hub-signature-256': sig }, env)).toEqual([]);
    expect(parseWhatsappWebhook(raw, {}, env)).toEqual([]);
  });
});
