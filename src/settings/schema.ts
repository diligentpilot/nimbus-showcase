// The ONLY keys the settings API can read or write, with the metadata the screens need and the validation rules.
export type FieldType = 'text' | 'longtext' | 'number' | 'select' | 'secret' | 'url' | 'date' | 'bool' | 'readonly';
export type GroupId = 'business' | 'email' | 'whatsapp' | 'calls' | 'safety' | 'leads';
type Kind = 'e164' | 'email' | 'from' | 'httpsurl' | 'date' | 'id' | 'lang';

export interface FieldDef {
  key: string;
  group: GroupId;
  label: string;
  help: string;
  type: FieldType;
  secret?: boolean;
  generated?: boolean;
  derived?: boolean; // read-only, computed from other settings
  options?: { value: string; label: string }[];
  min?: number;
  max?: number;
  int?: boolean;
  placeholder?: string;
  default?: string; // display only; the server never injects defaults into behaviour that already has its own
  kind?: Kind;
  confirm?: { token: string; message: string; when: (v: string) => boolean };
}

const opt = (...p: [string, string][]) => p.map(([value, label]) => ({ value, label }));
const F = (d: FieldDef): FieldDef => d;

export const FIELDS: FieldDef[] = [
  F({ key: 'COMPANY_NAME', group: 'business', label: 'Company name', help: 'Used in messages and calls.', type: 'text' }),
  F({ key: 'SENDER_NAME', group: 'business', label: 'Sender name', help: 'The name messages are written from.', type: 'text' }),
  F({ key: 'FOUNDER_NAME', group: 'business', label: 'Founder name', help: 'Named when a call or message offers a call with the founder.', type: 'text' }),

  F({ key: 'EMAIL_PROVIDER', group: 'email', label: 'Email provider', help: 'Which service sends your email.', type: 'select', options: opt(['google', 'Google'], ['zoho', 'Zoho'], ['emailingagents', 'emailingagents'], ['resend', 'Resend']), default: 'resend' }),
  F({ key: 'MAILBOX_EMAIL', group: 'email', label: 'Mailbox email address', help: 'Your Google or Zoho email address.', type: 'text', kind: 'email' }),
  F({ key: 'MAILBOX_FROM_NAME', group: 'email', label: 'Mailbox sender name', help: 'The name customers see when you email them.', type: 'text' }),
  F({ key: 'MAILBOX_PASSWORD', group: 'email', label: 'Mailbox app password', help: 'App password for your Google or Zoho mailbox.', type: 'secret', secret: true }),
  F({ key: 'PUBLIC_URL', group: 'email', label: 'Public address of this server', help: 'The https address people and providers use to reach this server. Needed for unsubscribe links and webhooks.', type: 'url', kind: 'httpsurl', placeholder: 'https://outreach.example.com' }),
  F({ key: 'UNSUBSCRIBE_SECRET', group: 'email', label: 'Unsubscribe link secret', help: 'Signs unsubscribe links. Generated for you. It cannot be replaced once set, because links already sent depend on it.', type: 'secret', secret: true, generated: true }),
  F({ key: 'EMAIL_DAILY_CAP', group: 'email', label: 'Emails per day (one inbox)', help: '0 means no limit. emailingagents allows 100 per inbox per day, so 90 is used when you connect it.', type: 'number', int: true, min: 0, max: 1000 }),
  F({ key: 'EA_API_KEY', group: 'email', label: 'emailingagents key', help: 'Filled in by Connect.', type: 'secret', secret: true }),
  F({ key: 'EA_INBOX_ID', group: 'email', label: 'emailingagents inbox id', help: 'Filled in by Connect.', type: 'text', kind: 'id' }),
  F({ key: 'EA_INBOX_EMAIL', group: 'email', label: 'Sending address (emailingagents)', help: 'Filled in by Connect.', type: 'text', kind: 'email' }),
  F({ key: 'EA_WEBHOOK_SECRET', group: 'email', label: 'emailingagents webhook secret', help: 'Filled in by Connect. Lets replies and bounces in.', type: 'secret', secret: true }),
  F({ key: 'EMAIL_REPLY_TO', group: 'email', label: 'Reply-to address', help: 'Where replies go when different from the sending address.', type: 'text', kind: 'email' }),
  F({ key: 'RESEND_API_KEY', group: 'email', label: 'Resend API key', help: 'From your Resend dashboard.', type: 'secret', secret: true }),
  F({ key: 'EMAIL_FROM', group: 'email', label: 'Resend sending address', help: 'For example Acme <hello@acme.com>.', type: 'text', kind: 'from' }),
  F({ key: 'RESEND_WEBHOOK_SECRET', group: 'email', label: 'Resend webhook secret', help: 'Needed before Resend can go live.', type: 'secret', secret: true }),

  F({ key: 'WHATSAPP_MODE', group: 'whatsapp', label: 'WhatsApp connection', help: 'Off, a linked spare phone (unofficial, can be banned) or the official Cloud API.', type: 'select', options: opt(['off', 'Off'], ['baileys', 'Linked phone (unofficial)'], ['cloud', 'Official WhatsApp Business API']), default: 'cloud' }),
  F({ key: 'WHATSAPP_WARMUP_START', group: 'whatsapp', label: 'Number first used on', help: 'Date the number started being used. New numbers are held to small daily limits.', type: 'date', kind: 'date' }),
  F({ key: 'WHATSAPP_TOKEN', group: 'whatsapp', label: 'WhatsApp access token', help: 'Official API only.', type: 'secret', secret: true }),
  F({ key: 'WHATSAPP_PHONE_NUMBER_ID', group: 'whatsapp', label: 'Phone number id', help: 'Official API only.', type: 'text', kind: 'id' }),
  F({ key: 'WHATSAPP_APP_SECRET', group: 'whatsapp', label: 'App secret', help: 'Verifies incoming WhatsApp webhooks.', type: 'secret', secret: true }),
  F({ key: 'WHATSAPP_VERIFY_TOKEN', group: 'whatsapp', label: 'Webhook verify token', help: 'The token you type into Meta when adding the webhook.', type: 'secret', secret: true }),
  F({ key: 'WHATSAPP_TEMPLATE_NAME', group: 'whatsapp', label: 'Message template name', help: 'Used to start conversations outside the 24-hour window.', type: 'text', kind: 'id' }),
  F({ key: 'WHATSAPP_TEMPLATE_LANG', group: 'whatsapp', label: 'Template language', help: 'For example en or en_US.', type: 'text', kind: 'lang', default: 'en' }),

  F({ key: 'VOICE_PROVIDER', group: 'calls', label: 'Calling provider', help: 'Which service places the calls.', type: 'select', options: opt(['sarvam', 'Sarvam'], ['bolna', 'Bolna']), default: 'bolna' }),
  F({ key: 'SARVAM_API_KEY', group: 'calls', label: 'Sarvam API key', help: '', type: 'secret', secret: true }),
  F({ key: 'SARVAM_ORG_ID', group: 'calls', label: 'Sarvam organisation id', help: '', type: 'text', kind: 'id' }),
  F({ key: 'SARVAM_WORKSPACE_ID', group: 'calls', label: 'Sarvam workspace id', help: '', type: 'text', kind: 'id' }),
  F({ key: 'SARVAM_APP_ID', group: 'calls', label: 'Sarvam app id', help: '', type: 'text', kind: 'id' }),
  F({ key: 'SARVAM_APP_VERSION', group: 'calls', label: 'Sarvam app version', help: 'A whole number.', type: 'number', int: true, min: 0, max: 100000 }),
  F({ key: 'SARVAM_CONNECTION_ID', group: 'calls', label: 'Sarvam connection id', help: '', type: 'text', kind: 'id' }),
  F({ key: 'SARVAM_AGENT_PHONE_NUMBER', group: 'calls', label: 'Sarvam calling number', help: 'With country code, like +919876543210.', type: 'text', kind: 'e164' }),
  F({ key: 'SARVAM_WEBHOOK_SECRET', group: 'calls', label: 'Sarvam webhook secret', help: 'Generated for you.', type: 'secret', secret: true, generated: true }),
  F({ key: 'BOLNA_API_KEY', group: 'calls', label: 'Bolna API key', help: '', type: 'secret', secret: true }),
  F({ key: 'BOLNA_AGENT_ID', group: 'calls', label: 'Bolna agent id', help: '', type: 'text', kind: 'id' }),
  F({ key: 'BOLNA_WEBHOOK_SECRET', group: 'calls', label: 'Bolna webhook secret', help: 'Generated for you.', type: 'secret', secret: true, generated: true }),
  F({ key: 'VOICE_FROM_NUMBER', group: 'calls', label: 'Bolna calling number', help: 'With country code, like +919876543210.', type: 'text', kind: 'e164' }),
  F({ key: 'SARVAM_WEBHOOK_URL', group: 'calls', label: 'Sarvam webhook address', help: 'Paste this into Sarvam. It contains your webhook secret: keep it private.', type: 'readonly', derived: true }),
  F({ key: 'VOICE_WEBHOOK_URL', group: 'calls', label: 'Bolna webhook address', help: 'Paste this into Bolna. It contains your webhook secret: keep it private.', type: 'readonly', derived: true }),
  F({ key: 'VOICE_TOOL_BASE_URL', group: 'calls', label: 'Mid-call tools address', help: 'Paste this into the voice agent tools. It contains your webhook secret: keep it private.', type: 'readonly', derived: true }),

  F({ key: 'APPROVAL_MODE', group: 'safety', label: 'Approval', help: 'All: a person approves every message and call. Calls only: messages go out by themselves. Off: nothing waits for approval.', type: 'select', options: opt(['all', 'Approve everything'], ['calls_only', 'Approve calls only'], ['off', 'No approval']), default: 'all',
    confirm: { token: 'review-off', message: 'Turning approval down means the AI sends without a person checking first. Confirm with the token "review-off".', when: (v) => v !== 'all' } }),
  F({ key: 'CONTACT_WINDOW_START', group: 'safety', label: 'Contact hours start (hour)', help: 'Earliest local hour to contact people, 0 to 24.', type: 'number', int: true, min: 0, max: 24, default: '9' }),
  F({ key: 'CONTACT_WINDOW_END', group: 'safety', label: 'Contact hours end (hour)', help: 'Latest local hour, 0 to 24. Must be after the start.', type: 'number', int: true, min: 0, max: 24, default: '21' }),
  F({ key: 'ALLOW_COLD_WHATSAPP', group: 'safety', label: 'WhatsApp to cold lists', help: 'Off is strongly recommended: cold WhatsApp gets numbers banned.', type: 'bool', default: 'false',
    confirm: { token: 'cold-whatsapp', message: 'This lets WhatsApp messages go to people who never contacted you. Confirm with the token "cold-whatsapp".', when: (v) => v === 'true' } }),
  F({ key: 'INBOUND_AUTO_FIRST_TOUCH', group: 'safety', label: 'Skip approval for first reply to new enquiries', help: 'The first call and acknowledgement to someone who just enquired go out without waiting for approval.', type: 'bool', default: 'false',
    confirm: { token: 'auto-first-touch', message: 'This sends the first reply to new enquiries without approval. Confirm with the token "auto-first-touch".', when: (v) => v === 'true' } }),

  F({ key: 'LEADS_WEBHOOK_SECRET', group: 'leads', label: 'Lead form secret', help: 'Send it as the x-webhook-secret header (or ?secret=) from forms, Zapier or Make. Generated for you.', type: 'secret', secret: true, generated: true }),
  F({ key: 'LEADS_WEBHOOK_URL', group: 'leads', label: 'Lead form address', help: 'Post new leads here.', type: 'readonly', derived: true }),
  F({ key: 'GOOGLE_PLACES_API_KEY', group: 'leads', label: 'Google Places API key', help: 'Used to find new businesses via Google Places Text Search.', type: 'secret', secret: true }),
];

export const FIELD_BY_KEY = new Map(FIELDS.map((f) => [f.key, f]));
export const WRITABLE = FIELDS.filter((f) => !f.derived);
export const isWhitelisted = (k: string) => FIELD_BY_KEY.has(k) && !FIELD_BY_KEY.get(k)!.derived;
export const GROUP_TITLES: Record<GroupId, string> = { business: 'Your business', email: 'Email', whatsapp: 'WhatsApp', calls: 'Calls', safety: 'Safety', leads: 'Lead forms' };

// Keys whose change needs a rebuild of one part of the running system.
export const DEPENDS = {
  email: ['EMAIL_PROVIDER', 'PUBLIC_URL', 'UNSUBSCRIBE_SECRET', 'EA_API_KEY', 'EA_INBOX_ID', 'EA_INBOX_EMAIL', 'EA_WEBHOOK_SECRET', 'RESEND_API_KEY', 'EMAIL_FROM', 'RESEND_WEBHOOK_SECRET', 'MAILBOX_EMAIL', 'MAILBOX_FROM_NAME', 'MAILBOX_PASSWORD'],
  whatsapp: ['WHATSAPP_MODE', 'WHATSAPP_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_TEMPLATE_NAME', 'WHATSAPP_TEMPLATE_LANG'],
  calls: ['VOICE_PROVIDER', 'SARVAM_API_KEY', 'SARVAM_ORG_ID', 'SARVAM_WORKSPACE_ID', 'SARVAM_APP_ID', 'SARVAM_APP_VERSION', 'SARVAM_CONNECTION_ID', 'SARVAM_AGENT_PHONE_NUMBER', 'SARVAM_WEBHOOK_SECRET', 'BOLNA_API_KEY', 'BOLNA_AGENT_ID', 'BOLNA_WEBHOOK_SECRET', 'VOICE_FROM_NUMBER', 'PUBLIC_URL'],
  safety: ['APPROVAL_MODE', 'CONTACT_WINDOW_START', 'CONTACT_WINDOW_END', 'ALLOW_COLD_WHATSAPP', 'INBOUND_AUTO_FIRST_TOUCH', 'WHATSAPP_WARMUP_START', 'EMAIL_DAILY_CAP', 'EMAIL_PROVIDER', 'COMPANY_NAME', 'FOUNDER_NAME'],
} as const;

const CTRL = /[\u0000-\u001f\u007f]/;
const MAX = 500;
export type Validated = { ok: true; value: string } | { ok: false; message: string };

function localHost(h: string) { h = h.toLowerCase(); return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.localhost'); }

export function validateValue(def: FieldDef, raw: unknown): Validated {
  const bad = (m: string): Validated => ({ ok: false, message: `${def.label}: ${m}` });
  if (def.type === 'bool') {
    if (raw === true || raw === 'true') return { ok: true, value: 'true' };
    if (raw === false || raw === 'false') return { ok: true, value: 'false' };
    return bad('choose on or off.');
  }
  if (def.type === 'number') {
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^-?\d+(\.\d+)?$/.test(raw.trim()) ? Number(raw) : NaN;
    if (!Number.isFinite(n) || (def.int && !Number.isInteger(n))) return bad('enter a whole number.');
    if (def.min !== undefined && n < def.min) return bad(`must be at least ${def.min}.`);
    if (def.max !== undefined && n > def.max) return bad(`must be at most ${def.max}.`);
    return { ok: true, value: String(n) };
  }
  if (typeof raw !== 'string') return bad('enter text.');
  const v = raw.trim();
  if (!v) return bad('cannot be empty. Use the clear option to remove it.');
  if (v.length > MAX) return bad(`is too long (limit ${MAX} characters).`);
  if (CTRL.test(v)) return bad('contains characters that are not allowed.');
  if (def.type === 'select') return def.options!.some((o) => o.value === v) ? { ok: true, value: v } : bad(`must be one of ${def.options!.map((o) => o.value).join(', ')}.`);
  if (def.secret) return /\s/.test(v) ? bad('must not contain spaces.') : { ok: true, value: v };
  switch (def.kind) {
    case 'httpsurl': {
      let u: URL;
      try { u = new URL(v); } catch { return bad('is not a valid web address.'); }
      if (u.username || u.password || u.search || u.hash) return bad('must be a plain address without a password, query or fragment.');
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && localHost(u.hostname))) return bad('must start with https:// (http is allowed only for localhost).');
      return { ok: true, value: (u.origin + u.pathname).replace(/\/+$/, '') };
    }
    case 'e164': return /^\+[1-9]\d{6,14}$/.test(v) ? { ok: true, value: v } : bad('use a phone number with country code, like +919876543210.');
    case 'email': return /^[^\s@<>,;"]{1,64}@[^\s@<>,;"]{1,190}\.[^\s@<>,;"]{2,}$/.test(v) ? { ok: true, value: v } : bad('is not a valid email address.');
    case 'from': return /^[^<>\r\n]{0,200}<[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>$/.test(v) || /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v) ? { ok: true, value: v } : bad('use an address like hello@acme.com or Acme <hello@acme.com>.');
    case 'date': {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(Date.parse(v + 'T00:00:00Z')) || new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) !== v) return bad('use a date like 2026-11-14.');
      return { ok: true, value: v };
    }
    case 'id': return /^[\w.@:+-]{1,200}$/.test(v) ? { ok: true, value: v } : bad('may contain only letters, digits and . _ @ : + -');
    case 'lang': return /^[a-z]{2,3}(_[A-Z]{2})?$/.test(v) ? { ok: true, value: v } : bad('use a code like en or en_US.');
  }
  if (def.type === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(v) ? { ok: true, value: v } : bad('use a date like 2026-11-14.');
  return { ok: true, value: v };
}
