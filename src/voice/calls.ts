import type { Db } from '../db.js';
import { scoped } from '../tenancy/scope.js';

export const ANSWERED_DEFINITION =
  'A call is counted as answered when the person picked up and the call reached a connected outcome (not voicemail, busy, no answer, or failed).';

export interface CallListFilters {
  agentId?: string;
  outcome?: string;
  from?: string;
  to?: string;
  q?: string;
  cursor?: string;
  limit?: number;
}

export interface CallListItem {
  id: string;
  leadId: string;
  personName: string;
  phoneMasked: string;
  agentId: string | null;
  agentName: string | null;
  stepPosition: number | null;
  startedAt: string;
  endedAt: string | null;
  durationSec: number;
  outcome: string;
  outcomeLabel: string;
  answered: boolean;
  hasTranscript: boolean;
  hasRecording: boolean;
}

export interface CallsSummary {
  callsMade: number;
  answered: number;
  answeredShare: number;
  avgAnsweredSec: number;
  totalConnectedMinutes: number;
  byDay: { day: string; callsMade: number; answered: number; connectedMinutes: number }[];
  answeredDefinition: string;
}

export interface CallDetail {
  id: string;
  leadId: string;
  personName: string;
  phone: string | null;
  agentId: string | null;
  agentName: string | null;
  stepPosition: number | null;
  startedAt: string;
  endedAt: string | null;
  durationSec: number;
  outcome: string;
  outcomeLabel: string;
  answered: boolean;
  transcript: string | null;
  recordingUrl: string | null;
}

const OUTCOME_LABELS: Record<string, string> = {
  answered: 'Answered',
  no_answer: 'No answer',
  busy: 'Busy',
  failed: 'Failed',
  voicemail: 'Voicemail',
  rejected: 'Rejected',
  queued: 'In progress',
  staged: 'Queued',
};

export function outcomeLabelOf(outcome: string | null, status: string): string {
  const key = (outcome || status || 'queued').toLowerCase();
  return OUTCOME_LABELS[key] ?? key.replace(/_/g, ' ');
}

export function maskPhone(phone: string | null | undefined): string {
  if (!phone) return '—';
  const s = String(phone).trim();
  if (s.length <= 4) return '••••';
  return `${s.slice(0, 3)}••••${s.slice(-3)}`;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
export const EXPORT_MAX_ROWS = 20_000;

function buildWhere(filters: CallListFilters): { clauses: string[]; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters.agentId) {
    params.push(filters.agentId);
    clauses.push(`v.agent_id = $${params.length}`);
  }
  if (filters.outcome) {
    params.push(filters.outcome);
    clauses.push(`coalesce(v.outcome, v.status) = $${params.length}`);
  }
  // A bare date means that whole day in India time (the same day boundary as the by-day numbers).
  if (filters.from) {
    params.push(DATE_ONLY.test(filters.from) ? `${filters.from}T00:00:00+05:30` : filters.from);
    clauses.push(`coalesce(v.queued_at, v.created_at) >= $${params.length}::timestamptz`);
  }
  if (filters.to) {
    const wholeDay = DATE_ONLY.test(filters.to);
    params.push(wholeDay ? `${filters.to}T00:00:00+05:30` : filters.to);
    clauses.push(wholeDay ? `coalesce(v.queued_at, v.created_at) < $${params.length}::timestamptz + interval '1 day'` : `coalesce(v.queued_at, v.created_at) <= $${params.length}::timestamptz`);
  }
  if (filters.q) {
    params.push(`%${filters.q.trim()}%`);
    clauses.push(`(l.name ILIKE $${params.length} OR coalesce(l.phone,'') ILIKE $${params.length})`);
  }
  return { clauses, params };
}

function encodeCursor(startedAt: string, id: string): string {
  return Buffer.from(`${startedAt}|${id}`, 'utf8').toString('base64url');
}

function decodeCursor(cur?: string): { ts: string; id: string } | null {
  if (!cur) return null;
  try {
    const raw = Buffer.from(cur, 'base64url').toString('utf8');
    const idx = raw.lastIndexOf('|');
    if (idx <= 0) return null;
    return { ts: raw.slice(0, idx), id: raw.slice(idx + 1) };
  } catch {
    return null;
  }
}

export async function listCalls(
  db: Db,
  workspaceId: string,
  filters: CallListFilters = {},
  maxLimit = 100,
): Promise<{ items: CallListItem[]; nextCursor: string | null; summary: CallsSummary }> {
  const sdb = scoped(db, workspaceId);
  const limit = Math.min(Math.max(filters.limit ?? 30, 1), maxLimit);
  const { clauses, params } = buildWhere(filters);
  const baseWhere = clauses.length ? ` AND ${clauses.join(' AND ')}` : '';

  // Summary in ONE query over the filtered set
  const sumRows = await sdb.query<any>(
    `SELECT
       to_char((coalesce(v.queued_at, v.created_at) AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD') AS day,
       count(*)::int AS calls_made,
       count(*) FILTER (WHERE coalesce(v.answered, v.outcome = 'answered'))::int AS answered,
       coalesce(sum(coalesce(v.duration_sec, 0)) FILTER (WHERE coalesce(v.answered, v.outcome = 'answered')), 0)::int AS answered_sec
     FROM voice_attempts v
     JOIN leads l ON l.workspace_id = v.workspace_id AND l.id = v.lead_id
     WHERE v.workspace_id = $WS${baseWhere}
     GROUP BY 1
     ORDER BY 1 DESC`,
    params,
  );

  let callsMade = 0;
  let answered = 0;
  let answeredSec = 0;
  const byDay = sumRows.map((r) => {
    const cm = Number(r.calls_made);
    const ans = Number(r.answered);
    const sec = Number(r.answered_sec);
    callsMade += cm;
    answered += ans;
    answeredSec += sec;
    return {
      day: String(r.day),
      callsMade: cm,
      answered: ans,
      connectedMinutes: Math.round((sec / 60) * 10) / 10,
    };
  });

  const summary: CallsSummary = {
    callsMade,
    answered,
    answeredShare: callsMade ? Math.round((answered / callsMade) * 1000) / 1000 : 0,
    avgAnsweredSec: answered ? Math.round(answeredSec / answered) : 0,
    totalConnectedMinutes: Math.round((answeredSec / 60) * 10) / 10,
    byDay,
    answeredDefinition: ANSWERED_DEFINITION,
  };

  // Paged list with keyset cursor
  const cur = decodeCursor(filters.cursor);
  const listClauses = [...clauses];
  const listParams = [...params];
  if (cur) {
    listParams.push(cur.ts, cur.id);
    const tsIdx = listParams.length - 1;
    const idIdx = listParams.length;
    listClauses.push(`(coalesce(v.queued_at, v.created_at), v.attempt_ref) < ($${tsIdx}::timestamptz, $${idIdx})`);
  }
  listParams.push(limit + 1);

  const rows = await sdb.query<any>(
    `SELECT
       v.attempt_ref, v.lead_id, l.name AS person_name, l.phone AS person_phone,
       v.agent_id, a.name AS agent_name, v.step_position,
       coalesce(v.queued_at, v.created_at) AS started_at, v.ended_at,
       coalesce(v.duration_sec, 0) AS duration_sec,
       coalesce(v.outcome, v.status) AS outcome, v.status,
       coalesce(v.answered, v.outcome = 'answered') AS answered,
       (v.transcript IS NOT NULL AND length(v.transcript) > 0) AS has_transcript,
       false AS has_recording
     FROM voice_attempts v
     JOIN leads l ON l.workspace_id = v.workspace_id AND l.id = v.lead_id
     LEFT JOIN agents a ON a.workspace_id = v.workspace_id AND a.id = v.agent_id
     WHERE v.workspace_id = $WS${listClauses.length ? ` AND ${listClauses.join(' AND ')}` : ''}
     ORDER BY coalesce(v.queued_at, v.created_at) DESC, v.attempt_ref DESC
     LIMIT $${listParams.length}`,
    listParams,
  );

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const items: CallListItem[] = page.map((r) => {
    const startedAt = new Date(r.started_at).toISOString();
    return {
      id: r.attempt_ref,
      leadId: r.lead_id,
      personName: r.person_name,
      phoneMasked: maskPhone(r.person_phone),
      agentId: r.agent_id ?? null,
      agentName: r.agent_name ?? null,
      stepPosition: r.step_position !== null && r.step_position !== undefined ? Number(r.step_position) : null,
      startedAt,
      endedAt: r.ended_at ? new Date(r.ended_at).toISOString() : null,
      durationSec: Number(r.duration_sec ?? 0),
      outcome: String(r.outcome),
      outcomeLabel: outcomeLabelOf(r.outcome, r.status),
      answered: Boolean(r.answered),
      hasTranscript: Boolean(r.has_transcript),
      hasRecording: Boolean(r.has_recording),
    };
  });

  const last = items[items.length - 1];
  const nextCursor = hasMore && last ? encodeCursor(last.startedAt, last.id) : null;
  return { items, nextCursor, summary };
}

export async function getCallDetail(
  db: Db,
  workspaceId: string,
  attemptRef: string,
): Promise<CallDetail | null> {
  const sdb = scoped(db, workspaceId);
  const rows = await sdb.query<any>(
    `SELECT
       v.attempt_ref, v.lead_id, l.name AS person_name, l.phone AS person_phone,
       v.agent_id, a.name AS agent_name, v.step_position, v.profile_name, v.sarvam_attempt_id,
       coalesce(v.queued_at, v.created_at) AS started_at, v.ended_at,
       coalesce(v.duration_sec, 0) AS duration_sec,
       coalesce(v.outcome, v.status) AS outcome, v.status,
       coalesce(v.answered, v.outcome = 'answered') AS answered,
       v.transcript
     FROM voice_attempts v
     JOIN leads l ON l.workspace_id = v.workspace_id AND l.id = v.lead_id
     LEFT JOIN agents a ON a.workspace_id = v.workspace_id AND a.id = v.agent_id
     WHERE v.workspace_id = $WS AND v.attempt_ref = $1`,
    [attemptRef],
  );
  const r = rows[0];
  if (!r) return null;

  return {
    id: r.attempt_ref,
    leadId: r.lead_id,
    personName: r.person_name,
    phone: r.person_phone ?? null,
    agentId: r.agent_id ?? null,
    agentName: r.agent_name ?? null,
    stepPosition: r.step_position !== null && r.step_position !== undefined ? Number(r.step_position) : null,
    startedAt: new Date(r.started_at).toISOString(),
    endedAt: r.ended_at ? new Date(r.ended_at).toISOString() : null,
    durationSec: Number(r.duration_sec ?? 0),
    outcome: String(r.outcome),
    outcomeLabel: outcomeLabelOf(r.outcome, r.status),
    answered: Boolean(r.answered),
    transcript: r.transcript ?? null,
    recordingUrl: null, // Recording links are not offered until the Sarvam address for them has been confirmed.
  };
}

const csvEsc = (v: unknown) => {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// A name that starts like a formula would run in a spreadsheet; a leading quote keeps it as text.
const asText = (v: string) => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v);

/** CSV export of filtered call list (never includes transcripts). */
export function callsToCsv(items: CallListItem[], truncated = false): string {
  const header = ['id', 'started_at', 'person', 'phone_masked', 'agent', 'step', 'outcome', 'duration_sec'].join(',');
  const lines = items.map((i) =>
    [
      csvEsc(i.id),
      csvEsc(i.startedAt),
      csvEsc(asText(i.personName)),
      csvEsc(i.phoneMasked),
      csvEsc(asText(i.agentName ?? '')),
      csvEsc(i.stepPosition !== null ? i.stepPosition + 1 : ''),
      csvEsc(i.outcomeLabel),
      csvEsc(i.durationSec),
    ].join(','),
  );
  if (truncated) lines.push(csvEsc(`Only the newest ${items.length} calls are in this file. Choose a shorter date range to get the rest.`));
  return [header, ...lines].join('\n');
}

/** Every call that matches the filters, newest first, up to EXPORT_MAX_ROWS; the file says so when it is cut short. */
export async function exportCallsCsv(db: Db, workspaceId: string, filters: CallListFilters = {}, max = EXPORT_MAX_ROWS): Promise<string> {
  const res = await listCalls(db, workspaceId, { ...filters, cursor: undefined, limit: max }, max);
  return callsToCsv(res.items, res.nextCursor !== null);
}
