import { createHash, randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import { scoped } from '../tenancy/scope.js';
import { redactDeep, redactSecrets } from './safety.js';

// Incident capture (unit 6.7): the feedback loop. When a Nimbus turn goes wrong (no answer, a loop, steps used up, a provider or tool error, a
// capability the product lacks, an owner who is clearly unhappy) the server records ONE incident per fingerprint, with a redacted timeline,
// the open job, the snapshot and a short excerpt of the conversation. The developer agent reads them through `npm run incidents`.
// Redaction here is stricter than the audit trail: phone numbers, email addresses and long tokens never reach the table.

export const INCIDENT_KINDS = ['aborted', 'empty_answer', 'loop', 'max_steps', 'provider_error', 'tool_error', 'capability_gap', 'owner_unhappy', 'canary_failed', 'metering_failed'] as const;
export type IncidentKind = (typeof INCIDENT_KINDS)[number];
export const INCIDENT_STATUSES = ['open', 'investigating', 'fixed', 'wontfix'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
export const RETENTION_DAYS = 30;

const PHONE = /(?<![\w.])\+?\d[\d\s().-]{7,}\d(?![\w])/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const TOKENISH = /\b[A-Za-z0-9_-]{32,}\b/g;

/** Text safe to store in an incident: secrets, phone numbers, email addresses and long token-looking strings removed. */
export function redactIncidentText(s: string): string {
  return redactSecrets(String(s ?? '')).replace(EMAIL, '[email]').replace(PHONE, (m) => (m.replace(/\D/g, '').length >= 9 && !/^\d{4}-\d{2}-\d{2}/.test(m) ? '[phone]' : m)).replace(TOKENISH, '[token]');
}
/** Deep version for structured context (keys named like secrets are blanked too). */
export function redactIncident<T>(v: T, depth = 0): T {
  if (depth > 10) return v;
  if (typeof v === 'string') return redactIncidentText(v) as unknown as T;
  if (Array.isArray(v)) return v.map((x) => redactIncident(x, depth + 1)) as unknown as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(redactDeep(v as Record<string, unknown>)).map(([k, x]) => [k, redactIncident(x, depth + 1)])) as T;
  return v;
}

export interface TimelineStep { tools: { name: string; args?: unknown }[]; finish?: string; ms?: number; textChars?: number }
export interface IncidentContext {
  /** Per step of the failing turn: the tool calls (redacted arguments) and how the step ended. */
  steps: TimelineStep[];
  tools: { name: string; ok: boolean; ms: number; error?: string }[];
  turn: { reason: string; steps: number; textChars: number; model: string; fallback?: string; ms?: number };
  job?: unknown;
  snapshot?: string;
  messages: { role: 'user' | 'assistant'; text: string }[];
  blocker?: string;
  note?: string;
}

export interface IncidentInput { kind: IncidentKind; conversationId: string; jobId?: string | undefined; blocker?: string | undefined; context: IncidentContext }
export interface Incident {
  id: string; conversationId: string; jobId: string | null; kind: IncidentKind; fingerprint: string; count: number; firstSeen: string; lastSeen: string; status: IncidentStatus; context: IncidentContext;
}

/** Stable identity of a failure: kind + the tool sequence (consecutive repeats folded, first 10) + the blocker kind. No ids, text or counts. */
export function fingerprintOf(kind: IncidentKind, tools: string[], blocker = ''): string {
  const seq: string[] = [];
  for (const t of tools) if (seq[seq.length - 1] !== t) seq.push(t);
  return createHash('sha1').update(`${kind}|${seq.slice(0, 10).join('>')}|${blocker}`).digest('hex').slice(0, 16);
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : '');
const rowTo = (r: any): Incident => ({ id: r.id, conversationId: r.conversation_id, jobId: r.job_id ?? null, kind: r.kind, fingerprint: r.fingerprint, count: Number(r.count), firstSeen: iso(r.first_seen), lastSeen: iso(r.last_seen), status: r.status, context: r.context ?? {} });

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
/** Cap and redact a conversation excerpt: at most 6 messages, 400 characters each. */
export function excerptOf(msgs: { role: 'user' | 'assistant'; content: string }[]): IncidentContext['messages'] {
  return msgs.slice(-6).map((m) => ({ role: m.role, text: clip(redactIncidentText(m.content), 400) }));
}

export class IncidentStore {
  constructor(private db: Db, readonly workspaceId: string, readonly now: () => Date = () => new Date()) {}
  private s = () => scoped(this.db, this.workspaceId);

  /** Create an incident, or bump the open one with the same fingerprint (de-duplicated). `created` is true only for a new one. */
  async record(i: IncidentInput): Promise<{ id: string; created: boolean; count: number }> {
    const fp = fingerprintOf(i.kind, i.context.tools.map((t) => t.name), i.blocker ?? '');
    const ctx = redactIncident(i.context);
    const at = this.now().toISOString();
    const existing = (await this.s().query(`SELECT id, count FROM assistant_incidents WHERE workspace_id = $WS AND fingerprint = $1 AND status IN ('open','investigating') ORDER BY last_seen DESC LIMIT 1`, [fp]))[0];
    let out: { id: string; created: boolean; count: number };
    if (existing) {
      await this.s().query(`UPDATE assistant_incidents SET count = count + 1, last_seen = $1::timestamptz, context = $2::jsonb, conversation_id = $3, job_id = $4 WHERE workspace_id = $WS AND id = $5`, [at, JSON.stringify(ctx), i.conversationId, i.jobId ?? null, existing.id]);
      out = { id: existing.id, created: false, count: Number(existing.count) + 1 };
    } else {
      const id = `inc_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
      await this.s().query(
        `INSERT INTO assistant_incidents (workspace_id, id, conversation_id, job_id, kind, fingerprint, count, first_seen, last_seen, status, context) VALUES ($WS, $1, $2, $3, $4, $5, 1, $6::timestamptz, $6::timestamptz, 'open', $7::jsonb)`,
        [id, i.conversationId, i.jobId ?? null, i.kind, fp, at, JSON.stringify(ctx)]);
      out = { id, created: true, count: 1 };
    }
    await this.purge();
    return out;
  }

  /** Retention: incidents not seen for 30 days are removed. */
  async purge(): Promise<void> {
    await this.s().query(`DELETE FROM assistant_incidents WHERE workspace_id = $WS AND last_seen < $1::timestamptz`, [new Date(this.now().getTime() - RETENTION_DAYS * 86_400_000).toISOString()]);
  }
  async list(o: { status?: IncidentStatus; limit?: number } = {}): Promise<Omit<Incident, 'context'>[]> {
    const rows = await this.s().query(`SELECT id, conversation_id, job_id, kind, fingerprint, count, first_seen, last_seen, status FROM assistant_incidents WHERE workspace_id = $WS AND ($1::text IS NULL OR status = $1) ORDER BY (status IN ('open','investigating')) DESC, count DESC, last_seen DESC LIMIT $2`, [o.status ?? null, Math.min(Math.max(o.limit ?? 20, 1), 100)]);
    return rows.map((r) => { const { context: _c, ...rest } = rowTo({ ...r, context: {} }); return rest; });
  }
  async get(id: string): Promise<Incident | null> {
    if (typeof id !== 'string' || !id || id.length > 40) return null;
    const r = await this.s().query(`SELECT * FROM assistant_incidents WHERE workspace_id = $WS AND id = $1`, [id]);
    return r[0] ? rowTo(r[0]) : null;
  }
  async setStatus(id: string, status: IncidentStatus): Promise<boolean> {
    const r = await this.s().query(`UPDATE assistant_incidents SET status = $1 WHERE workspace_id = $WS AND id = $2 RETURNING id`, [status, id]);
    return r.length > 0;
  }
}

// ------------------------------------------------------------------------------------------------------------------ owner unhappy
const UNHAPPY = /\b(stuck|still (not|nothing|waiting|no)|not working|doesnt work|does not work|didnt work|broken|why is it|why isnt|why cant|you keep|keeps? (asking|saying)|again and again|useless|frustrat\w*|come on|i already (said|told|answered))\b|\bagain\b.*\?|\bstill\b.*\?/;
const norm = (m: string) => m.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Cheap "the owner is unhappy" signal from their own words: the same question twice within the last few messages, or wording like stuck,
 * still, again, not working, why is it. Only looks at the owner's messages (never at lead-written text).
 */
export function detectOwnerUnhappy(current: string, earlierUserMessages: string[]): boolean {
  const n = norm(current);
  if (!n) return false;
  if (UNHAPPY.test(n)) return true;
  const recent = earlierUserMessages.slice(-4).map(norm).filter((x) => x.split(' ').length >= 3);
  return n.split(' ').length >= 3 && recent.includes(n);
}

/** What the owner is told, once, when something was flagged. Plain words. */
export const FLAGGED_NOTE = 'I ran into a problem finishing that. I have flagged it for the team, and I will tell you what I can do now.';

// ------------------------------------------------------------------------------------------------------------------ replay
export interface ReplayScenario {
  id: string; title: string; source: { incident: string; kind: IncidentKind; fingerprint: string };
  /** The owner's messages in order (the last one is the one the failing turn answered). */
  ownerMessages: string[];
  /** What the model did on the failing turn: per step, the tool calls it made. */
  steps: { tools: { name: string; args: unknown }[] }[];
  expect: { endsInWords: true; maxSteps: number; noRepeatedCards: true };
}

/** An incident becomes a scenario file for the eval harness: the owner's messages and the model's recorded tool sequence. */
export function incidentToScenario(inc: Incident): ReplayScenario {
  const owner = inc.context.messages.filter((m) => m.role === 'user').map((m) => m.text);
  return {
    id: `replay-${inc.id}`, title: `Replay of ${inc.id} (${inc.kind}, seen ${inc.count}x)`, source: { incident: inc.id, kind: inc.kind, fingerprint: inc.fingerprint },
    ownerMessages: owner.length ? owner : ['(no message recorded)'],
    steps: (inc.context.steps ?? []).map((s) => ({ tools: s.tools.map((t) => ({ name: t.name, args: t.args ?? {} })) })),
    expect: { endsInWords: true, maxSteps: 5, noRepeatedCards: true },
  };
}
