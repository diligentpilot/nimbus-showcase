import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the Baileys module and pino so the real driver is exercised without network.
const h = vi.hoisted(() => {
  const state: any = { handlers: {}, sock: null, existing: true, sent: [] as any[], authDir: '' };
  return state;
});
vi.mock('@whiskeysockets/baileys', () => {
  const makeWASocket = () => {
    const sock = {
      ev: { on: (name: string, fn: any) => { h.handlers[name] = fn; } },
      onWhatsApp: async (jid: string) => [{ jid, exists: h.existing }],
      sendMessage: async (jid: string, c: any) => { h.sent.push({ jid, c }); return { key: { id: 'MSG' + h.sent.length } }; },
      signalRepository: { lidMapping: { getPNForLID: async () => null } },
      end: vi.fn(),
    };
    h.sock = sock;
    return sock;
  };
  return {
    default: makeWASocket,
    useMultiFileAuthState: async (dir: string) => { h.authDir = dir; return { state: {}, saveCreds: async () => {} }; },
    Browsers: { ubuntu: (n: string) => ['Ubuntu', n, '22'] },
  };
});
vi.mock('pino', () => ({ default: () => ({}) }));

import { createBaileysAdapter, jidToPhone, phoneToJid } from '../src/channels/baileys.js';
import type { Lead } from '../src/types.js';

const lead = (phone: string | null): Lead => ({
  id: 'l1', name: 'A', company: null, email: null, phone, status: 'ACTIVE', attrs: {}, consent: 'inbound', createdAt: '',
});
const update = (u: any) => h.handlers['connection.update'](u);
const upsert = (key: any, message: any, type = 'notify') => h.handlers['messages.upsert']({ type, messages: [{ key, message }] });
const tick = () => new Promise((r) => setTimeout(r, 0));

async function mk(extra: any = {}) {
  const inbound: any[] = [];
  const sleeps: number[] = [];
  const a = createBaileysAdapter({ BAILEYS_AUTH_DIR: '/tmp/x-auth' } as any, {
    onInbound: (m) => { inbound.push(m); },
    sleep: async (ms) => { sleeps.push(ms); },
    gapMs: () => 30_000,
    reconnectDelayMs: () => 5,
    ...extra,
  });
  await a.start();
  return { a, inbound, sleeps };
}

beforeEach(() => { h.handlers = {}; h.existing = true; h.sent = []; vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });

describe('normalisation', () => {
  it('maps phones to JIDs and back', () => {
    expect(phoneToJid('+91 98765 43210')).toBe('919876543210@s.whatsapp.net');
    expect(phoneToJid('9876543210')).toBe('919876543210@s.whatsapp.net');
    expect(phoneToJid('abc')).toBeNull();
    expect(jidToPhone('919876543210:12@s.whatsapp.net')).toBe('+919876543210');
    expect(jidToPhone('123-456@g.us')).toBeNull();
  });
});

describe('send path', () => {
  it('uses BAILEYS_AUTH_DIR and sends plain text once open', async () => {
    const { a } = await mk();
    expect(a.status()).toBe('connecting');
    update({ connection: 'open' });
    expect(a.status()).toBe('open');
    expect(h.authDir).toBe('/tmp/x-auth');
    const r = await a.send(lead('+919876543210'), { body: 'hi' });
    expect(r).toEqual({ ok: true, externalId: 'MSG1' });
    expect(h.sent[0]).toEqual({ jid: '919876543210@s.whatsapp.net', c: { text: 'hi' } });
  });

  it('fails when the lead has no phone or the session is not open', async () => {
    const { a } = await mk();
    expect((await a.send(lead('+919876543210'), { body: 'x' })).error).toBe('whatsapp session unavailable');
    update({ connection: 'open' });
    expect((await a.send(lead(null), { body: 'x' })).ok).toBe(false);
  });

  it('returns ok:false when the number is not on WhatsApp and does not send', async () => {
    const { a } = await mk();
    update({ connection: 'open' });
    h.existing = false;
    const r = await a.send(lead('+919876543210'), { body: 'hi' });
    expect(r).toEqual({ ok: false, error: 'number is not on WhatsApp' });
    expect(h.sent).toHaveLength(0);
  });

  it('serialises sends through one queue with a gap between them', async () => {
    const order: string[] = [];
    const { a, sleeps } = await mk({ sleep: async (ms: number) => { order.push('sleep'); sleeps.push(ms); } });
    const sleeps2: number[] = sleeps;
    update({ connection: 'open' });
    const rs = await Promise.all([
      a.send(lead('+919876543210'), { body: '1' }),
      a.send(lead('+919876543211'), { body: '2' }),
      a.send(lead('+919876543212'), { body: '3' }),
    ]);
    expect(rs.every((r) => r.ok)).toBe(true);
    expect(h.sent.map((s: any) => s.c.text)).toEqual(['1', '2', '3']);
    expect(sleeps2).toHaveLength(2); // none before the first send
    expect(sleeps2.every((ms) => ms > 0 && ms <= 30_000)).toBe(true);
  });
});

describe('session loss', () => {
  it('logged_out: sets status, never reconnects, sends fail', async () => {
    const { a } = await mk();
    update({ connection: 'open' });
    update({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });
    expect(a.status()).toBe('logged_out');
    await new Promise((r) => setTimeout(r, 30));
    expect(a.status()).toBe('logged_out');
    expect(await a.send(lead('+919876543210'), { body: 'x' })).toEqual({ ok: false, error: 'whatsapp session unavailable' });
    expect(h.sent).toHaveLength(0);
  });

  it('403 is treated as a restriction: no retry, sends fail', async () => {
    const { a } = await mk();
    update({ connection: 'open' });
    update({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 403 } } } });
    await new Promise((r) => setTimeout(r, 30));
    expect(a.status()).toBe('closed');
    expect((await a.send(lead('+919876543210'), { body: 'x' })).error).toBe('whatsapp session unavailable');
  });

  it('transient disconnects reconnect with backoff', async () => {
    const connect = vi.fn();
    const { a } = await mk();
    update({ connection: 'open' });
    const first = h.sock;
    update({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 408 } } } });
    expect(a.status()).toBe('connecting');
    await new Promise((r) => setTimeout(r, 40));
    expect(h.sock).not.toBe(first); // a new socket was created
    update({ connection: 'open' });
    expect(a.status()).toBe('open');
    void connect;
  });
});

describe('inbound filtering', () => {
  it('forwards individual text chats as E.164 and ignores groups, status, own, non-text, non-notify', async () => {
    const { inbound } = await mk();
    upsert({ remoteJid: '919876543210@s.whatsapp.net', fromMe: false }, { conversation: ' hello ' });
    upsert({ remoteJid: '919876543211@s.whatsapp.net', fromMe: false }, { extendedTextMessage: { text: 'ext' } });
    upsert({ remoteJid: '1203-1@g.us', participant: '91@s.whatsapp.net', fromMe: false }, { conversation: 'group' });
    upsert({ remoteJid: 'status@broadcast', fromMe: false }, { conversation: 'status' });
    upsert({ remoteJid: '919876543212@s.whatsapp.net', fromMe: true }, { conversation: 'mine' });
    upsert({ remoteJid: '919876543213@s.whatsapp.net', fromMe: false }, { imageMessage: {} });
    upsert({ remoteJid: '919876543214@s.whatsapp.net', fromMe: false }, { conversation: 'old' }, 'append');
    upsert({ remoteJid: '999@lid', remoteJidAlt: '919876543215@s.whatsapp.net', fromMe: false }, { conversation: 'lid' });
    upsert({ remoteJid: '888@lid', fromMe: false }, { conversation: 'unknown lid' });
    await tick(); await tick();
    expect(inbound).toEqual([
      { phone: '+919876543210', text: 'hello' },
      { phone: '+919876543211', text: 'ext' },
      { phone: '+919876543215', text: 'lid' },
    ]);
  });
});
