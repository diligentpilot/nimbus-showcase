import { parseQualification } from '../qualification.js';
import type { Qualification } from '../types.js';
import { isObj, renderTranscript, sarvamUserAskedToStop, toIso, truthy } from '../channels/sarvam.js';

// Reading a Sarvam call-outcome webhook for the per-workspace route (/webhooks/w/<key>/sarvam). Authentication happens in the caller
// (the platform SARVAM_WEBHOOK_SECRET, fail closed); this file only turns a payload into a small typed event. Every guess about Sarvam's
// payload is in one of the NAMED functions below and listed in docs/team/VOICE.md as UNVERIFIED against the real service.

type Obj = Record<string, unknown>;

/** The final class of one call. `voicemail` and `no_answer` both mean nobody spoke. */
export type CallOutcome = 'answered' | 'no_answer' | 'busy' | 'failed' | 'voicemail';

export interface SarvamEvent {
  /** Our reference (voice_attempts.attempt_ref), sent as the row's user_identifier or metadata.attempt_ref. */
  attemptRef?: string;
  sarvamAttemptId?: string;
  /** Sarvam's campaign id and the dialled number: the fallback match (Sarvam hashes our user_identifier, seen live), exact because a campaign has one open attempt per person. */
  campaignId?: string;
  userPhone?: string;
  /** Fallback only: a lead id echoed back by the legacy shape. Never trusted without a matching attempt in the workspace. */
  leadId?: string;
  final: boolean;
  outcome: CallOutcome;
  answered: boolean;
  /** A person actually spoke (a user line in the transcript). */
  spoke: boolean;
  transcript: string;
  durationSec?: number;
  dncRequested: boolean;
  bookedAt?: string;
  qualification?: Qualification;
  /** Post-call extracted variables (strings, capped). */
  variables: Record<string, string>;
  rawStatus: string;
}

const NOT_FINAL = new Set(['queued', 'scheduled', 'pending', 'initiated', 'dialing', 'ringing', 'in_progress', 'in-progress', 'inprogress', 'started', 'connecting']);
const BUSY = new Set(['busy', 'user_busy']);
const NO_ANSWER = new Set(['no_answer', 'no-answer', 'noanswer', 'not_answered', 'unanswered', 'timeout', 'timed_out']);
const FAILED = new Set(['failed', 'failure', 'rejected', 'unreachable', 'invalid_number', 'error', 'cancelled', 'canceled', 'blocked']);

/** UNVERIFIED enumerations: Sarvam documents `status` (instant) and `connectivity_status` + `completion_status` (campaigns) but not every value. */
export function classifyStatus(p: Obj, transcript: string, durationSec: number | undefined): { final: boolean; outcome: CallOutcome; label: string } {
  const conn = String(p.status ?? p.connectivity_status ?? '').toLowerCase().trim();
  const comp = String(p.completion_status ?? '').toLowerCase().trim();
  const raw = [conn, comp].filter(Boolean).join('/');
  if (conn && NOT_FINAL.has(conn)) return { final: false, outcome: 'failed', label: raw };
  if (BUSY.has(conn)) return { final: true, outcome: 'busy', label: raw };
  if (NO_ANSWER.has(conn)) return { final: true, outcome: 'no_answer', label: raw };
  if (FAILED.has(conn) || comp === 'failed') return { final: true, outcome: 'failed', label: raw };
  if (conn === 'voicemail' || truthy(p.answered_by_voicemail)) return { final: true, outcome: 'voicemail', label: raw };
  const connected = conn === 'connected' || conn === 'completed' || comp === 'completed' || comp === 'complete';
  if (connected) return { final: true, outcome: transcript.trim() && durationSec !== 0 ? 'answered' : 'no_answer', label: raw };
  // an unknown status: final only when the payload carries a transcript or a finished-looking completion status
  if (transcript.trim() || (comp && !NOT_FINAL.has(comp))) return { final: true, outcome: transcript.trim() ? 'answered' : 'no_answer', label: raw };
  return { final: false, outcome: 'failed', label: raw };
}

/** Where our own reference comes back (UNVERIFIED: campaigns echo `user_identifier`; instant outbound echoes webhook metadata). */
export function findAttemptRef(p: Obj): string | undefined {
  const meta = isObj(p.metadata) ? p.metadata : {};
  const wmeta = isObj(p.webhook_config) && isObj(p.webhook_config.metadata) ? p.webhook_config.metadata : {};
  const vars = ['output_agent_variables', 'final_agent_variables', 'initial_agent_variables', 'app_variables'].map((k) => (isObj(p[k]) ? (p[k] as Obj).attempt_ref : undefined));
  const hit = [p.user_identifier, meta.attempt_ref, wmeta.attempt_ref, ...vars].find((c) => typeof c === 'string' && /^va_[0-9a-f]{8,32}$/.test(c.trim()));
  return hit ? String(hit).trim() : undefined;
}

const cap = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);

/** Null when the body is not a JSON object. */
export function parseSarvamEvent(raw: string): SarvamEvent | null {
  let p: unknown;
  try { p = JSON.parse(raw); } catch { return null; }
  if (!isObj(p)) return null;
  const transcript = renderTranscript(p.interaction_transcript);
  const dur = typeof p.duration === 'number' ? p.duration : Number(p.duration);
  const durationSec = p.duration != null && Number.isFinite(dur) && dur >= 0 ? dur : undefined;
  const st = classifyStatus(p, transcript, durationSec);
  const vars: Obj = { ...(isObj(p.final_agent_variables) ? p.final_agent_variables : {}), ...(isObj(p.output_agent_variables) ? p.output_agent_variables : {}) };
  const variables: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars).slice(0, 30)) if (v !== null && v !== undefined && typeof v !== 'object') variables[k.slice(0, 60)] = cap(v);
  const spoke = /^user:/im.test(transcript);
  const answered = st.outcome === 'answered';
  const bookedAt = toIso(vars.booked_at);
  const qualification = parseQualification(vars);
  const meta = isObj(p.metadata) ? p.metadata : {};
  return {
    ...(findAttemptRef(p) ? { attemptRef: findAttemptRef(p)! } : {}),
    ...(typeof p.attempt_id === 'string' && p.attempt_id ? { sarvamAttemptId: p.attempt_id } : {}),
    ...(typeof p.campaign_id === 'string' && p.campaign_id ? { campaignId: p.campaign_id } : {}),
    ...(typeof p.user_phone_number === 'string' && p.user_phone_number ? { userPhone: p.user_phone_number.trim() } : {}),
    ...(typeof meta.lead_id === 'string' && meta.lead_id ? { leadId: meta.lead_id } : {}),
    final: st.final, outcome: st.outcome, answered, spoke, transcript, ...(durationSec !== undefined ? { durationSec } : {}),
    dncRequested: truthy(vars.do_not_contact) || sarvamUserAskedToStop(transcript),
    ...(bookedAt ? { bookedAt } : {}), ...(qualification ? { qualification } : {}), variables, rawStatus: st.label,
  };
}
