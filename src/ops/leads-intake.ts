import { timingSafeEqual } from 'node:crypto';
import type { Engine } from '../engine.js';
import { slaStartFor } from '../inbound.js';
import { normalizeEmail, normalizePhone } from '../cli/import.js';
import type { PolicyConfig } from '../policy.js';
import type { Lead } from '../types.js';

type Env = Record<string, string | undefined>;
type Obj = Record<string, unknown>;

// ---------- auth: LEADS_WEBHOOK_SECRET via x-webhook-secret or ?secret= (constant time, fails closed) ----------
export function checkLeadsSecret(headers: Record<string, string | undefined>, query: URLSearchParams, env: Env): 'ok' | 'unset' | 'bad' {
  const secret = env.LEADS_WEBHOOK_SECRET;
  if (!secret) return 'unset';
  const eq = (a: string) => {
    const x = Buffer.from(a), y = Buffer.from(secret);
    return x.length === y.length && timingSafeEqual(x, y);
  };
  const given = [headers['x-webhook-secret'], query.get('secret')];
  return given.some((g) => !!g && eq(g)) ? 'ok' : 'bad';
}

// ---------- parsing ----------
/** JSON object or form-encoded body to a flat object. Returns null when it is neither. */
export function parseIntakeBody(raw: string, contentType: string | undefined): Obj | null {
  const t = raw.trim();
  if (!t) return null;
  if (/json/i.test(contentType ?? '') || t.startsWith('{')) {
    try {
      const j = JSON.parse(t);
      return j && typeof j === 'object' && !Array.isArray(j) ? (j as Obj) : null;
    } catch { return null; }
  }
  const o: Obj = {};
  for (const [k, v] of new URLSearchParams(t)) o[k] = v;
  return Object.keys(o).length ? o : null;
}

const norm = (k: string) => k.trim().toLowerCase().replace(/[\s.\-]+/g, '_').replace(/[^a-z0-9_]/g, '').slice(0, 50);
const scalar = (v: unknown): string => {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(scalar).filter(Boolean).join(', ');
  return '';
};
const clean = (s: string, n: number) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, n);

const ALIASES = {
  name: ['name', 'full_name', 'fullname', 'customer_name', 'your_name', 'contact_name', 'lead_name'],
  phone: ['phone', 'phone_number', 'mobile', 'mobile_number', 'mobile_no', 'whatsapp', 'whatsapp_number', 'contact_number', 'contact_no', 'telephone', 'tel'],
  email: ['email', 'email_address', 'e_mail', 'mail', 'work_email'],
  company: ['company', 'company_name', 'organization', 'organisation', 'business', 'business_name'],
  externalId: ['external_id', 'lead_id', 'leadgen_id', 'submission_id', 'response_id', 'entry_id'],
  consent: ['consent', 'consent_text', 'consent_checkbox', 'agree', 'accept_terms', 'opt_in', 'optin', 'privacy_consent', 'terms', 'terms_accepted'],
  source: ['source', 'lead_source'],
} as const;
const RENAME: Record<string, string> = { interested_in: 'interest', enquiry: 'message', comment: 'message', comments: 'message', query: 'message', your_message: 'message' };
const RESERVED = new Set(['inbound', 'received_at', 'sla_start_at', 'first_touch_attempt_at', 'first_connected_at', 'qualification', 'consent_evidence', 'import_source', 'external_id', 'consent_text', 'source']);

export interface IntakeInput {
  name?: string; phone?: string; email?: string; company?: string;
  externalId?: string; source?: string; consentText?: string;
  extras: Record<string, string>;
}

export function extractFields(body: Obj): IntakeInput {
  const flat: Record<string, string> = {};
  for (const [k, v] of Object.entries(body)) {
    const nk = norm(k);
    const sv = clean(scalar(v), 1000);
    if (nk && sv && !(nk in flat)) flat[nk] = sv;
  }
  const take = (keys: readonly string[]) => { for (const k of keys) if (flat[k]) return flat[k]; return undefined; };
  const used = new Set<string>(Object.values(ALIASES).flat());
  let name = take(ALIASES.name);
  if (!name && (flat.first_name || flat.last_name)) name = [flat.first_name, flat.last_name].filter(Boolean).join(' ');
  used.add('first_name'); used.add('last_name');
  const extras: Record<string, string> = {};
  for (const [k, v] of Object.entries(flat)) {
    if (used.has(k)) continue;
    const key = RENAME[k] ?? k;
    if (RESERVED.has(key) || key in extras) continue;
    if (Object.keys(extras).length >= 40) break;
    extras[key] = v;
  }
  return {
    ...(name ? { name: clean(name, 200) } : {}),
    ...(take(ALIASES.phone) ? { phone: take(ALIASES.phone)! } : {}),
    ...(take(ALIASES.email) ? { email: take(ALIASES.email)! } : {}),
    ...(take(ALIASES.company) ? { company: clean(take(ALIASES.company)!, 200) } : {}),
    ...(take(ALIASES.externalId) ? { externalId: clean(take(ALIASES.externalId)!, 200) } : {}),
    ...(take(ALIASES.source) ? { source: take(ALIASES.source)! } : {}),
    ...(take(ALIASES.consent) ? { consentText: clean(take(ALIASES.consent)!, 500) } : {}),
    extras,
  };
}

const slug = (s: string | undefined, d: string) => {
  const x = (s ?? '').toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  return x || d;
};

// ---------- ingest ----------
export interface IngestResult {
  ok: boolean;
  status: number; // suggested HTTP status
  leadId?: string;
  duplicate: boolean;
  contactable?: boolean; // false: identifier is suppressed, nothing will be sent
  error?: string;
  slaStartAt?: string;
}

export async function ingestLead(
  deps: { engine: Engine; policy: PolicyConfig },
  input: IntakeInput,
  opts: { defaultSource: string; consent?: Lead['consent'] } = { defaultSource: 'webhook' },
): Promise<IngestResult> {
  const { engine, policy } = deps;
  const phone = normalizePhone(input.phone);
  const email = normalizeEmail(input.email);
  if (!phone && !email) {
    return { ok: false, status: 422, duplicate: false, error: input.phone || input.email ? 'no valid phone or email' : 'phone or email is required' };
  }
  const source = slug(input.source, opts.defaultSource);
  const now = engine.now();
  const message = input.extras.message ? `: ${input.extras.message.slice(0, 200)}` : '';

  // Idempotency 1: the same external lead id (Meta retries, Zapier replays).
  if (input.externalId) {
    const r = await engine.sdb.query(`SELECT id FROM leads WHERE workspace_id=$WS AND attrs->>'external_id' = $1 LIMIT 1`, [input.externalId]);
    if (r[0]) {
      await engine.log(r[0].id, 'note', null, 'system', { text: `Same enquiry received again via ${source} (external id ${input.externalId}); ignored.`, duplicate: true });
      return { ok: true, status: 200, leadId: r[0].id, duplicate: true };
    }
  }
  // Idempotency 2: same phone or email within 24 h. A note is added, the cadence is NOT restarted,
  // and a suppressed/DNC lead stays untouched (suppression is authoritative).
  const dup = await engine.sdb.query(
    `SELECT id FROM leads WHERE workspace_id=$WS AND created_at >= $3::timestamptz AND (($1::text IS NOT NULL AND phone = $1) OR ($2::text IS NOT NULL AND lower(email) = $2))
     ORDER BY created_at DESC LIMIT 1`,
    [phone, email, new Date(now.getTime() - 24 * 3600 * 1000).toISOString()],
  );
  if (dup[0]) {
    await engine.log(dup[0].id, 'note', null, 'system', { text: `Submitted the enquiry form again via ${source}${message}`, duplicate: true, source });
    return { ok: true, status: 200, leadId: dup[0].id, duplicate: true };
  }

  const sla = slaStartFor(now, policy);
  const name = input.name || (email ? email.split('@')[0]! : phone!);
  const evidence = {
    basis: 'enquiry form: the person asked to be contacted', source, received_at: now.toISOString(),
    ...(input.consentText ? { consent_text: input.consentText } : {}),
    ...(input.extras.form_id ? { form_id: input.extras.form_id } : {}),
    ...(input.extras.campaign ? { campaign: input.extras.campaign } : {}),
  };
  const lead = await engine.createLead({
    name, company: input.company, email: email ?? undefined, phone: phone ?? undefined,
    consent: opts.consent ?? 'inbound',
    attrs: {
      ...input.extras,
      inbound: true, source, received_at: now.toISOString(), sla_start_at: sla.toISOString(),
      ...(input.externalId ? { external_id: input.externalId } : {}),
      ...(input.consentText ? { consent_text: input.consentText } : {}),
      consent_evidence: evidence,
    },
    wakeAt: sla, // first touch at arrival, or at window start when it arrived outside the contact window
  });
  if (lead.status === 'COMPLETED') {
    // createLead already logged why (suppressed, DND for every channel, or no contact): never contacted.
    return { ok: true, status: 200, leadId: lead.id, duplicate: false, contactable: false };
  }
  if (sla.getTime() > now.getTime()) {
    await engine.log(lead.id, 'note', null, 'system', {
      text: `Received outside the contact window. No contact now; first touch scheduled for ${sla.toISOString()} (window start). The speed-to-lead clock starts then.`,
      received_at: now.toISOString(), sla_start_at: sla.toISOString(),
    });
  }
  return { ok: true, status: 200, leadId: lead.id, duplicate: false, contactable: true, slaStartAt: sla.toISOString() };
}
