import type { Db } from '../db.js';
import { scoped } from '../tenancy/scope.js';
import { decryptValue, encryptValue, parseKey } from '../settings/crypto.js';
import { SecretsLocked } from '../settings/store.js';

// Per-workspace voice profiles (unit 7.1): which Sarvam voice agent (app) a workspace uses, and how to reach Sarvam for it.
// Written only by the operator CLI (`npm run voice`); the user interface shows them read-only. A workspace may have several
// ("the Hindi reminder agent", "the sales agent") and one default. Every query here carries $WS, so a workspace can never read another's.
// The Sarvam API key is either the platform key from the server environment ('platform') or one stored encrypted for this workspace ('own').

type Env = Record<string, string | undefined>;
const E164 = /^\+[1-9]\d{7,14}$/;
const TAG = /^[a-z0-9][a-z0-9_-]{0,29}$/;

export interface VoiceProfile {
  name: string;
  provider: 'sarvam';
  appId: string;
  appVersion: number;
  connectionId: string;
  agentPhoneNumber: string;
  orgId: string | null;
  sarvamWorkspaceId: string | null;
  apiKeyRef: 'platform' | 'own';
  /** True when an own key is stored (the key itself is never returned). */
  hasOwnKey: boolean;
  purpose: string[];
  /** The input variables this Sarvam app defines; only these are sent with a call. null = send all of ours. */
  inputVariables: string[] | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface VoiceProfileInput {
  name: string;
  appId: string;
  appVersion?: number;
  connectionId: string;
  agentPhoneNumber: string;
  orgId?: string | null;
  sarvamWorkspaceId?: string | null;
  apiKeyRef?: 'platform' | 'own';
  /** Plain text of an own key. Only the CLI passes it, from an environment variable or stdin. Never logged. */
  apiKey?: string;
  purpose?: string[];
  /** The variables the Sarvam app defines (names). null or unset = send all. */
  inputVariables?: string[] | null;
  isDefault?: boolean;
}

export type ProfileCheck = { ok: true; value: Required<Omit<VoiceProfileInput, 'apiKey'>> & { apiKey?: string } } | { ok: false; errors: string[] };

const clean = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f<>"]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n) : '');
export const maskNumber = (n: string | null | undefined): string => {
  if (!n) return '';
  const digits = n.replace(/[^\d+]/g, '');
  return digits.length <= 6 ? '••••' : `${digits.slice(0, 3)}••••${digits.slice(-4)}`;
};

export function validateProfileInput(raw: VoiceProfileInput): ProfileCheck {
  const errors: string[] = [];
  const name = clean(raw.name, 60);
  if (!name) errors.push('name is required (for example "Hindi reminder")');
  const appId = clean(raw.appId, 120);
  if (!appId) errors.push('app id is required');
  const version = raw.appVersion === undefined ? 1 : Number(raw.appVersion);
  if (!Number.isInteger(version) || version < 1) errors.push('app version must be a whole number, 1 or more');
  const connectionId = clean(raw.connectionId, 120);
  if (!connectionId) errors.push('connection id is required');
  const number = clean(raw.agentPhoneNumber, 20).replace(/[\s-]/g, '');
  if (!E164.test(number)) errors.push('the agent phone number must be in E.164 format, like +918012345678');
  const purpose = [...new Set((raw.purpose ?? []).map((t) => String(t).trim().toLowerCase()).filter(Boolean))];
  if (purpose.length > 8) errors.push('at most 8 purpose tags');
  for (const t of purpose) if (!TAG.test(t)) errors.push(`purpose tag "${t.slice(0, 30)}" must be lowercase letters, digits, - or _`);
  let inputVariables: string[] | null = null;
  if (raw.inputVariables !== undefined && raw.inputVariables !== null) {
    inputVariables = [...new Set(raw.inputVariables.map((t) => String(t).trim()).filter(Boolean))];
    if (inputVariables.length > 60) errors.push('at most 60 input variables');
    for (const t of inputVariables) if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(t)) errors.push(`variable name "${t.slice(0, 30)}" must be letters, digits or _ and start with a letter`);
  }
  const ref = raw.apiKeyRef ?? (raw.apiKey ? 'own' : 'platform');
  if (ref !== 'platform' && ref !== 'own') errors.push('key source must be platform or own');
  if (ref === 'platform' && raw.apiKey) errors.push('a platform-key profile cannot also carry an own key');
  const orgId = raw.orgId ? clean(raw.orgId, 120) : null;
  const sarvamWorkspaceId = raw.sarvamWorkspaceId ? clean(raw.sarvamWorkspaceId, 120) : null;
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { name, appId, appVersion: version, connectionId, agentPhoneNumber: number, orgId, sarvamWorkspaceId, apiKeyRef: ref as 'platform' | 'own', purpose, inputVariables, isDefault: raw.isDefault === true, ...(raw.apiKey ? { apiKey: raw.apiKey } : {}) } };
}

const iso = (v: unknown) => new Date(v as string).toISOString();
function rowToProfile(r: any): VoiceProfile {
  return {
    name: r.name, provider: 'sarvam', appId: r.app_id, appVersion: Number(r.app_version), connectionId: r.connection_id, agentPhoneNumber: r.agent_phone_number,
    orgId: r.org_id ?? null, sarvamWorkspaceId: r.sarvam_workspace_id ?? null, apiKeyRef: r.api_key_ref, hasOwnKey: !!r.api_key_enc,
    purpose: Array.isArray(r.purpose) ? r.purpose.map(String) : [], inputVariables: Array.isArray(r.input_variables) ? r.input_variables.map(String) : null, isDefault: !!r.is_default, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}

export class VoiceProfiles {
  private key: Buffer | null;
  constructor(private db: Db, encryptionKeyHex: string | undefined) { this.key = parseKey(encryptionKeyHex); }

  private aad(ws: string, name: string) { return `${ws}:voice_profile:${name}:api_key`; }
  get secretsEditable() { return !!this.key; }

  async list(ws: string): Promise<VoiceProfile[]> {
    return (await scoped(this.db, ws).query(`SELECT * FROM voice_profiles WHERE workspace_id=$WS ORDER BY is_default DESC, created_at, name`)).map(rowToProfile);
  }
  async get(ws: string, name: string): Promise<VoiceProfile | null> {
    const r = await scoped(this.db, ws).query(`SELECT * FROM voice_profiles WHERE workspace_id=$WS AND lower(name)=lower($1)`, [name.trim()]);
    return r[0] ? rowToProfile(r[0]) : null;
  }
  /** The profile named, else the default, else (when only one exists) that one. Null when none. */
  async resolve(ws: string, name?: string | null): Promise<VoiceProfile | null> {
    if (name && name.trim()) return this.get(ws, name);
    const all = await this.list(ws);
    return all.find((p) => p.isDefault) ?? (all.length === 1 ? all[0]! : null);
  }
  /** The decrypted own key of a profile, or null (no own key, or it cannot be read with the current encryption key). */
  async ownKey(ws: string, name: string): Promise<string | null> {
    const r = (await scoped(this.db, ws).query<{ api_key_enc: string | null }>(`SELECT api_key_enc FROM voice_profiles WHERE workspace_id=$WS AND name=$1`, [name]))[0];
    if (!r?.api_key_enc || !this.key) return null;
    try { return decryptValue(r.api_key_enc, this.key, this.aad(ws, name)); } catch { return null; }
  }

  /** Creates or replaces (by case-insensitive name) a profile. A key is stored only for apiKeyRef 'own'; leaving it out keeps the stored one. */
  async upsert(ws: string, input: VoiceProfileInput, now = new Date()): Promise<{ ok: true; profile: VoiceProfile; created: boolean } | { ok: false; errors: string[] }> {
    const v = validateProfileInput(input);
    if (!v.ok) return v;
    const p = v.value;
    const db = scoped(this.db, ws);
    const existing = await this.get(ws, p.name);
    const name = existing?.name ?? p.name;
    let enc: string | null | undefined; // undefined = keep
    if (p.apiKeyRef === 'platform') enc = null;
    else if (p.apiKey) {
      if (!this.key) throw new SecretsLocked();
      enc = encryptValue(p.apiKey, this.key, this.aad(ws, name));
    } else if (!existing?.hasOwnKey) return { ok: false, errors: ['an own key profile needs a key (pass it through an environment variable or stdin)'] };
    const others = (await this.list(ws)).filter((x) => x.name !== name);
    const makeDefault = p.isDefault || !others.some((x) => x.isDefault);
    if (makeDefault) await db.query(`UPDATE voice_profiles SET is_default=false WHERE workspace_id=$WS AND name<>$1 AND is_default`, [name]);
    await db.query(
      `INSERT INTO voice_profiles (workspace_id, name, provider, app_id, app_version, connection_id, agent_phone_number, org_id, sarvam_workspace_id, api_key_ref, api_key_enc, purpose, is_default, created_at, updated_at, input_variables)
       VALUES ($WS,$1,'sarvam',$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12::timestamptz,$12::timestamptz,$13::jsonb)
       ON CONFLICT (workspace_id, name) DO UPDATE SET app_id=EXCLUDED.app_id, app_version=EXCLUDED.app_version, connection_id=EXCLUDED.connection_id, agent_phone_number=EXCLUDED.agent_phone_number,
         org_id=EXCLUDED.org_id, sarvam_workspace_id=EXCLUDED.sarvam_workspace_id, api_key_ref=EXCLUDED.api_key_ref,
         api_key_enc=${enc === undefined ? 'voice_profiles.api_key_enc' : 'EXCLUDED.api_key_enc'}, purpose=EXCLUDED.purpose, input_variables=EXCLUDED.input_variables,
         is_default=voice_profiles.is_default OR EXCLUDED.is_default, updated_at=EXCLUDED.updated_at`,
      [name, p.appId, p.appVersion, p.connectionId, p.agentPhoneNumber, p.orgId, p.sarvamWorkspaceId, p.apiKeyRef, enc === undefined ? null : enc, JSON.stringify(p.purpose), makeDefault, now.toISOString(), p.inputVariables ? JSON.stringify(p.inputVariables) : null],
    );
    return { ok: true, profile: (await this.get(ws, name))!, created: !existing };
  }

  /** Removes a profile. When it was the default, the oldest remaining one becomes the default. */
  async remove(ws: string, name: string): Promise<boolean> {
    const p = await this.get(ws, name);
    if (!p) return false;
    const db = scoped(this.db, ws);
    await db.query(`DELETE FROM voice_profiles WHERE workspace_id=$WS AND name=$1`, [p.name]);
    if (p.isDefault) await db.query(`UPDATE voice_profiles SET is_default=true WHERE workspace_id=$WS AND name=(SELECT name FROM voice_profiles WHERE workspace_id=$WS ORDER BY created_at, name LIMIT 1)`);
    return true;
  }

  async setDefault(ws: string, name: string): Promise<boolean> {
    const p = await this.get(ws, name);
    if (!p) return false;
    const db = scoped(this.db, ws);
    await db.query(`UPDATE voice_profiles SET is_default=false WHERE workspace_id=$WS AND is_default AND name<>$1`, [p.name]);
    await db.query(`UPDATE voice_profiles SET is_default=true, updated_at=now() WHERE workspace_id=$WS AND name=$1`, [p.name]);
    return true;
  }
}

// ---------------------------------------------------------------------------------------------------------------- readiness

export interface ProfileReadiness { ready: boolean; /** What is missing, for the operator (never shown to the owner as is). */ problems: string[] }

/** Whether calls for this profile can really go out: a key (platform or own), the Sarvam org and workspace ids, the webhook secret and a public URL. */
export function profileReadiness(p: VoiceProfile, env: Env): ProfileReadiness {
  const problems: string[] = [];
  if (p.apiKeyRef === 'platform' && !env.SARVAM_API_KEY) problems.push('SARVAM_API_KEY is not set on the server');
  if (p.apiKeyRef === 'own' && !p.hasOwnKey) problems.push('no own key is stored for this profile');
  if (p.apiKeyRef === 'own' && !parseKey(env.SETTINGS_ENCRYPTION_KEY)) problems.push('SETTINGS_ENCRYPTION_KEY is missing, so the own key cannot be read');
  if (!(p.orgId || env.SARVAM_ORG_ID)) problems.push('no Sarvam org id (profile --org-id or SARVAM_ORG_ID)');
  if (!(p.sarvamWorkspaceId || env.SARVAM_WORKSPACE_ID)) problems.push('no Sarvam workspace id (profile --sarvam-workspace-id or SARVAM_WORKSPACE_ID)');
  if (!env.SARVAM_WEBHOOK_SECRET) problems.push('SARVAM_WEBHOOK_SECRET is not set, so call outcomes would be rejected');
  if (!env.PUBLIC_URL) problems.push('PUBLIC_URL is not set, so Sarvam has no webhook address');
  return { ready: problems.length === 0, problems };
}

export interface VoiceStatus {
  /** ready = at least one profile can really place calls; incomplete = a profile exists but something is missing; none = no profile. */
  state: 'ready' | 'incomplete' | 'none';
  profiles: { name: string; numberMasked: string; isDefault: boolean; purpose: string[]; keySource: 'platform' | 'own'; ready: boolean }[];
  /** The default (or only) profile, when there is one. */
  primary: { name: string; numberMasked: string } | null;
  problems: string[];
  callsToday: number;
  queuedToday: number;
  failuresToday: number;
  lastCallAt: string | null;
  lastFailure: { at: string; reason: string } | null;
}

/** Truthful voice status for one workspace, from its profiles and recorded calls. The platform's own (default) workspace is not covered here. */
export async function voiceStatus(db: Db, env: Env, ws: string, dayStart: Date): Promise<VoiceStatus> {
  const profiles = await new VoiceProfiles(db, env.SETTINGS_ENCRYPTION_KEY).list(ws);
  const sdb = scoped(db, ws);
  const rows = profiles.map((p) => ({ p, r: profileReadiness(p, env) }));
  const primary = profiles.find((p) => p.isDefault) ?? profiles[0] ?? null;
  const primaryReady = primary ? rows.find((x) => x.p.name === primary.name)!.r : null;
  const state: VoiceStatus['state'] = !profiles.length ? 'none' : rows.some((x) => x.r.ready) ? 'ready' : 'incomplete';
  const n = async (kind: string) => Number((await sdb.query(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND channel='voice' AND kind=$1 AND ts >= $2::timestamptz`, [kind, dayStart.toISOString()]))[0].n);
  const [placed, queued, ended] = [await n('call_placed'), await n('call_queued'), await n('call_ended')];
  void ended;
  const fails = await sdb.query<{ ts: unknown; kind: string; payload: any }>(
    `SELECT ts, kind, payload FROM events WHERE workspace_id=$WS AND channel='voice' AND ((kind='call_ended' AND payload->>'outcome' = 'failed') OR (kind='error' AND payload->>'where'='voice_campaign')) ORDER BY ts DESC LIMIT 20`);
  const todayFails = fails.filter((f) => new Date(f.ts as string).getTime() >= dayStart.getTime()).length;
  const last = (await sdb.query<{ t: unknown }>(`SELECT max(ts) AS t FROM events WHERE workspace_id=$WS AND channel='voice' AND kind IN ('call_placed','call_queued','call_ended')`))[0]?.t;
  const f0 = fails[0];
  return {
    state,
    profiles: rows.map(({ p, r }) => ({ name: p.name, numberMasked: maskNumber(p.agentPhoneNumber), isDefault: p.isDefault, purpose: p.purpose, keySource: p.apiKeyRef, ready: r.ready })),
    primary: primary ? { name: primary.name, numberMasked: maskNumber(primary.agentPhoneNumber) } : null,
    problems: primaryReady && !primaryReady.ready ? primaryReady.problems : [],
    callsToday: placed + queued, queuedToday: queued, failuresToday: todayFails,
    lastCallAt: last ? new Date(last as string).toISOString() : null,
    lastFailure: f0 ? { at: new Date(f0.ts as string).toISOString(), reason: f0.kind === 'error' ? 'A call could not be placed' : 'A call could not connect' } : null,
  };
}
