import type { Db } from './db.js';
import { DEFAULT_WORKSPACE, scoped } from './tenancy/scope.js';
import { WA_RESUME_KEY, type PolicyWarning, type SendingMode } from './policy.js';

// Per-workspace sending settings (owner principle 2026-11-26: inform, never obstruct). Stored as plain rows in the workspace's `settings`
// table under keys the generic settings API does NOT whitelist, so they can only be changed through the dedicated, audited routes (owner or
// admin for the mode, a signed-in person for the acknowledgement) and never by the settings PUT, an API key smuggling a key name, or Nimbus.

export const MODE_KEY = 'SENDING_MODE';
export const PACE_KEY = 'SENDING_PACE_BURSTS';
export const ACK_KEY = 'SENDING_ACK';
export const HONOR_KEY = 'SENDING_HONOR_OPT_OUTS';

/** Bump when the wording below changes: the card is then shown once more and the new acceptance is recorded. */
export const ACK_VERSION = 1;
export const ACK_TEXT = 'You decide who you message and when. You are responsible for having the right to contact these people and for following the rules that apply to you, including do-not-disturb, anyone who asks you to stop, and platform policies such as WhatsApp\'s. I will show warnings but I will not block you. People who reply STOP are left alone unless you turn that off, and if you do, you are responsible for it.';
export const ACK_BUTTON = 'I understand, continue';

export interface AckRecord { by: string; role: string; at: string; version: number }
export interface SendingSettings {
  mode: SendingMode;
  /** True when the workspace never chose: it follows the default for its kind (free, or guarded for the legacy default workspace). */
  modeIsDefault: boolean;
  paceBursts: boolean;
  /** Default true: a person who asked to stop is excluded. The owner may turn it off (owner or admin, audited); opt-outs are still recorded and warned about. */
  honorOptOuts: boolean;
  ack: AckRecord | null;
  /** The acknowledgement must be shown before the first launch or send: free mode, not the legacy default workspace, and no acceptance of the current text. */
  ackRequired: boolean;
  ackVersion: number;
  ackText: string;
}

export const defaultModeFor = (workspaceId: string): SendingMode => (workspaceId === DEFAULT_WORKSPACE ? 'guarded' : 'free');

async function row(db: Db, ws: string, key: string): Promise<string | null> {
  const r = await scoped(db, ws).query<{ value: string }>(`SELECT value FROM settings WHERE workspace_id=$WS AND key=$1`, [key]);
  return r[0]?.value ?? null;
}
async function put(db: Db, ws: string, key: string, value: string) {
  const s = scoped(db, ws);
  await s.query(`INSERT INTO settings (workspace_id, key, value, is_secret, updated_at) VALUES ($WS,$1,$2,false,now()) ON CONFLICT (workspace_id, key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [key, value]);
  await s.query(`INSERT INTO settings_audit (workspace_id, key, action) VALUES ($WS,$1,'set')`, [key]);
}

export async function readSending(db: Db, ws: string): Promise<SendingSettings> {
  const legacy = ws === DEFAULT_WORKSPACE;
  const raw = await row(db, ws, MODE_KEY);
  const mode: SendingMode = legacy ? 'guarded' : raw === 'free' || raw === 'guarded' ? raw : defaultModeFor(ws);
  const pace = await row(db, ws, PACE_KEY);
  let ack: AckRecord | null = null;
  try {
    const j = JSON.parse((await row(db, ws, ACK_KEY)) ?? 'null');
    if (j && typeof j.by === 'string' && typeof j.at === 'string' && Number.isInteger(j.version)) ack = { by: j.by, role: String(j.role ?? ''), at: j.at, version: j.version };
  } catch { ack = null; }
  return {
    mode, modeIsDefault: legacy || raw === null, paceBursts: pace !== 'false', honorOptOuts: legacy || (await row(db, ws, HONOR_KEY)) !== 'false', ack,
    ackRequired: !legacy && mode === 'free' && ack?.version !== ACK_VERSION, ackVersion: ACK_VERSION, ackText: ACK_TEXT,
  };
}

export async function setSendingMode(db: Db, ws: string, mode: SendingMode): Promise<void> {
  if (ws === DEFAULT_WORKSPACE) throw new Error('the default workspace always uses the safeguards');
  await put(db, ws, MODE_KEY, mode);
}
export async function setHonorOptOuts(db: Db, ws: string, on: boolean): Promise<void> {
  if (ws === DEFAULT_WORKSPACE) throw new Error('the default workspace always honours opt-outs');
  await put(db, ws, HONOR_KEY, on ? 'true' : 'false');
}
export async function setPaceBursts(db: Db, ws: string, on: boolean): Promise<void> { await put(db, ws, PACE_KEY, on ? 'true' : 'false'); }

/** Record one human acceptance of the responsibility note: who, when, which wording. */
export async function recordAck(db: Db, ws: string, o: { userId: string; role: string; at: Date }): Promise<AckRecord> {
  const rec: AckRecord = { by: o.userId, role: o.role, at: o.at.toISOString(), version: ACK_VERSION };
  await put(db, ws, ACK_KEY, JSON.stringify(rec));
  return rec;
}

/** The owner pressed Resume after the WhatsApp error pause: errors before now no longer count towards the circuit breaker. */
export async function resumeWhatsapp(db: Db, ws: string, now: Date): Promise<void> { await put(db, ws, WA_RESUME_KEY, now.toISOString()); }

// ---------------------------------------------------------------------------------------------------------------- warnings

export interface WarningRow extends PolicyWarning { count: number; agentId: string | null; at: string }

/**
 * The warnings the owner has been told about in the last 24 hours: one row per (agent, rule) with how many messages it covered. The
 * engine writes one `policy_warning` event per (agent, rule) per day and raises its `count` for each further message.
 */
export async function recentWarnings(db: Db, ws: string, now: Date, o: { agentId?: string } = {}): Promise<WarningRow[]> {
  const since = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
  const rows = await scoped(db, ws).query<{ ts: string; payload: Record<string, any> }>(
    `SELECT ts, payload FROM events WHERE workspace_id=$WS AND kind='policy_warning' AND ts >= $1::timestamptz ${o.agentId ? `AND payload->>'agentId'=$2` : ''} ORDER BY ts DESC, id DESC LIMIT 200`,
    o.agentId ? [since, o.agentId] : [since]);
  return rows.map((r) => ({
    code: r.payload.code, message: String(r.payload.message ?? ''), advice: String(r.payload.advice ?? ''),
    count: Number(r.payload.count ?? 1), agentId: typeof r.payload.agentId === 'string' ? r.payload.agentId : null, at: new Date(r.ts).toISOString(),
  }));
}

/** One short line for Nimbus and the Agent page: "2 warnings today: 48 messages to numbers on the registry, ...". */
export function warningLine(rows: WarningRow[]): string {
  if (!rows.length) return '';
  const by = new Map<string, WarningRow>();
  for (const r of rows) { const k = by.get(r.code); by.set(r.code, k ? { ...k, count: k.count + r.count } : { ...r }); }
  return [...by.values()].map((r) => `${r.message.replace(/\.$/, '')} (${r.count} ${r.count === 1 ? 'message' : 'messages'})`).join('; ');
}

/** The body of a 409 when the one-time responsibility note has not been accepted yet; null when nothing is needed. */
export async function ackGate(db: Db, ws: string): Promise<{ error: 'acknowledgement_required'; message: string; version: number; text: string; button: string } | null> {
  const st = await readSending(db, ws);
  return st.ackRequired ? { error: 'acknowledgement_required', message: 'Please read and accept the short responsibility note first.', version: ACK_VERSION, text: ACK_TEXT, button: ACK_BUTTON } : null;
}
