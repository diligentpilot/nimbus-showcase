// Pure helpers for the editable Setup screens. No DOM access, so every rule here can be unit-tested in Node.
// Secrets: a saved secret never comes back from the server. Nothing in this file stores, logs or echoes a secret value
// beyond the in-memory draft the person typed, and that draft is dropped as soon as a save succeeds.

/** The steps, in the order the person sees them. `group` is the settings group that feeds the form. */
export const SETUP_STEPS = [
  { id: 'business', group: 'business', title: 'Your business', quiet: false },
  { id: 'email', group: 'email', title: 'Email', quiet: false },
  { id: 'whatsapp', group: 'whatsapp', title: 'WhatsApp', quiet: false },
  { id: 'calls', group: 'calls', title: 'Calls', quiet: false },
  { id: 'safety', group: 'safety', title: 'Safety and rules', quiet: true, summary: 'Who reviews messages, contact hours, cold WhatsApp' },
  { id: 'leads', group: 'leads', title: 'Lead sources', quiet: true, summary: 'The secret and address for your website form' },
];

export const SOURCE_LABELS = { saved: 'Saved here', server: 'Set in the server file', default: 'Default' };
export const sourceLabel = (source) => SOURCE_LABELS[source] || '';

const APPROVAL = {
  all: ['Review everything before it goes out', 'Every message and call waits for your OK. The safest way to start.'],
  calls_only: ['Review calls only', 'Messages go out on their own. Calls wait for your OK.'],
  off: ["Don't review", 'Everything goes out on its own, inside your contact hours.'],
};
const MODES = {
  off: ['Off', 'Messages are only recorded, nothing is sent.'],
  'dry-run': ['Off', 'Messages are only recorded, nothing is sent.'],
  none: ['Off', 'Messages are only recorded, nothing is sent.'],
  baileys: ['Linked phone (unofficial)', 'Links a spare number the way WhatsApp Web does. Quick to start, but against WhatsApp rules.'],
  cloud: ['Official WhatsApp Business', "Meta's own service. Needs a verified business account and approved templates."],
};
const PROVIDERS = {
  sarvam: ['Sarvam', 'Indian languages and voices.'],
  bolna: ['Bolna', 'Works with Plivo or Twilio numbers.'],
};

/** Friendlier wording for a few known option values. Unknown values keep the label the server sent. */
export function optionView(fieldKey, opt) {
  const v = String(opt.value);
  const table = fieldKey === 'APPROVAL_MODE' ? APPROVAL : fieldKey === 'WHATSAPP_MODE' ? MODES : fieldKey === 'VOICE_PROVIDER' ? PROVIDERS : null;
  const hit = table && table[v];
  return { value: v, label: hit ? hit[0] : String(opt.label ?? opt.value), desc: hit ? hit[1] : '' };
}

export const MODE_KEYS = { whatsapp: 'WHATSAPP_MODE', calls: 'VOICE_PROVIDER', safety: 'APPROVAL_MODE', email: 'EMAIL_PROVIDER' };

export const findGroup = (settings, id) => (settings && Array.isArray(settings.groups) ? settings.groups.find((g) => g.id === id) : null) || null;

/** Which WhatsApp mode a value means: 'baileys' (linked phone), 'cloud' (official) or 'off'. */
export function whatsappModeKind(value) {
  const v = String(value ?? '').toLowerCase();
  if (v.includes('baileys') || v.includes('linked')) return 'baileys';
  if (v.includes('cloud') || v.includes('official')) return 'cloud';
  return 'off';
}

const BAILEYS_MAIN = /^(WHATSAPP_WARMUP|WHATSAPP_START)/;
const BAILEYS_TECH = /^BAILEYS_/;
const RESEND = /^(RESEND_|EMAIL_FROM|EMAIL_REPLY_TO|UNSUBSCRIBE_)/;
const EA = /^EA_/;

/**
 * Split a group's fields into the places the screen shows them. Unknown keys always land in `main`,
 * so a field the backend adds later appears without a UI change.
 * `mode` is the current (draft) value of the group's mode field, when it has one.
 */
export function partitionFields(groupId, fields, mode) {
  const list = Array.isArray(fields) ? fields : [];
  const modeKey = MODE_KEYS[groupId];
  const out = { mode: null, main: [], more: [], resend: [], ea: [], hidden: [] };
  for (const f of list) {
    if (modeKey && f.key === modeKey) { out.mode = f; continue; }
    if (groupId === 'email') {
      if (RESEND.test(f.key)) out.resend.push(f); else if (EA.test(f.key)) out.ea.push(f); else out.main.push(f);
    } else if (groupId === 'whatsapp') {
      const kind = whatsappModeKind(mode);
      if (BAILEYS_MAIN.test(f.key)) (kind === 'baileys' ? out.main : out.hidden).push(f);
      else if (BAILEYS_TECH.test(f.key)) (kind === 'baileys' ? out.more : out.hidden).push(f);
      else (kind === 'cloud' ? out.main : out.hidden).push(f);
    } else if (groupId === 'calls') {
      const p = String(mode ?? '').toLowerCase() === 'sarvam' ? 'sarvam' : 'bolna';
      const own = /^SARVAM/.test(f.key) ? 'sarvam' : /^(BOLNA|VOICE_)/.test(f.key) ? 'bolna' : null;
      (own && own !== p ? out.hidden : out.main).push(f);
    } else out.main.push(f);
  }
  // Without a mode field in the data, nothing is gated.
  if (groupId === 'whatsapp' && !out.mode) { out.main.push(...out.hidden, ...out.more); out.hidden = []; out.more = []; }
  return out;
}

const initialOf = (f) => (f.type === 'bool' ? f.value === true : f.value == null ? '' : String(f.value));

/** The unsaved edits of one step. Pure and in memory. A secret only ever appears here while it is being typed. */
export class FormModel {
  constructor(fields) {
    this.fields = new Map((Array.isArray(fields) ? fields : []).map((f) => [f.key, f]));
    this.draft = new Map();
  }
  get(key) {
    const f = this.fields.get(key);
    if (!f) return undefined;
    return this.draft.has(key) ? this.draft.get(key) : initialOf(f);
  }
  set(key, raw) {
    const f = this.fields.get(key);
    if (!f || f.type === 'readonly') return;
    if (f.type === 'secret') { if (raw === '' || raw == null) this.draft.delete(key); else this.draft.set(key, String(raw)); return; }
    const v = f.type === 'bool' ? raw === true : String(raw ?? '');
    if (v === initialOf(f)) this.draft.delete(key); else this.draft.set(key, v);
  }
  clearSecret(key) { const f = this.fields.get(key); if (f && f.type === 'secret') this.draft.set(key, null); }
  undo(key) { this.draft.delete(key); }
  isCleared(key) { return this.draft.get(key) === null; }
  isDirty() { return this.draft.size > 0; }
  dirtyKeys() { return [...this.draft.keys()]; }
  /** The `values` object for PUT /admin/settings. Empty text clears the saved value (null). */
  values() {
    const out = {};
    for (const [key, raw] of this.draft) {
      const f = this.fields.get(key);
      if (raw === null) out[key] = null;
      else if (f.type === 'bool') out[key] = raw === true;
      else if (f.type === 'secret') out[key] = String(raw);
      else if (raw === '') out[key] = null;
      else if (f.type === 'number') { const n = Number(raw); out[key] = Number.isFinite(n) ? n : String(raw); }
      else out[key] = String(raw);
    }
    return out;
  }
  /** Risky changes the person must agree to first: one entry per distinct token. */
  pendingConfirms() {
    const seen = new Map();
    for (const key of this.draft.keys()) {
      const c = this.fields.get(key).confirm;
      if (c && c.token && !seen.has(c.token)) seen.set(c.token, { token: String(c.token), message: String(c.message || ''), key });
    }
    return [...seen.values()];
  }
}

/** Body for PUT /admin/settings. */
export function savePayload(model, confirmedTokens) {
  const body = { values: model.values() };
  if (confirmedTokens && confirmedTokens.length) body.confirm = confirmedTokens;
  return body;
}

/** errors[] from a 400 -> { byKey, other } so each message can sit next to its field. */
export function mapErrors(errors, knownKeys) {
  const byKey = {};
  const other = [];
  const known = knownKeys instanceof Set ? knownKeys : new Set(knownKeys || []);
  for (const e of Array.isArray(errors) ? errors : []) {
    const msg = String((e && e.message) || 'This value is not valid.');
    if (e && e.key && known.has(e.key) && !byKey[e.key]) byKey[e.key] = msg; else other.push(msg);
  }
  return { byKey, other };
}

const APPLIED = { email: 'Email', whatsapp: 'WhatsApp', calls: 'Calls', safety: 'Safety rules' };
/** "What is live now" lines from the applied block. `only` limits it to the channels the step is about. */
export function appliedLines(applied, only) {
  const out = [];
  for (const [k, label] of Object.entries(APPLIED)) {
    if (only && !only.includes(k)) continue;
    const a = applied && applied[k];
    if (!a || typeof a !== 'object') continue;
    const detail = a.detail ? String(a.detail) : '';
    out.push({ key: k, live: a.live === true, text: `${label}: ${a.live === true ? 'live now' : 'not live yet'}${detail ? `. ${detail}` : ''}` });
  }
  return out;
}
export const appliedChannelsFor = (stepId) => ({ email: ['email'], whatsapp: ['whatsapp'], calls: ['calls'], safety: ['safety'] }[stepId] || []);

/** Plain view of the emailingagents connect result. */
export function connectView(r) {
  const steps = (r && Array.isArray(r.steps) ? r.steps : []).map((s) => ({
    name: String((s && s.name) || ''),
    status: s && (s.status === 'done' || s.status === 'skipped' || s.status === 'failed') ? s.status : 'skipped',
    word: s && s.status === 'done' ? 'Done' : s && s.status === 'failed' ? 'Failed' : 'Skipped',
    detail: String((s && s.detail) || ''),
  }));
  const failed = steps.find((s) => s.status === 'failed') || null;
  const live = !!(r && r.email && r.email.live);
  const address = r && r.email && r.email.address ? String(r.email.address) : '';
  let headline;
  let next = '';
  if (failed || (r && r.ok === false)) {
    headline = failed ? `Couldn't finish: "${failed.name}" didn't work.` : "Couldn't finish connecting email.";
    next = 'Fix that, then press Connect again. Steps that already worked are kept.';
  } else headline = live ? `Email is connected${address ? ` as ${address}` : ''}.` : `Connected${address ? ` as ${address}` : ''}, but email is still in test mode.`;
  return { ok: !failed && !(r && r.ok === false), steps, failed, live, address, headline, next };
}

/** Quick check on what the person typed, before sending it anywhere. Returns a plain message or ''. */
export function connectProblem(v) {
  if (!String(v.adminKey || '').trim()) return 'Paste your emailingagents admin key.';
  if (!String(v.brand || '').trim()) return 'Type your brand name.';
  if (v.publicUrl && String(v.publicUrl).trim() && !/^https?:\/\/[^\s]+$/i.test(String(v.publicUrl).trim())) return 'The public address should be a web address that starts with http or https.';
  return '';
}
export function connectBody(v) {
  const b = { adminKey: String(v.adminKey).trim(), brand: String(v.brand).trim() };
  if (v.username && String(v.username).trim()) b.username = String(v.username).trim();
  if (v.publicUrl && String(v.publicUrl).trim()) b.publicUrl = String(v.publicUrl).trim().replace(/\/+$/, '');
  return b;
}

/** WhatsApp status from GET /admin/whatsapp/status in plain words. */
export function waStatusView(s) {
  const state = s && s.state;
  const health = (s && s.health) || {};
  const connection = { open: 'Connected', connecting: 'Connecting', closed: 'Not connected', logged_out: 'Logged out', cloud: 'Official WhatsApp Business', 'dry-run': 'Off (test mode)' }[state] || 'Not connected';
  const cap = Number(health.dailyCap);
  const used = Number(health.sentLast24h);
  const limit = Number.isFinite(cap) ? `${Number.isFinite(used) ? used : 0} of ${cap} messages used in the last 24 hours` : '';
  const gate = health.gate;
  const paused = !!(gate && gate.ok === false);
  return { state, connection, limit, paused, pausedWhy: paused ? waReason(gate.reason) : '', connected: state === 'open' };
}
function waReason(r) {
  const t = String(r || '').trim();
  if (!t) return 'WhatsApp is protecting the number.';
  return t.charAt(0).toUpperCase() + t.slice(1) + (/[.!?]$/.test(t) ? '' : '.');
}

/**
 * Polls the WhatsApp link status every 2.5 s until connected. Timer functions are injectable for tests.
 * onUpdate gets { kind: 'connected'|'qr'|'logged_out'|'connecting'|'idle'|'error'|'timeout', ... }.
 */
export function createQrPoller(o) {
  const every = o.intervalMs || 2500;
  const maxTicks = o.maxTicks || 240;
  const setT = o.setTimer || ((fn, ms) => setInterval(fn, ms));
  const clearT = o.clearTimer || ((t) => clearInterval(t));
  const hidden = o.isHidden || (() => false);
  let timer = null;
  let busy = false;
  let ticks = 0;
  let gen = 0; // bumped on every start and stop, so an answer that arrives after stop() is ignored
  const self = {
    get running() { return timer !== null; },
    stop() { gen++; if (timer !== null) { clearT(timer); timer = null; } },
    start() { self.stop(); ticks = 0; timer = setT(() => { if (!hidden()) self.tick(); }, every); busy = false; return self.tick(); },
    async tick() {
      if (busy) return;
      busy = true;
      const mine = gen;
      try {
        if (++ticks > maxTicks) { self.stop(); o.onUpdate({ kind: 'timeout' }); return; }
        const s = await o.getStatus();
        if (mine !== gen) return;
        if (s && s.state === 'open') { self.stop(); o.onUpdate({ kind: 'connected', status: s }); return; }
        const q = await o.getQr();
        if (mine !== gen) return;
        if (q && q.qr && q.svg) o.onUpdate({ kind: 'qr', svg: String(q.svg), status: s });
        else if (s && s.state === 'logged_out') o.onUpdate({ kind: 'logged_out', status: s });
        else if (s && s.state === 'connecting') o.onUpdate({ kind: 'connecting', status: s });
        else o.onUpdate({ kind: 'idle', status: s });
      } catch (e) {
        if (mine !== gen) return;
        if (e && e.status === 401) self.stop();
        else o.onUpdate({ kind: 'error', error: e });
      } finally { if (mine === gen) busy = false; }
    },
  };
  return self;
}

/** Same idea for the test call and test email results: one honest line. */
export function testResultText(r, fallback) {
  const m = r && typeof r.message === 'string' && r.message.trim() ? r.message.trim() : '';
  return m || fallback;
}

export const looksLikePhone = (v) => /^\+?[0-9][0-9 ()-]{6,18}$/.test(String(v || '').trim());
export const isUrlLike = (v) => /^https?:\/\/\S+$/i.test(String(v || ''));

/** Where to tell the person about editing being off. */
export function disabledNotice(settings) {
  if (!settings || settings.editable) return null;
  return {
    reason: String(settings.reason || 'Editing is switched off on this server.'),
    how: 'You can look at everything here. To change it, ask your technical person to turn editing on in the server settings, or change the server file directly.',
  };
}

export const progressPercent = (p) => (p && p.total ? Math.round((p.done / p.total) * 100) : 0);

/** Compact "3 min ago" style text for playbook versions. */
export function versionWhen(iso, now) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const secs = Math.max(0, Math.round(((now ?? Date.now()) - t) / 1000));
  if (secs < 60) return 'just now';
  if (secs < 3600) return `${Math.round(secs / 60)} min ago`;
  if (secs < 86400) return `${Math.round(secs / 3600)} h ago`;
  return new Date(t).toISOString().slice(0, 10);
}
