import { createHmac, timingSafeEqual } from 'node:crypto';
import { parseQualification } from '../qualification.js';
import type { Qualification } from '../types.js';

export interface ParsedCall {
  leadId: string;
  transcript: string;
  answered: boolean;
  dncRequested?: boolean;
  bookedAt?: string;
  durationSec?: number;
  callId?: string; // the provider's id for the call, when sent: a redelivered result is metered once
  qualification?: Qualification; // inbound enquiry calls: qualification_summary, interest_level, budget, timeline, notes
}

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => !!x && typeof x === 'object' && !Array.isArray(x);

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// Bolna documents no webhook signature (only an IP allowlist). We accept, when BOLNA_WEBHOOK_SECRET is set:
// a shared-secret header (x-webhook-secret / x-bolna-secret / x-webhook-token / Authorization: Bearer),
// or an HMAC-SHA256 hex of the raw body in x-bolna-signature / x-signature (for a proxy in front).
// The server can also check a secret in the URL itself and forward it as x-webhook-secret.
export function verifySecret(rawBody: string, headers: Record<string, string | undefined>, env: NodeJS.ProcessEnv): boolean {
  const secret = env.BOLNA_WEBHOOK_SECRET;
  if (!secret) return true;
  const h: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined) h[k.toLowerCase()] = v;
  for (const k of ['x-webhook-secret', 'x-bolna-secret', 'x-webhook-token']) if (h[k] && safeEq(h[k], secret)) return true;
  const auth = h['authorization'];
  if (auth && safeEq(auth.replace(/^Bearer\s+/i, ''), secret)) return true;
  const sig = h['x-bolna-signature'] ?? h['x-signature'];
  if (sig) {
    const want = createHmac('sha256', secret).update(rawBody).digest('hex');
    if (safeEq(sig.replace(/^sha256=/i, '').toLowerCase(), want)) return true;
  }
  return false;
}

const STOP_PHRASES: RegExp[] = [
  /\b(do not|don'?t|dont|never)\s+(call|phone|contact|ring)\b/i,
  /\bstop\s+(calling|phoning|contacting)\b/i,
  /\b(remove|delete)\s+(my|this)\s+(number|name|contact)\b/i,
  /\bdo not disturb\b/i,
  /\b(call|phone|fone|calls)\s+(mat|na)\s+(karo|karna|karein|kijiye|kariye|kijiyega)\b/i,
  /\b(mat|na)\s+(call|phone)\s+(karo|karna|karein|kijiye|kariye)\b/i,
  /\bdobara\s+(call|phone|fone)\s+(mat|na)\b/i,
  /\bmujhe\s+(call|phone)\s+(mat|na)\b/i,
  /\b(number|no\.?)\s+(hata|delete|remove)\b/i,
  /(कॉल|फोन|फ़ोन)\s*(मत|ना)\s*(करो|करना|करें|कीजिए)/,
  /(दोबारा|फिर से)\s*(कॉल|फोन|फ़ोन)\s*(मत|ना)/,
  /नंबर\s*(हटा|डिलीट)/,
  /परेशान\s*(मत|ना)\s*(करो|करें)/,
];

// Lines the user spoke. Only labelled transcripts are scanned (conservative: unlabelled text is skipped).
export function userSideText(transcript: string): string {
  const out: string[] = [];
  for (const line of transcript.split(/\r?\n/)) {
    const m = /^\s*(user|customer|human|caller|lead|recipient)\s*[:\-]\s*(.*)$/i.exec(line);
    if (m) out.push(m[2]);
  }
  return out.join('\n');
}

export function userAskedToStop(transcript: string): boolean {
  const t = userSideText(transcript);
  return !!t && STOP_PHRASES.some((re) => re.test(t));
}

function truthy(v: unknown): boolean {
  return v === true || (typeof v === 'string' && /^(true|yes|y|1)$/i.test(v.trim()));
}

function toIso(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  let s = v.trim();
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(s)) s = s.replace(' ', 'T') + '+05:30'; // no tz -> IST
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

function extractedOf(p: Obj): Obj {
  let e = p.extracted_data;
  if (typeof e === 'string') { try { e = JSON.parse(e); } catch { e = undefined; } }
  return isObj(e) ? e : {};
}

function findLeadId(p: Obj, ex: Obj): string | undefined {
  const ctxd = isObj(p.context_details) ? p.context_details : {};
  const cands: unknown[] = [
    isObj(p.user_data) ? p.user_data.lead_id : undefined,
    isObj(ctxd.recipient_data) ? ctxd.recipient_data.lead_id : undefined,
    isObj(ctxd.user_data) ? ctxd.user_data.lead_id : undefined,
    ctxd.lead_id,
    isObj(p.metadata) ? p.metadata.lead_id : undefined,
    p.lead_id,
    ex.lead_id,
  ];
  const hit = cands.find((c) => typeof c === 'string' && c);
  return hit as string | undefined;
}

// Statuses after which the call is finished and data is final. Others (ringing, in-progress,
// call-disconnected, ...) return null so we don't act before extraction completes.
const TERMINAL = new Set(['completed', 'busy', 'no-answer', 'failed', 'canceled', 'cancelled', 'error', 'stopped', 'balance-low']);

export function parseVoiceWebhook(
  rawBody: string,
  headers: Record<string, string | undefined>,
  env: NodeJS.ProcessEnv,
): ParsedCall | null {
  if (!verifySecret(rawBody, headers, env)) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(rawBody); } catch { return null; }
  if (!isObj(parsed)) return null;
  const p: Obj = isObj(parsed.data) && !('status' in parsed) ? parsed.data : parsed;

  const status = String(p.status ?? '').toLowerCase();
  if (!TERMINAL.has(status)) return null;
  const ex = extractedOf(p);
  const leadId = findLeadId(p, ex);
  if (!leadId) return null;

  const transcript = typeof p.transcript === 'string' ? p.transcript : '';
  const telephony = isObj(p.telephony_data) ? p.telephony_data : {};
  const dur = Number(p.conversation_duration ?? p.conversation_time ?? telephony.duration);
  const durationSec = Number.isFinite(dur) && dur >= 0 ? dur : undefined;

  const voicemail = truthy(p.answered_by_voice_mail);
  const answered = status === 'completed' && !voicemail && transcript.trim().length > 0 && !(durationSec !== undefined && durationSec === 0);

  const dncRequested = truthy(ex.dnc_requested ?? ex.dnc ?? ex.do_not_contact) || userAskedToStop(transcript);
  const bookedAt = toIso(ex.booked_at ?? ex.booking_time ?? ex.meeting_time ?? ex.slot);

  const out: ParsedCall = { leadId, transcript, answered };
  if (dncRequested) out.dncRequested = true;
  if (bookedAt) out.bookedAt = bookedAt;
  if (durationSec !== undefined) out.durationSec = durationSec;
  const callId = p.execution_id ?? p.id;
  if (typeof callId === 'string' && callId.trim()) out.callId = callId.trim().slice(0, 200);
  const qualification = parseQualification(ex);
  if (qualification) out.qualification = qualification;
  return out;
}
