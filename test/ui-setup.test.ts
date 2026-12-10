import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { serveUi } from '../src/ops/ui-static.js';

const ROOT = join(import.meta.dirname, '..');
const mod = (f: string) => import(pathToFileURL(join(ROOT, 'ui', f)).href) as Promise<any>;
const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>';

// ---------- a very small fake DOM, enough for the UI helpers (no jsdom in this project) ----------
class FNode { childNodes: any[] = []; parentNode: any = null; get firstChild() { return this.childNodes[0] ?? null; }
  removeChild(c: any) { this.childNodes = this.childNodes.filter((x) => x !== c); c.parentNode = null; return c; }
  append(...k: any[]) { for (const c of k) { const n = c instanceof FNode ? c : new FText(String(c)); n.parentNode = this; this.childNodes.push(n); } }
  remove() { this.parentNode?.removeChild(this); } }
class FText extends FNode { constructor(public data: string) { super(); } get textContent() { return this.data; } }
class FEl extends FNode {
  attrs = new Map<string, string>(); listeners: Record<string, Function[]> = {}; className = ''; value = ''; checked = false;
  constructor(public tagName: string) { super(); }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); if (k === 'checked') this.checked = true; if (k === 'value') this.value = String(v); }
  getAttribute(k: string) { return this.attrs.has(k) ? this.attrs.get(k)! : null; }
  removeAttribute(k: string) { this.attrs.delete(k); }
  get hidden() { return this.attrs.has('hidden'); } set hidden(v: boolean) { if (v) this.attrs.set('hidden', ''); else this.attrs.delete('hidden'); }
  get disabled() { return this.attrs.has('disabled'); } set disabled(v: boolean) { if (v) this.attrs.set('disabled', ''); else this.attrs.delete('disabled'); }
  get textContent(): string { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v: string) { this.childNodes = []; if (v) this.append(String(v)); }
  get style() { return (this._style ??= {}); } _style: any;
  addEventListener(t: string, f: Function) { (this.listeners[t] ??= []).push(f); }
  focus() {} showModal() {} close() {} querySelector() { return null; } scrollTo() {}
}
const fire = async (el: FEl, type: string, extra: any = {}) => { for (const f of el.listeners[type] ?? []) await f({ target: el, preventDefault() {}, ...extra }); };
const all = (n: any, out: FEl[] = []): FEl[] => { for (const c of n.childNodes) if (c instanceof FEl) { out.push(c); all(c, out); } return out; };
const find = (root: any, p: (e: FEl) => boolean) => all(root).find(p);
const byId = (root: any, id: string) => find(root, (e) => e.attrs.get('id') === id) as FEl;
const btn = (root: any, text: string) => find(root, (e) => e.tagName === 'button' && e.textContent.trim() === text) as FEl;
const dump = (n: any): string => (n instanceof FEl ? [...n.attrs.entries()].map(([k, v]) => `${k}=${v}`).join(' ') + ' ' + (n.value ?? '') + ' ' : n instanceof FText ? n.data : '') + n.childNodes.map(dump).join(' ');
const until = async (f: () => any, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return; await new Promise((r) => setTimeout(r, 5)); } throw new Error('timeout waiting'); };

const doc: any = {
  body: new FEl('body'), hidden: false, title: '',
  createElement: (t: string) => new FEl(t), createElementNS: (_n: string, t: string) => new FEl(t), createTextNode: (s: string) => new FText(s),
  getElementById: (id: string) => byId(doc.body, id) ?? null,
};
const winListeners: Record<string, Function[]> = {};
const store = new Map<string, string>();
Object.assign(globalThis, {
  Node: FNode, document: doc, location: { origin: 'http://app.test', hash: '' },
  window: { addEventListener: (t: string, f: Function) => (winListeners[t] ??= []).push(f), removeEventListener: (t: string, f: Function) => { winListeners[t] = (winListeners[t] ?? []).filter((x) => x !== f); } },
  sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
});
Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async () => {} } }, configurable: true });

// ---------- a fake of the settings API ----------
function fixture() {
  const fld = (key: string, label: string, type: string, extra: any = {}) => ({ key, label, help: `${label} help`, type, value: null, isSet: false, source: 'unset', ...extra });
  return {
    editable: true, secretsEditable: true, publicUrlSuggestion: 'https://suggested.example.com',
    groups: [
      { id: 'business', title: 'Your business', fields: [fld('COMPANY_NAME', 'Company name', 'text', { value: 'Acme', isSet: true, source: 'saved' }), fld('SENDER_NAME', 'Sender name', 'text', { value: evil, isSet: true, source: 'server' }), fld('FOUNDER_NAME', 'Founder name', 'text')] },
      { id: 'email', title: 'Email', fields: [
        fld('EMAIL_PROVIDER', 'Email provider', 'select', { value: 'resend', source: 'default', options: [{ value: 'emailingagents', label: 'emailingagents' }, { value: 'resend', label: 'Resend' }] }),
        fld('PUBLIC_URL', 'Public address', 'url'), fld('EMAIL_DAILY_CAP', 'Emails per day', 'number', { min: 0, max: 1000 }),
        fld('RESEND_API_KEY', 'Resend API key', 'secret', { isSet: true, source: 'saved' }), fld('EA_API_KEY', 'emailingagents key', 'secret')] },
      { id: 'whatsapp', title: 'WhatsApp', fields: [fld('WHATSAPP_MODE', 'WhatsApp connection', 'select', { value: 'baileys', source: 'saved', options: [{ value: 'off', label: 'Off' }, { value: 'baileys', label: 'Linked phone' }, { value: 'cloud', label: 'Official' }] }), fld('WHATSAPP_WARMUP_START', 'Number first used on', 'date'), fld('WHATSAPP_TOKEN', 'WhatsApp access token', 'secret')] },
      { id: 'calls', title: 'Calls', fields: [fld('VOICE_PROVIDER', 'Calling provider', 'select', { value: 'sarvam', source: 'saved', options: [{ value: 'sarvam', label: 'Sarvam' }, { value: 'bolna', label: 'Bolna' }] }), fld('SARVAM_API_KEY', 'Sarvam API key', 'secret'), fld('BOLNA_API_KEY', 'Bolna API key', 'secret'), fld('SARVAM_WEBHOOK_URL', 'Sarvam webhook address', 'readonly', { value: 'https://x.example/webhooks/sarvam?secret=abc', isSet: true })] },
      { id: 'safety', title: 'Safety', fields: [fld('APPROVAL_MODE', 'Approval', 'select', { value: 'all', source: 'default', options: [{ value: 'all', label: 'a' }, { value: 'calls_only', label: 'b' }, { value: 'off', label: 'c' }] }), fld('ALLOW_COLD_WHATSAPP', 'WhatsApp to cold lists', 'bool', { value: false, source: 'default', confirm: { token: 'cold-wa', message: 'Cold WhatsApp gets numbers banned.' } }), fld('NOTES', 'Notes', 'longtext')] },
      { id: 'leads', title: 'Leads', fields: [fld('LEADS_WEBHOOK_SECRET', 'Lead form secret', 'secret', { generated: true })] },
    ],
  };
}
const setupFixture = () => ({ progress: { done: 1, total: 4 }, publicUrl: '', testMode: true, webhooks: [{ label: 'Lead form', path: '/webhooks/leads' }],
  steps: [{ id: 'business', title: 'Your business', done: true, summary: 'Acme', details: [], problems: [] }, { id: 'email', title: 'Email', done: false, summary: 'Test mode', details: [], problems: [] },
    { id: 'whatsapp', title: 'WhatsApp', done: false, summary: 'x', details: [], problems: [], pairing: true }, { id: 'calls', title: 'Calls', done: false, summary: 'y', details: [], problems: [] }] });

let server: http.Server; let base = ''; let settings: any; let log: { method: string; url: string; body: any }[];
let putHandler: (b: any) => { status: number; json: any };
beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    log.push({ method: req.method!, url: req.url!, body });
    const send = (status: number, json: any) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
    const u = req.url!;
    if (u === '/admin/settings' && req.method === 'GET') return send(200, settings);
    if (u === '/admin/settings' && req.method === 'PUT') { const r = putHandler(body); return send(r.status, r.json); }
    if (u === '/admin/setup') return send(200, setupFixture());
    if (u === '/admin/playbook') return send(200, { text: 'Our playbook', source: 'saved', versions: [{ id: 'v1', at: '2026-01-01T00:00:00Z', preview: 'old' }] });
    if (u === '/admin/status') return send(200, { dryRun: { email: true, whatsapp: true, voice: true } });
    if (u === '/admin/whatsapp/status') return send(200, { state: 'connecting', health: { dailyCap: 5, sentLast24h: 1, gate: { ok: true } } });
    if (u === '/admin/whatsapp/qr') return send(200, { qr: false });
    if (u === '/admin/settings/email/connect') return send(200, { ok: false, steps: [{ name: 'Create inbox', status: 'failed', detail: 'The key was rejected.' }], email: { live: false } });
    return send(404, { error: 'nope' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  const real = globalThis.fetch;
  (globalThis as any).fetch = (p: any, init: any) => (typeof p === 'string' && p.startsWith('/') ? real(base + p, init) : real(p, init));
});
afterAll(async () => { await new Promise((r) => server.close(r)); });
beforeEach(() => { settings = fixture(); log = []; doc.body = new FEl('body'); putHandler = () => ({ status: 200, json: { ok: true, changed: [], applied: {} } }); store.clear(); });

const lib: any = await mod('setup-lib.js');
const dom: any = await mod('dom.js');

async function mountPage(openSteps: string[] = []) {
  store.set('setup_open', JSON.stringify(openSteps));
  const page = (await mod('setup.js')).setupPage;
  const content = new FEl('div');
  doc.body.append(content);
  await page(content, {}, () => {}, () => {});
  return content;
}

describe('pure helpers', () => {
  it('labels where a value comes from', () => {
    expect(lib.sourceLabel('saved')).toBe('Saved here');
    expect(lib.sourceLabel('server')).toBe('Set in the server file');
    expect(lib.sourceLabel('default')).toBe('Default');
    expect(lib.sourceLabel('unset')).toBe('');
  });
  it('FormModel only sends what changed; a secret appears only when typed; clear sends null', () => {
    const m = new lib.FormModel(settings.groups[1].fields);
    expect(m.isDirty()).toBe(false);
    m.set('EMAIL_DAILY_CAP', '90');
    m.set('PUBLIC_URL', '');
    m.set('RESEND_API_KEY', '');
    expect(m.values()).toEqual({ EMAIL_DAILY_CAP: 90 });
    m.set('RESEND_API_KEY', 're_secret');
    expect(m.values().RESEND_API_KEY).toBe('re_secret');
    m.clearSecret('RESEND_API_KEY');
    expect(m.values().RESEND_API_KEY).toBeNull();
    m.undo('RESEND_API_KEY');
    expect('RESEND_API_KEY' in m.values()).toBe(false);
    const b = new lib.FormModel(settings.groups[4].fields);
    b.set('ALLOW_COLD_WHATSAPP', true);
    expect(b.values()).toEqual({ ALLOW_COLD_WHATSAPP: true });
    b.set('ALLOW_COLD_WHATSAPP', false);
    expect(b.isDirty()).toBe(false);
  });
  it('risky changes need their token, once per token, and the payload carries it', () => {
    const m = new lib.FormModel(settings.groups[4].fields);
    m.set('ALLOW_COLD_WHATSAPP', true);
    const p = m.pendingConfirms();
    expect(p).toEqual([{ token: 'cold-wa', message: 'Cold WhatsApp gets numbers banned.', key: 'ALLOW_COLD_WHATSAPP' }]);
    expect(lib.savePayload(m, ['cold-wa'])).toEqual({ values: { ALLOW_COLD_WHATSAPP: true }, confirm: ['cold-wa'] });
    expect(lib.savePayload(m, [])).toEqual({ values: { ALLOW_COLD_WHATSAPP: true } });
  });
  it('maps validation errors to fields and keeps the rest', () => {
    const r = lib.mapErrors([{ key: 'COMPANY_NAME', message: 'Too long.' }, { key: 'NOPE', message: 'Odd.' }, { message: 'General.' }], ['COMPANY_NAME']);
    expect(r.byKey).toEqual({ COMPANY_NAME: 'Too long.' });
    expect(r.other).toEqual(['Odd.', 'General.']);
  });
  it('applied lines say what is live', () => {
    const l = lib.appliedLines({ email: { live: true, detail: 'Sending from a@b.c' }, calls: { live: false, detail: '' } }, ['email']);
    expect(l).toEqual([{ key: 'email', live: true, text: 'Email: live now. Sending from a@b.c' }]);
  });
  it('shows emailingagents connect steps, including a failure with what to do next', () => {
    const v = lib.connectView({ ok: false, steps: [{ name: 'Check key', status: 'done', detail: 'ok' }, { name: 'Create inbox', status: 'failed', detail: 'Rejected' }], email: { live: false } });
    expect(v.ok).toBe(false);
    expect(v.steps.map((s: any) => s.word)).toEqual(['Done', 'Failed']);
    expect(v.headline).toContain('Create inbox');
    expect(v.next).toContain('press Connect again');
    const good = lib.connectView({ ok: true, steps: [{ name: 'a', status: 'skipped', detail: '' }], email: { live: true, address: 'hi@x.in' } });
    expect(good.headline).toBe('Email is connected as hi@x.in.');
    expect(lib.connectProblem({ adminKey: '', brand: 'x' })).toMatch(/admin key/);
    expect(lib.connectProblem({ adminKey: 'k', brand: 'x', publicUrl: 'ftp://x' })).toMatch(/https/);
    expect(lib.connectBody({ adminKey: ' k ', brand: ' B ', username: '', publicUrl: 'https://a.b/' })).toEqual({ adminKey: 'k', brand: 'B', publicUrl: 'https://a.b' });
  });
  it('splits fields by mode and keeps unknown keys visible', () => {
    const calls = settings.groups[3].fields;
    const s = lib.partitionFields('calls', calls, 'sarvam');
    expect(s.main.map((f: any) => f.key)).toEqual(['SARVAM_API_KEY', 'SARVAM_WEBHOOK_URL']);
    expect(lib.partitionFields('calls', calls, 'bolna').main.map((f: any) => f.key)).toEqual(['BOLNA_API_KEY']);
    const extra = [...calls, { key: 'NEW_THING', type: 'text', label: 'New' }];
    expect(lib.partitionFields('calls', extra, 'bolna').main.map((f: any) => f.key)).toContain('NEW_THING');
    expect(lib.partitionFields('whatsapp', settings.groups[2].fields, 'off').main).toEqual([]);
    expect(lib.partitionFields('whatsapp', settings.groups[2].fields, 'cloud').main.map((f: any) => f.key)).toEqual(['WHATSAPP_TOKEN']);
  });
  it('explains why editing is off', () => {
    expect(lib.disabledNotice({ editable: true })).toBeNull();
    const n = lib.disabledNotice({ editable: false, reason: 'No encryption key is set.' });
    expect(n.reason).toBe('No encryption key is set.');
    expect(n.how).toMatch(/technical person/);
  });
  it('WhatsApp status reads in plain words, paused with the reason', () => {
    const v = lib.waStatusView({ state: 'open', health: { dailyCap: 5, sentLast24h: 2, gate: { ok: false, reason: 'too many errors' } } });
    expect(v).toMatchObject({ connected: true, paused: true, pausedWhy: 'Too many errors.', limit: '2 of 5 messages used in the last 24 hours' });
  });
});

describe('QR polling', () => {
  function rig(statuses: any[], qrs: any[]) {
    const updates: any[] = []; let cb: any = null; let cleared = false; let i = 0;
    const p = lib.createQrPoller({ getStatus: async () => statuses[Math.min(i, statuses.length - 1)], getQr: async () => qrs[Math.min(i++, qrs.length - 1)], onUpdate: (u: any) => updates.push(u),
      setTimer: (f: any, ms: number) => { cb = { f, ms }; return 1; }, clearTimer: () => { cleared = true; cb = null; } });
    return { p, updates, tick: () => cb && cb.f(), get ms() { return cb?.ms; }, get cleared() { return cleared; } };
  }
  it('polls every 2.5 s, shows the code, and stops once connected', async () => {
    const r = rig([{ state: 'connecting' }, { state: 'connecting' }, { state: 'open' }], [{ qr: false }, { qr: true, svg: '<svg/>' }]);
    await r.p.start();
    expect(r.ms).toBe(2500);
    expect(r.updates[0].kind).toBe('connecting');
    await r.p.tick();
    expect(r.updates[1]).toMatchObject({ kind: 'qr', svg: '<svg/>' });
    await r.p.tick();
    expect(r.updates[2].kind).toBe('connected');
    expect(r.p.running).toBe(false);
    expect(r.cleared).toBe(true);
  });
  it('reports logged out and errors without crashing, and ignores answers after stop', async () => {
    const r = rig([{ state: 'logged_out' }], [{ qr: false }]);
    await r.p.start();
    expect(r.updates[0].kind).toBe('logged_out');
    let release: any; const slow = lib.createQrPoller({ getStatus: () => new Promise((res) => (release = res)), getQr: async () => ({ qr: false }), onUpdate: (u: any) => r.updates.push({ late: u }), setTimer: () => 1, clearTimer: () => {} });
    const t = slow.start(); slow.stop(); release({ state: 'open' }); await t;
    expect(r.updates.some((u: any) => u.late)).toBe(false);
    const bad = lib.createQrPoller({ getStatus: async () => { throw new Error('boom'); }, getQr: async () => ({}), onUpdate: (u: any) => r.updates.push(u), setTimer: () => 1, clearTimer: () => {} });
    await bad.start();
    expect(r.updates.at(-1).kind).toBe('error');
  });
  it('gives up after the tick limit', async () => {
    const out: any[] = [];
    const p = lib.createQrPoller({ maxTicks: 2, getStatus: async () => ({ state: 'closed' }), getQr: async () => ({ qr: false }), onUpdate: (u: any) => out.push(u.kind), setTimer: () => 1, clearTimer: () => {} });
    await p.start(); await p.tick(); await p.tick();
    expect(out).toEqual(['idle', 'idle', 'timeout']);
  });
});

describe('field rendering', () => {
  const f = (type: string, extra: any = {}) => ({ key: 'K_' + type, label: 'Label ' + type, help: 'Help ' + type, type, value: null, isSet: false, source: 'unset', ...extra });
  it('renders every type with a label tied to its control', async () => {
    const forms: any = await mod('setup-forms.js');
    for (const [type, tag] of [['text', 'input'], ['url', 'input'], ['number', 'input'], ['date', 'input'], ['longtext', 'textarea'], ['select', 'select'], ['bool', 'input'], ['secret', 'input'], ['readonly', 'input']] as const) {
      const field = f(type, type === 'select' ? { options: [{ value: 'a', label: 'A' }], value: 'a' } : type === 'readonly' ? { value: 'https://x' } : {});
      const v = forms.fieldView(field, new lib.FormModel([field]));
      const control = byId(v.el, 'f-K_' + type);
      expect(control?.tagName, type).toBe(tag);
      expect(find(v.el, (e) => e.tagName === 'label' && e.attrs.get('for') === 'f-K_' + type), type).toBeTruthy();
      if (type === 'number') { expect(control.getAttribute('type')).toBe('number'); }
    }
  });
  it('a saved secret shows Saved, Replace and Clear, never an input or a value', async () => {
    const forms: any = await mod('setup-forms.js');
    const field = f('secret', { isSet: true, source: 'saved' });
    const m = new lib.FormModel([field]);
    const v = forms.fieldView(field, m);
    expect(v.el.textContent).toContain('Saved');
    expect(btn(v.el, 'Replace')).toBeTruthy();
    expect(btn(v.el, 'Clear')).toBeTruthy();
    expect(byId(v.el, 'f-K_secret')).toBeUndefined();
    await fire(btn(v.el, 'Replace'), 'click');
    const input = byId(v.el, 'f-K_secret');
    expect(input.getAttribute('type')).toBe('password');
    expect(input.getAttribute('autocomplete')).toBe('off');
    expect(input.value).toBe('');
    input.value = 'topsecret'; await fire(input, 'input');
    expect(m.values().K_secret).toBe('topsecret');
  });
  it('Clear asks first, then marks the secret for removal and can be undone', async () => {
    const forms: any = await mod('setup-forms.js');
    const field = f('secret', { isSet: true, source: 'saved' });
    const m = new lib.FormModel([field]);
    const v = forms.fieldView(field, m);
    const done = fire(btn(v.el, 'Clear'), 'click');
    await until(() => btn(doc.body, 'Clear')); // the dialog's own Clear button
    expect(m.isDirty()).toBe(false);
    await fire(find(doc.body, (e) => e.tagName === 'button' && e.textContent === 'Clear' && e.className.includes('danger') && !e.attrs.has('aria-label'))!, 'click');
    await done;
    expect(m.values()).toEqual({ K_secret: null });
    expect(v.el.textContent).toContain('Will be removed');
    await fire(btn(v.el, 'Undo'), 'click');
    expect(m.isDirty()).toBe(false);
  });
  it('source labels show for ordinary fields; outside strings stay inert text', async () => {
    const forms: any = await mod('setup-forms.js');
    const field = f('text', { source: 'server', value: evil, label: evil, help: evil });
    const v = forms.fieldView(field, new lib.FormModel([field]));
    expect(v.el.textContent).toContain('Set in the server file');
    expect(v.el.textContent).toContain(evil);
    expect(all(v.el).some((e) => e.tagName === 'img' || e.tagName === 'script')).toBe(false);
  });
  it('disabled inputs when editing is off', async () => {
    const forms: any = await mod('setup-forms.js');
    const field = f('text');
    const v = forms.fieldView(field, new lib.FormModel([field]), { disabled: true });
    expect(byId(v.el, 'f-K_text').hasOwnProperty('x')).toBe(false);
    expect(byId(v.el, 'f-K_text').disabled).toBe(true);
  });
});

describe('the Setup page against a fake server', () => {
  it('lists six steps with a progress bar, and opens a step into a form', async () => {
    const c = await mountPage(['business']);
    expect(find(c, (e) => e.attrs.get('role') === 'progressbar')!.attrs.get('aria-valuenow')).toBe('25');
    expect(all(c).filter((e) => e.className === 'step').length).toBe(6);
    expect(byId(c, 'f-COMPANY_NAME').value).toBe('Acme');
    expect(c.textContent).toContain('Saved here');
    expect(c.textContent).not.toMatch(/null|undefined/);
    expect(byId(c, 'f-SENDER_NAME').value).toBe(evil); // inert: a value, not markup
    expect(all(c).some((e) => e.tagName === 'img' || e.tagName === 'script')).toBe(false);
    expect((byId(c, 'playbook') as FEl).value).toBe('Our playbook');
    expect(all(c).filter((e) => e.className.includes('primary')).length).toBe(1);
  });
  it('saves only the changed field, then rebuilds from the server', async () => {
    const c = await mountPage(['business']);
    const input = byId(c, 'f-FOUNDER_NAME'); input.value = 'Asha'; await fire(input, 'input');
    putHandler = (b) => { settings.groups[0].fields[2].value = b.values.FOUNDER_NAME; return { status: 200, json: { ok: true, changed: ['FOUNDER_NAME'], applied: {} } }; };
    await fire(find(c, (e) => e.tagName === 'form' && e.className === 'savebar')!, 'submit');
    await until(() => c.textContent.includes('Saved.'));
    expect(log.find((l) => l.method === 'PUT' && l.url === '/admin/settings')!.body).toEqual({ values: { FOUNDER_NAME: 'Asha' } });
    expect(byId(c, 'f-FOUNDER_NAME').value).toBe('Asha');
  });
  it('shows validation errors next to the field', async () => {
    const c = await mountPage(['business']);
    const input = byId(c, 'f-COMPANY_NAME'); input.value = 'x'.repeat(5); await fire(input, 'input');
    putHandler = () => ({ status: 400, json: { ok: false, errors: [{ key: 'COMPANY_NAME', message: 'Use fewer than 3 characters.' }] } });
    await fire(find(c, (e) => e.className === 'savebar')!, 'submit');
    await until(() => !byId(c, 'f-COMPANY_NAME-err').hidden);
    expect(byId(c, 'f-COMPANY_NAME-err').textContent).toBe('Use fewer than 3 characters.');
    expect(byId(c, 'f-COMPANY_NAME').attrs.get('aria-invalid')).toBe('true');
    expect(c.textContent).toContain('Some values need fixing');
  });
  it('a risky change asks first and sends the token in confirm[]', async () => {
    const c = await mountPage(['safety']);
    const cb = byId(c, 'f-ALLOW_COLD_WHATSAPP'); cb.checked = true; await fire(cb, 'change');
    putHandler = () => ({ status: 200, json: { ok: true, changed: ['ALLOW_COLD_WHATSAPP'], applied: { safety: { live: true, detail: 'Cold WhatsApp is on.' } } } });
    const sent = fire(find(c, (e) => e.className === 'savebar')!, 'submit');
    await until(() => btn(doc.body, 'Save anyway'));
    expect(doc.body.textContent).toContain('Cold WhatsApp gets numbers banned.');
    expect(log.some((l) => l.method === 'PUT')).toBe(false);
    await fire(btn(doc.body, 'Save anyway'), 'click');
    await sent;
    await until(() => c.textContent.includes('Safety rules: live now'));
    expect(log.find((l) => l.method === 'PUT')!.body).toEqual({ values: { ALLOW_COLD_WHATSAPP: true }, confirm: ['cold-wa'] });
  });
  it('a typed secret is sent once and is nowhere in the DOM afterwards', async () => {
    const c = await mountPage(['email']);
    await fire(btn(c, 'Replace'), 'click');
    const input = byId(c, 'f-RESEND_API_KEY'); input.value = 're_SUPER_SECRET_123'; await fire(input, 'input');
    putHandler = () => ({ status: 200, json: { ok: true, changed: ['RESEND_API_KEY'], applied: { email: { live: false, detail: 'Still in test mode.' } } } });
    await fire(find(c, (e) => e.className === 'savebar')!, 'submit');
    await until(() => c.textContent.includes('Saved.'));
    expect(log.find((l) => l.method === 'PUT')!.body.values.RESEND_API_KEY).toBe('re_SUPER_SECRET_123');
    expect(dump(doc.body)).not.toContain('re_SUPER_SECRET_123');
    expect(input.value).toBe('re_SUPER_SECRET_123'); // the old node is detached, not in the tree
    expect(all(doc.body).includes(input)).toBe(false);
  });
  it('the connect card shows failing steps in plain words and never keeps the admin key', async () => {
    const c = await mountPage(['email']);
    expect(byId(c, 'ea-url').value).toBe('https://suggested.example.com');
    byId(c, 'ea-key').value = 'am_ADMIN_KEY_999'; byId(c, 'ea-brand').value = 'Acme';
    await fire(find(c, (e) => e.className === 'connect-card')!, 'submit');
    await until(() => c.textContent.includes('Create inbox'));
    expect(log.find((l) => l.url === '/admin/settings/email/connect')!.body).toMatchObject({ adminKey: 'am_ADMIN_KEY_999', brand: 'Acme', publicUrl: 'https://suggested.example.com' });
    expect(c.textContent).toContain('The key was rejected.');
    expect(c.textContent).toContain('Failed');
    expect(c.textContent).toContain('press Connect again');
    expect(dump(doc.body)).not.toContain('am_ADMIN_KEY_999');
  });
  it('shows only the chosen call provider fields, with copy rows for derived values', async () => {
    const c = await mountPage(['calls']);
    expect(byId(c, 'f-SARVAM_API_KEY')).toBeTruthy();
    expect(byId(c, 'f-BOLNA_API_KEY')).toBeUndefined();
    expect(btn(c, 'Copy')).toBeTruthy();
    const bolna = find(c, (e) => e.tagName === 'input' && e.attrs.get('value') === 'bolna')!;
    bolna.checked = true; await fire(bolna, 'change');
    expect(byId(c, 'f-BOLNA_API_KEY')).toBeTruthy();
    expect(byId(c, 'f-SARVAM_API_KEY')).toBeUndefined();
    expect(c.textContent).toContain("I'll call this number once.");
    expect(btn(c, 'Send test call')).toBeTruthy();
  });
  it('when editing is off it says why and disables saving', async () => {
    settings.editable = false; settings.reason = 'No encryption key is set.';
    const c = await mountPage(['business']);
    expect(byId(c, 'edit-off').textContent).toContain('No encryption key is set.');
    expect(byId(c, 'f-COMPANY_NAME').disabled).toBe(true);
    expect(find(c, (e) => e.tagName === 'button' && e.textContent === 'Save')!.disabled).toBe(true);
  });
  it('shows a plain error if settings cannot load but keeps the checklist', async () => {
    settings = undefined as any;
    const orig = server.listeners('request')[0] as any;
    server.removeAllListeners('request');
    server.on('request', (req: any, res: any) => { if (req.url === '/admin/settings') { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not found"}'); } else orig(req, res); });
    try {
      const c = await mountPage(['business']);
      expect(c.textContent).toContain("Editing isn't available right now");
      expect(all(c).filter((e) => e.className === 'step').length).toBe(6);
    } finally { server.removeAllListeners('request'); server.on('request', orig); }
  });
  it('registers an unsaved-changes guard while edits exist', async () => {
    const core: any = await mod('core.js');
    const c = await mountPage(['business']);
    expect(core.hasUnsavedChanges()).toBe(false);
    const input = byId(c, 'f-FOUNDER_NAME'); input.value = 'X'; await fire(input, 'input');
    expect(core.hasUnsavedChanges()).toBe(true);
  });
});

describe('static assets and source rules', () => {
  const serve = (path: string) => { const r: any = { status: 0, headers: {} as any, writeHead(st: number, h: any) { this.status = st; this.headers = h; }, end() {} }; serveUi(path, 'GET', r); return r; };
  const files = readdirSync(join(ROOT, 'ui')).filter((f) => f.endsWith('.js'));
  it('serves every ui file, including the new ones, with CSP headers', async () => {
    expect(files).toEqual(expect.arrayContaining(['setup-lib.js', 'setup-forms.js']));
    for (const f of files) {
      const r = serve(`/legacy/${f}`);
      expect(r.status, f).toBe(200);
      expect(r.headers['content-security-policy']).toContain("script-src 'self'");
      expect(r.headers['content-type']).toContain('javascript');
    }
    const staticSrc = readFileSync(join(ROOT, 'src/ops/ui-static.ts'), 'utf8');
    for (const f of readdirSync(join(ROOT, 'ui'))) expect(staticSrc, f).toContain(`'${f}'`);
  });
  it('no ui script uses HTML-string APIs or inline styles', () => {
    for (const f of files) {
      const src = readFileSync(join(ROOT, 'ui', f), 'utf8');
      expect(src, f).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|createContextualFragment|DOMParser/);
      expect(src, f).not.toMatch(/setAttribute\('style'|https?:\/\/(?!localhost)/);
    }
  });
  it('setup code never logs and never writes secrets to storage', () => {
    for (const f of ['setup.js', 'setup-forms.js', 'setup-lib.js']) {
      const src = readFileSync(join(ROOT, 'ui', f), 'utf8');
      expect(src, f).not.toMatch(/console\.|localStorage|\.value\s*=\s*['"`][^'"`]/);
      expect(src, f).not.toMatch(/sessionStorage\.setItem\([^)]*(secret|key|token)/i);
    }
  });
  it('content rules: no "successfully", "please" or exclamation marks in setup text', () => {
    for (const f of ['setup.js', 'setup-forms.js', 'setup-lib.js']) {
      const src = readFileSync(join(ROOT, 'ui', f), 'utf8');
      expect(src, f).not.toMatch(/successfully|[Pp]lease|!['"`]/);
    }
  });
});

void dom;
