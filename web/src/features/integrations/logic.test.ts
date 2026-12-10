import { describe, expect, it } from 'vitest';
import type { ChannelsState } from '@/api/types';
import { capacityNote, checkFromEmail, checkPhoneNumberId, checkToken, emailErrors, qrCells, tileFacts } from './logic';

const base = (): ChannelsState => ({
  whatsapp: { status: 'not_connected', mode: null, webhookUrl: 'https://app.example.com/w' },
  email: { connected: false, provider: 'resend' },
  voice: { managed: true, status: 'Good', number: '+91 80 4000 1234', callsToday: 31 },
});

describe('integrations logic', () => {
  it('derives tiles for each status', () => {
    const c = base();
    expect(tileFacts(c).map((t) => [t.id, t.chip, t.action])).toEqual([['whatsapp', 'Not connected', 'Connect'], ['email', 'Not connected', 'Connect'], ['voice', 'Managed by us', 'View details']]);
    c.whatsapp.status = 'waiting';
    expect(tileFacts(c)[0]).toMatchObject({ chip: 'Waiting for scan', action: 'Finish connecting' });
    c.whatsapp = { ...c.whatsapp, status: 'connected', number: '+91 98100 00104' }; c.email = { connected: true, provider: 'resend', fromEmail: 'hello@sharmacooling.example' };
    const t = tileFacts(c);
    expect(t[0]!).toMatchObject({ chip: 'Connected', action: 'Manage', tone: 'ok' });
    expect(t[1]!.facts[0]).toEqual(['From', 'hello@sharmacooling.example']);
  });
  it('unit 7.1: voice tile is truthful about a voice agent our team set up', () => {
    const c = base();
    const voice = (v: Partial<ChannelsState['voice']>) => { c.voice = { managed: true, status: 'Test mode', number: null, callsToday: 0, ...v }; return tileFacts(c)[2]!; };
    expect(voice({ state: 'none' })).toMatchObject({ chip: 'Managed by us', action: 'Ask our team', blurb: expect.stringMatching(/Not set up yet\. Our team will enable it/) });
    expect(voice({ state: 'incomplete', profile: { name: 'Hindi reminder', numberMasked: '+91••••3210' } })).toMatchObject({ chip: 'Almost ready', action: 'Ask our team' });
    const ready = voice({ state: 'ready', status: 'Good', profile: { name: 'Hindi reminder', numberMasked: '+91••••3210' }, callsToday: 4, lastCall: '2026-11-26T05:30:00.000Z', lastFailure: { at: '2026-11-26T05:00:00.000Z', reason: 'A call could not connect' } });
    expect(ready).toMatchObject({ chip: 'Connected', tone: 'ok', blurb: 'Connected: Hindi reminder · +91••••3210', action: 'View details' });
    expect(ready.facts.map((f) => f[0])).toEqual(['Calls today', 'Last call', 'Last problem']);
    expect(ready.facts[2]![1]).toMatch(/A call could not connect/);
    expect(voice({ state: 'ready', status: 'Good', profile: { name: 'A', numberMasked: '+91••••1' }, lastFailure: null }).facts[2]).toEqual(['Last problem', 'None']);
  });
  it('validates WhatsApp API fields', () => {
    expect(checkPhoneNumberId('')).not.toBe('');
    expect(checkPhoneNumberId('abc')).toMatch(/digits/);
    expect(checkPhoneNumberId('109876543210987')).toBe('');
    expect(checkToken('')).not.toBe('');
    expect(checkToken('', true)).toBe('');
    expect(checkToken('short')).toMatch(/too short/);
    expect(checkToken('x'.repeat(24))).toBe('');
  });
  it('validates email settings, SMTP fields only when needed', () => {
    const ok = { provider: 'resend' as const, secret: 'key', fromName: 'Sharma Cooling', fromEmail: 'hello@sharmacooling.example' };
    expect(emailErrors(ok)).toEqual({});
    expect(Object.keys(emailErrors({ provider: 'smtp', fromName: '', fromEmail: 'nope' }))).toEqual(['host', 'port', 'username', 'secret', 'fromName', 'fromEmail']);
    expect(emailErrors({ ...ok, secret: '' }, true)).toEqual({});
    expect(emailErrors({ ...ok, replyTo: 'x' }).replyTo).toBeDefined();
    // EmailingAgents: only the organization key (used once) and an optional inbox name
    const ea = { provider: 'emailingagents' as const, fromName: '', fromEmail: '' };
    expect(emailErrors({ ...ea, secret: 'am_abc123' })).toEqual({});
    expect(emailErrors({ ...ea, secret: '' }).secret).toBeDefined();
    expect(emailErrors({ ...ea, secret: 'nope' }).secret).toMatch(/am_/);
    expect(emailErrors({ ...ea, secret: 'am_abc123', inboxName: 'bad name!' }).inboxName).toBeDefined();
    expect(emailErrors({ ...ea, secret: 'am_abc123', inboxName: 'hello.sales' })).toEqual({});
    expect(checkFromEmail('a@b.co')).toBe('');

    // Google & Zoho
    const g = { provider: 'google' as const, fromName: 'Sharma', fromEmail: 'owner@acme.com', secret: 'abcd efgh ijkl mnop' };
    expect(emailErrors(g)).toEqual({});
    expect(emailErrors({ ...g, secret: '' }).secret).toMatch(/app password/i);
    expect(emailErrors({ ...g, secret: '' }, true)).toEqual({});
    expect(emailErrors({ ...g, fromName: '' }).fromName).toBeDefined();
    expect(emailErrors({ ...g, fromEmail: 'bad' }).fromEmail).toBeDefined();
  });
  it('draws a 21x21 pattern with finder corners', () => {
    const q = qrCells();
    expect(q).toHaveLength(441);
    expect(q[0]).toBe(true); expect(q[1 * 21 + 1]).toBe(false); expect(q[3 * 21 + 3]).toBe(true);
  });
});

describe('how many more the number can safely send today', () => {
  it('shows "Your number can send up to N more today" on a connected WhatsApp tile, and nothing when it is not connected or unknown', () => {
    const c = base(); c.whatsapp = { status: 'connected', mode: 'qr', webhookUrl: 'x', safeToday: { cap: 20, sent: 6, remaining: 14 } };
    expect(tileFacts(c)[0]!.note).toBe('Your number can send up to 14 more today.');
    expect(tileFacts(base())[0]!.note).toBeUndefined();
    c.whatsapp.safeToday = undefined; expect(tileFacts(c)[0]!.note).toBeUndefined();
  });
  it('with safeguards off, states what went out and the typical safe level, never a limit', () => {
    const c = base(); c.whatsapp = { status: 'connected', mode: 'qr', webhookUrl: 'x', safeToday: { cap: 20, sent: 6, remaining: 14, informational: true } };
    expect(tileFacts(c)[0]!.note).toBe('Sent today 6. A typical safe level for your number is about 20; nothing is held back.');
    expect(capacityNote({ cap: 5, sent: 9, remaining: 0, informational: true }, 'inbox')).toBe('Sent today 9. A typical safe level for your inbox is about 5; nothing is held back.');
    expect(capacityNote({ cap: null, sent: 3, remaining: null, informational: true }, 'inbox')).toBeNull();
    expect(capacityNote({ cap: 5, sent: 1, remaining: 0, informational: true, pausedReason: 'WhatsApp is paused for a while after repeated send errors' }, 'number')).toBe('WhatsApp is paused for a while after repeated send errors.');
  });
  it('says plainly when the limit is used up or WhatsApp is paused', () => {
    expect(capacityNote({ cap: 5, sent: 5, remaining: 0 }, 'number')).toMatch(/reached today's safe limit/);
    expect(capacityNote({ cap: 5, sent: 0, remaining: 0, pausedReason: 'WhatsApp is paused for a while after repeated send errors' }, 'number')).toBe('WhatsApp is paused for a while after repeated send errors.');
    expect(capacityNote({ cap: null, sent: 0, remaining: null }, 'inbox')).toBeNull();
  });
});
