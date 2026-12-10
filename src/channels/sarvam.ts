import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ChannelAdapter, Lead, LeadContext, Qualification, SendResult } from '../types.js';
import { callVariables } from '../voice/agent.js';
import { userAskedToStop } from '../voice/webhook.js';
import { parseQualification } from '../qualification.js';

// Sarvam AI Voice Agents (Samvaad) as a second voice provider. Selected with VOICE_PROVIDER=sarvam.
// The agent itself (prompt, voice, tools) is built in the Sarvam dashboard; the API only takes app_id + app_version.
// See docs/SARVAM-SETUP.md and `npx tsx src/voice/sarvam-prompt.ts`.

export const SARVAM_BASE = {
  outbounds: 'https://apps.sarvam.ai/api/outbounds',
  scheduling: 'https://apps.sarvam.ai/api/scheduling',
} as const;

// Output variables (post-call extraction) the parser reads. Create these on the agent in the dashboard.
export const SARVAM_OUTPUT_VARIABLES = ['do_not_contact', 'booked_at', 'interest', 'notes', 'qualification_summary', 'interest_level', 'budget', 'timeline'] as const;

type Env = Record<string, string | undefined>;
type Obj = Record<string, unknown>;
export const isObj = (x: unknown): x is Obj => !!x && typeof x === 'object' && !Array.isArray(x);

export interface SarvamConfig {
  apiKey: string;
  orgId: string;
  workspaceId: string;
  appId: string;
  appVersion: number;
  connectionId: string;
  agentPhoneNumber: string;
  webhookUrl: string | undefined;
  /** The input variables this Sarvam app defines. Only these are sent; null or unset = send all. */
  inputVariables?: string[] | null;
  /** Test or proxy override of the two API origins (mock server in tests). Unset = Sarvam's real hosts. */
  baseUrls?: { outbounds: string; scheduling: string };
  /** Injected fetch (tests). Unset = global fetch. */
  fetch?: typeof fetch;
}

/** SARVAM_API_BASE=http://127.0.0.1:18400 points both APIs at one origin (a local mock). Not set in production. */
export function sarvamBases(env: Env): SarvamConfig['baseUrls'] {
  const o = env.SARVAM_API_BASE?.trim().replace(/\/+$/, '');
  return o ? { outbounds: `${o}/api/outbounds`, scheduling: `${o}/api/scheduling` } : undefined;
}

export const SARVAM_REQUIRED = [
  'SARVAM_API_KEY', 'SARVAM_ORG_ID', 'SARVAM_WORKSPACE_ID', 'SARVAM_APP_ID', 'SARVAM_CONNECTION_ID', 'SARVAM_AGENT_PHONE_NUMBER',
] as const;

export function missingSarvamEnv(env: Env): string[] {
  return SARVAM_REQUIRED.filter((k) => !env[k]);
}

export function sarvamConfig(env: Env): SarvamConfig | null {
  if (missingSarvamEnv(env).length) return null;
  const v = Number(env.SARVAM_APP_VERSION);
  return {
    apiKey: env.SARVAM_API_KEY!,
    orgId: env.SARVAM_ORG_ID!,
    workspaceId: env.SARVAM_WORKSPACE_ID!,
    appId: env.SARVAM_APP_ID!,
    appVersion: Number.isInteger(v) && v >= 1 ? v : 1,
    connectionId: env.SARVAM_CONNECTION_ID!,
    agentPhoneNumber: env.SARVAM_AGENT_PHONE_NUMBER!,
    webhookUrl: env.SARVAM_WEBHOOK_URL || undefined,
    ...(sarvamBases(env) ? { baseUrls: sarvamBases(env)! } : {}),
  };
}

// ---------- HTTP ----------
export type SarvamResponse = { ok: true; body: Obj } | { ok: false; error: string };

function errorMessage(status: number, body: Obj, text: string, retryAfter: string | null): string {
  const err = isObj(body.error) ? body.error : undefined;
  const msg =
    (err && typeof err.message === 'string' && err.message) ||
    (typeof body.message === 'string' && body.message) ||
    (typeof body.detail === 'string' && body.detail) ||
    (typeof body.error === 'string' && body.error) ||
    text.slice(0, 300);
  const code = err && typeof err.code === 'string' ? ` [${err.code}]` : '';
  // A generic message ("Invalid Parameter") hides which field is wrong: add Sarvam's own detail (field paths and reasons), capped and without any secret.
  let detail = '';
  if (status === 422 || status === 400) { const raw = JSON.stringify(body.detail ?? body.details ?? body.errors ?? (err ? { ...err, message: undefined, code: undefined } : undefined) ?? ''); if (raw && raw !== '""' && raw !== '{}') detail = ` | detail: ${raw.slice(0, 400)}`; }
  const retry = status === 429 ? ` (rate limited${retryAfter ? `, retry after ${retryAfter}s` : ''})` : '';
  return `sarvam ${status}${code}: ${msg}${detail}${retry}`;
}

// The only place that knows Sarvam's auth header and URL layout: <base>/v1/orgs/{org}/workspaces/{ws}/<path>.
export async function sarvamRequest(cfg: SarvamConfig, base: keyof typeof SARVAM_BASE, path: string, method: 'POST' | 'PUT' | 'GET', payload?: unknown): Promise<SarvamResponse> {
  const url = `${(cfg.baseUrls ?? SARVAM_BASE)[base]}/v1/orgs/${encodeURIComponent(cfg.orgId)}/workspaces/${encodeURIComponent(cfg.workspaceId)}/${path}`;
  try {
    const res = await (cfg.fetch ?? fetch)(url, {
      method,
      headers: { 'X-API-Key': cfg.apiKey, 'Content-Type': 'application/json' },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const text = await res.text();
    let body: Obj = {};
    try { const j = JSON.parse(text); if (isObj(j)) body = j; } catch { /* non-JSON error page */ }
    if (!res.ok) return { ok: false, error: errorMessage(res.status, body, text, res.headers.get('retry-after')) };
    return { ok: true, body };
  } catch (e) {
    return { ok: false, error: `sarvam request failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Keeps only the variables the Sarvam app defines (Sarvam rejects a call that names one it does not have). null = keep all. */
export function pickVariables<T extends Record<string, string>>(vars: T, allowed: string[] | null | undefined): Record<string, string> {
  if (!allowed) return vars;
  const ok = new Set(allowed);
  return Object.fromEntries(Object.entries(vars).filter(([k]) => ok.has(k)));
}

// ---------- instant outbound ----------
// POST .../outbounds (verified from Sarvam's OpenAPI + docs). agent_variables must match input variables defined on the agent.
export function buildInstantOutboundRequest(lead: Lead, objective: string, ctx: LeadContext, env: Env, cfg: SarvamConfig, meta: Record<string, string> = {}): Record<string, unknown> {
  return {
    app_config: {
      app_id: cfg.appId,
      app_version: cfg.appVersion,
      connection_config: { connection_id: cfg.connectionId, agent_phone_number: cfg.agentPhoneNumber },
      agent_variables: pickVariables(callVariables(ctx, objective, env as NodeJS.ProcessEnv), cfg.inputVariables),
    },
    user_config: { user_phone_number: lead.phone },
    // metadata is echoed back in the webhook: this is how we correlate the call to our lead.
    ...(cfg.webhookUrl ? { webhook_config: { url: cfg.webhookUrl, metadata: { lead_id: lead.id, ...meta } } } : {}),
  };
}

export function createSarvamAdapter(env: Env): ChannelAdapter | null {
  const cfg = sarvamConfig(env);
  if (!cfg) return null;
  return {
    channel: 'voice',
    async send(): Promise<SendResult> {
      return { ok: false, error: 'voice adapter cannot send messages' };
    },
    async placeCall(lead, objective, ctx): Promise<SendResult> {
      if (!lead.phone) return { ok: false, error: 'lead has no phone number' };
      if (!cfg.webhookUrl) return { ok: false, error: 'SARVAM_WEBHOOK_URL is not set: call outcomes (DNC, bookings) would be lost' };
      const r = await sarvamRequest(cfg, 'outbounds', 'outbounds', 'POST', buildInstantOutboundRequest(lead, objective, ctx, env, cfg));
      if (!r.ok) return { ok: false, error: r.error };
      const id = r.body.attempt_id;
      if (typeof id !== 'string' || !id) return { ok: false, error: 'sarvam response missing attempt_id' };
      return { ok: true, externalId: id };
    },
  };
}

// ---------- webhook ----------
export interface ParsedSarvamCall {
  leadId: string;
  transcript: string;
  answered: boolean;
  dncRequested?: boolean;
  bookedAt?: string;
  durationSec?: number;
  attemptId?: string; // for de-duplicating webhook redeliveries
  qualification?: Qualification;
}

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// Sarvam documents no webhook signing, so the secret rides in the URL we register (?secret=...).
// Fails CLOSED: with no SARVAM_WEBHOOK_SECRET configured every payload is rejected.
export function verifySarvamSecret(headers: Record<string, string | undefined>, query: URLSearchParams, env: Env): boolean {
  const secret = env.SARVAM_WEBHOOK_SECRET;
  if (!secret) return false;
  const h: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined) h[k.toLowerCase()] = v;
  const given = [query.get('secret'), h['x-webhook-secret'], /^Bearer\s+(.+)$/i.exec(h['authorization'] ?? '')?.[1]];
  return given.some((g) => !!g && safeEq(g, secret));
}

/**
 * Sarvam signs every delivery: `Sarvam-Signature` = HMAC-SHA256 of "<Sarvam-Timestamp>.<raw body>" with the full `whsec_...` secret (kept in
 * SARVAM_WEBHOOK_SIGNING_SECRET). Returns 'unsigned' when no signing secret is configured (the URL secret alone then authenticates, as before),
 * 'ok' when a signature matches (hex or base64, optionally `v1=`-prefixed or one of several comma-separated parts) and the timestamp is within
 * five minutes (seconds or milliseconds), otherwise a reason. The exact header format is not shown in Sarvam's docs we have, so the parser is tolerant.
 */
export function verifySarvamSignature(headers: Record<string, string | undefined>, rawBody: string, env: Env, nowMs = Date.now()): 'unsigned' | 'ok' | 'missing_headers' | 'stale' | 'mismatch' {
  const secret = env.SARVAM_WEBHOOK_SIGNING_SECRET;
  if (!secret) return 'unsigned';
  const h: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined) h[k.toLowerCase()] = v;
  const sig = h['sarvam-signature'], ts = h['sarvam-timestamp'];
  if (!sig || !ts) return 'missing_headers';
  const n = Number(ts);
  if (Number.isFinite(n)) { const ms = n < 1e12 ? n * 1000 : n; if (Math.abs(nowMs - ms) > 5 * 60_000) return 'stale'; }
  const mac = createHmac('sha256', secret).update(`${ts}.${rawBody}`);
  const want = mac.digest();
  const parts = sig.split(/[,\s]+/).map((x) => x.replace(/^(v\d+|sha256)=/i, '')).filter(Boolean);
  for (const part of parts) {
    const got = /^[0-9a-f]{64}$/i.test(part) ? Buffer.from(part, 'hex') : Buffer.from(part, 'base64');
    if (got.length === want.length && timingSafeEqual(got, want)) return 'ok';
  }
  return 'mismatch';
}

// Extra English stop phrases on top of the shared list. The transcript we get is the English translation (en_text).
const EXTRA_STOP: RegExp[] = [
  /\b(take|remove|delete)\s+(me|my\s+(number|name))\s+(off|from)\b/i,
  /\bunsubscribe\b/i,
  /\bnever\s+(call|phone|contact)\s+me\b/i,
  /\b(do not|don'?t)\s+(ever\s+)?(call|phone|contact)\s+me\b/i,
  /\bstop\s+(calling|phoning|contacting|bothering)\s+me\b/i,
  /\bleave\s+me\s+alone\b/i,
];

// Conservative: scans ONLY the user's own lines.
export function sarvamUserAskedToStop(transcript: string): boolean {
  if (userAskedToStop(transcript)) return true;
  const userText = transcript.split('\n').filter((l) => /^user:/i.test(l)).join('\n');
  return !!userText && EXTRA_STOP.some((re) => re.test(userText));
}

export function truthy(v: unknown): boolean {
  return v === true || (typeof v === 'string' && /^(true|yes|y|1)$/i.test(v.trim()));
}

export function toIso(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  let s = v.trim();
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(s)) s = s.replace(' ', 'T') + '+05:30'; // no tz -> IST
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

export function renderTranscript(turns: unknown): string {
  if (!Array.isArray(turns)) return '';
  const lines: string[] = [];
  for (const t of turns) {
    if (!isObj(t) || typeof t.en_text !== 'string') continue;
    const role = String(t.role).toLowerCase() === 'user' ? 'user' : 'agent';
    lines.push(`${role}: ${t.en_text.replace(/\s*[\r\n]+\s*/g, ' ').trim()}`);
  }
  return lines.join('\n');
}

// Lead id: instant outbound echoes webhook_config.metadata; campaigns echo `metadata` (campaign-wide, so there we rely on
// the per-user variable / user_identifier that our cohort builder sets to the lead id).
function findLeadId(p: Obj): string | undefined {
  const cands: unknown[] = [
    isObj(p.metadata) ? p.metadata.lead_id : undefined,
    isObj(p.webhook_config) && isObj(p.webhook_config.metadata) ? p.webhook_config.metadata.lead_id : undefined,
    ...['output_agent_variables', 'final_agent_variables', 'initial_agent_variables'].map((k) => (isObj(p[k]) ? (p[k] as Obj).lead_id : undefined)),
    p.user_identifier,
  ];
  const hit = cands.find((c) => typeof c === 'string' && c.trim());
  return hit ? String(hit).trim() : undefined;
}

export function parseSarvamWebhook(
  rawBody: string,
  headers: Record<string, string | undefined>,
  query: URLSearchParams,
  env: Env,
): ParsedSarvamCall | null {
  if (!verifySarvamSecret(headers, query, env)) return null;
  let p: unknown;
  try { p = JSON.parse(rawBody); } catch { return null; }
  if (!isObj(p)) return null;
  const leadId = findLeadId(p);
  if (!leadId) return null;

  // Instant outbound uses `status`; campaigns use `connectivity_status` (+ `completion_status`).
  const connectivity = String(p.status ?? p.connectivity_status ?? '').toLowerCase();
  const transcript = renderTranscript(p.interaction_transcript);
  const dur = typeof p.duration === 'number' ? p.duration : Number(p.duration);
  const durationSec = p.duration != null && Number.isFinite(dur) && dur >= 0 ? dur : undefined;
  const connected = connectivity ? connectivity === 'connected' : String(p.completion_status).toLowerCase() === 'completed';
  const answered = connected && transcript.trim().length > 0 && durationSec !== 0;

  // Variables extracted after the call. Instant outbound documents only final_agent_variables; campaigns add output_agent_variables.
  const vars: Obj = { ...(isObj(p.final_agent_variables) ? p.final_agent_variables : {}), ...(isObj(p.output_agent_variables) ? p.output_agent_variables : {}) };
  const dncRequested = truthy(vars.do_not_contact) || sarvamUserAskedToStop(transcript);
  const bookedAt = toIso(vars.booked_at);

  const out: ParsedSarvamCall = { leadId, transcript, answered };
  if (dncRequested) out.dncRequested = true;
  if (bookedAt) out.bookedAt = bookedAt;
  if (durationSec !== undefined) out.durationSec = durationSec;
  const qualification = parseQualification(vars);
  if (qualification) out.qualification = qualification;
  if (typeof p.attempt_id === 'string') out.attemptId = p.attempt_id;
  return out;
}
