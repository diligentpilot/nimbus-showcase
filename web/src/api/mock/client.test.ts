import { describe, expect, it } from 'vitest';
import { createMockClient } from './client';

const mk = () => createMockClient({ latencyMs: 0, persist: false, now: Date.UTC(2026, 10, 25, 5, 0), chunkDelayMs: 0 });

describe('mock api client', () => {
  it('seeds a realistic workspace', async () => {
    const api = mk();
    expect((await api.contacts.list()).length).toBe(40);
    expect((await api.agents.list()).map((a) => a.template)).toEqual(['lead_outreach', 'follow_up', 'reminders']);
    const threads = await api.inbox.list();
    expect(new Set(threads.map((t) => t.channel))).toEqual(new Set(['whatsapp', 'email', 'call']));
    expect((await api.approvals.list('pending')).length).toBe(4);
    const c = (await api.contacts.list())[0]!;
    expect(c.source).toBeTruthy();
    expect(c.addedAt).toMatch(/^\d{4}-/);
  });
  it('keeps workspaces isolated and notifies on switch', async () => {
    const api = mk();
    let n = 0;
    api.session.subscribe(() => n++);
    const first = (await api.contacts.list()).length;
    await api.workspaces.switchTo('ws_verma');
    expect(n).toBe(1);
    expect(api.session.getWorkspaceId()).toBe('ws_verma');
    expect((await api.contacts.list()).length).toBe(14);
    expect(first).toBe(40);
    await expect(api.workspaces.switchTo('nope')).rejects.toThrow();
  });
  it('decides approvals once and updates the feed', async () => {
    const api = mk();
    const [a] = await api.approvals.list('pending');
    const done = await api.approvals.decide(a!.id, 'approve', 'Edited text');
    expect(done.status).toBe('approved');
    expect(done.body).toBe('Edited text');
    expect((await api.approvals.list('pending')).length).toBe(3);
    expect((await api.approvals.decide(a!.id, 'deny')).status).toBe('approved'); // already decided: unchanged
    expect((await api.home.feed()).find((f) => f.approvalId === a!.id)?.status).toBe('done');
  });
  it('filters contacts and creates agents from a template', async () => {
    const api = mk();
    expect((await api.contacts.list({ search: 'zzzz' })).length).toBe(0);
    expect((await api.contacts.list({ status: 'opted_out' })).every((c) => c.status === 'opted_out')).toBe(true);
    const tpl = (await api.agents.templates())[0]!;
    const agent = await api.agents.create({ name: tpl.name, template: tpl.id });
    expect(agent.status).toBe('draft');
    expect(agent.steps.length).toBe(tpl.defaultSteps.length);
    expect((await api.agents.list()).length).toBe(4);
  });
  it('take over and hand back', async () => {
    const api = mk();
    const t = (await api.inbox.list()).find((x) => x.handler === 'ai')!;
    expect((await api.inbox.setHandler(t.id, 'owner')).handler).toBe('owner');
    expect((await api.inbox.setHandler(t.id, 'ai')).handler).toBe('ai');
  });
  it('parses a CSV preview', async () => {
    const api = mk();
    const r = await api.chat.parseCsv('x.csv', 'name,phone\nA,1\nB,2\nC,3');
    expect(r).toEqual({ columns: ['name', 'phone'], rows: [['A', '1'], ['B', '2'], ['C', '3']], total: 3 });
  });
  it('contains no non-English copy in seeded text', async () => {
    const api = mk();
    const text = JSON.stringify([await api.home.feed(), await api.approvals.list('all'), await api.inbox.list()]);
    expect(text).not.toMatch(/\b(namaste|kripya|dhanyavaad|bhaiya|ji haan|shukriya)\b/i);
    expect(text).not.toMatch(/[ऀ-ॿ]/);
  });
});

describe('memory', () => {
  it('lists what Nimbus remembers and forgets an item for good', async () => {
    const api = mk();
    const before = await api.memory.list();
    expect(before.map((m) => m.group)).toEqual(['business', 'preferences', 'preferences', 'people', 'people']);
    await api.memory.forget(before[1]!.id);
    const after = await api.memory.list();
    expect(after).toHaveLength(before.length - 1);
    expect(after.some((m) => m.id === before[1]!.id)).toBe(false);
  });
  it('keeps memory per workspace', async () => {
    const api = mk();
    const main = (await api.memory.list()).length;
    await api.workspaces.switchTo('ws_verma');
    expect((await api.memory.list()).length).toBe(2);
    await api.memory.forget((await api.memory.list())[0]!.id);
    await api.workspaces.switchTo('ws_sharma');
    expect((await api.memory.list()).length).toBe(main);
  });
  it('has a collapsed "Yesterday" summary', async () => {
    const s = await mk().home.yesterday();
    expect(s).toMatchObject({ label: 'Yesterday', headline: '14 calls went out, 3 replied, 1 meeting booked' });
  });
});

describe('mock auth and channels', () => {
  const mk = () => createMockClient({ latencyMs: 0, persist: false, now: Date.now() });
  it('sign out and in flips the session flag', async () => {
    const api = mk();
    expect(await api.session.current()).not.toBeNull();
    await api.session.logout();
    expect(await api.session.current()).toBeNull();
    await api.session.login('a@b.co', 'x');
    expect(await api.session.current()).not.toBeNull();
  });
  it('rejects bad invites and expired resets', async () => {
    const api = mk();
    await expect(api.session.invite('expired')).rejects.toThrow(/no longer valid/);
    await expect(api.session.invite('abc')).resolves.toMatchObject({ workspaceName: 'Sharma Cooling' });
    await expect(api.session.reset('expired', 'longenough1')).rejects.toThrow(/expired/);
  });
  it('WhatsApp pairing moves through waiting to connected and keeps settings in sync', async () => {
    const api = mk();
    expect((await api.channels.get()).whatsapp.status).toBe('connected');
    await api.channels.disconnect('whatsapp');
    expect((await api.settings.get()).channels.whatsapp.connected).toBe(false);
    expect((await api.channels.startWhatsappPairing()).whatsapp.status).toBe('waiting');
    expect((await api.channels.confirmWhatsappPairing()).whatsapp.status).toBe('connected');
    expect((await api.settings.get()).channels.whatsapp.connected).toBe(true);
  });
  it('email never returns the secret and test sends are recorded', async () => {
    const api = mk();
    const s = await api.channels.saveEmail({ provider: 'smtp', host: 'smtp.example.com', port: '587', username: 'u', secret: 'super-secret-value', fromName: 'S', fromEmail: 'a@b.co' });
    expect(JSON.stringify(s)).not.toContain('super-secret-value');
    expect(s.email).toMatchObject({ connected: true, secretSaved: true });
    await expect(api.channels.sendTestEmail('nope')).rejects.toThrow();
    await expect(api.channels.sendTestEmail('me@example.com')).resolves.toEqual({ recorded: true });
  });
  it('new workspaces start with no channels connected', async () => {
    const api = mk();
    const w = await api.workspaces.create('Lotus');
    await api.workspaces.switchTo(w.id);
    const c = await api.channels.get();
    expect(c.whatsapp.status).toBe('not_connected'); expect(c.email.connected).toBe(false); expect(c.voice.managed).toBe(true);
  });
  it('imports people like the real route: created, duplicates, invalid rows', async () => {
    const api = mk();
    const before = (await api.contacts.list()).length;
    const csv = 'name,phone,email\nA One,9876500011,a1@mock.example\nA One Again,,A1@mock.example\nBad,12,nope';
    const r = await api.contacts.import({ csv, consent: 'cold' });
    expect(r).toMatchObject({ created: 1, duplicates: 1, skipped: 0, invalidCount: 1, consent: 'cold', invalid: [{ row: 4, reason: 'No valid email or phone number' }] });
    expect((await api.contacts.list()).length).toBe(before + 1);
    expect((await api.contacts.import({ csv, consent: 'cold' })).created).toBe(0);
  });
  it('joinWithInvite signs in to the invited workspace', async () => {
    const api = mk();
    expect((await api.session.joinWithInvite('abc')).workspaceId).toBeTruthy();
    await expect(api.session.joinWithInvite('expired')).rejects.toThrow(/no longer valid/);
    expect(api.session.suggestedBusinessName()).toBe('');
  });
});
