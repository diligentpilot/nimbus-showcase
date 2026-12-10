import type { Db } from '../db.js';
import { DEFAULT_WORKSPACE, scoped, type ScopedDb } from '../tenancy/scope.js';
import { decryptValue, encryptValue, parseKey } from './crypto.js';
import { isWhitelisted, FIELD_BY_KEY } from './schema.js';

export class SecretsLocked extends Error {
  constructor() { super('Keys cannot be saved from the browser because the server has no valid SETTINGS_ENCRYPTION_KEY.'); }
}

export interface Loaded { value: string; secret: boolean }
export const PLAYBOOK_MAX = 20_000;
const KEEP_VERSIONS = 20;

/** Persistent settings. Secrets are AES-256-GCM encrypted; audit rows hold key names and actions only. */
export class SettingsStore {
  private key: Buffer | null;
  readonly unreadable = new Set<string>(); // secret rows that could not be decrypted (wrong or rotated key)
  private db: ScopedDb;
  readonly workspaceId: string;
  constructor(db: Db, encryptionKeyHex: string | undefined, private warn: (m: string) => void = (m) => console.warn(m), workspaceId?: string) {
    this.workspaceId = workspaceId ?? (db as Partial<ScopedDb>).workspaceId ?? DEFAULT_WORKSPACE;
    this.db = scoped(db, this.workspaceId);
    this.key = parseKey(encryptionKeyHex);
  }
  /** AAD binds a ciphertext to its workspace and setting name. */
  aad(name: string) { return `${this.workspaceId}:${name}`; }
  private decrypt(stored: string, name: string): string {
    try { return decryptValue(stored, this.key!, this.aad(name)); } catch (e) {
      // Legacy values (AAD = name only) are accepted for workspace 'default' ONLY.
      if (this.workspaceId !== DEFAULT_WORKSPACE) throw e;
      return decryptValue(stored, this.key!, name);
    }
  }
  get secretsEditable() { return !!this.key; }
  get keyProblem(): string | null {
    return this.key ? null : 'Keys and secrets cannot be saved from the browser yet: the server has no encryption key (SETTINGS_ENCRYPTION_KEY, 64 hex characters). Other settings can still be changed.';
  }

  /** All saved settings, secrets decrypted. A secret that cannot be decrypted reads as unset (warning, never the value). */
  async loadAll(): Promise<Map<string, Loaded>> {
    const rows = await this.db.query<{ key: string; value: string; is_secret: boolean }>('SELECT key, value, is_secret FROM settings WHERE workspace_id=$WS');
    const out = new Map<string, Loaded>();
    this.unreadable.clear();
    for (const r of rows) {
      if (!isWhitelisted(r.key)) continue;
      if (!r.is_secret) { out.set(r.key, { value: r.value, secret: false }); continue; }
      try {
        if (!this.key) throw new Error('no key');
        out.set(r.key, { value: this.decrypt(r.value, r.key), secret: true });
      } catch {
        this.unreadable.add(r.key);
        this.warn(`[settings] saved secret ${r.key} cannot be read with the current SETTINGS_ENCRYPTION_KEY and is treated as unset`);
      }
    }
    return out;
  }

  async set(key: string, value: string): Promise<void> {
    const def = FIELD_BY_KEY.get(key);
    if (!def || def.derived) throw new Error('unknown setting');
    let stored = value;
    if (def.secret) {
      if (!this.key) throw new SecretsLocked();
      stored = encryptValue(value, this.key, this.aad(key)); // always the workspace-bound form: legacy rows are re-encrypted on write
    }
    await this.db.query(
      `INSERT INTO settings (workspace_id, key, value, is_secret, updated_at) VALUES ($WS,$1,$2,$3,now())
       ON CONFLICT (workspace_id, key) DO UPDATE SET value=EXCLUDED.value, is_secret=EXCLUDED.is_secret, updated_at=now()`,
      [key, stored, !!def.secret],
    );
    await this.db.query(`INSERT INTO settings_audit (workspace_id, key, action) VALUES ($WS,$1,'set')`, [key]);
  }

  async clear(key: string): Promise<void> {
    await this.db.query('DELETE FROM settings WHERE workspace_id=$WS AND key=$1', [key]);
    await this.db.query(`INSERT INTO settings_audit (workspace_id, key, action) VALUES ($WS,$1,'clear')`, [key]);
  }

  async rawRow(key: string) {
    return (await this.db.query<{ value: string; is_secret: boolean }>('SELECT value, is_secret FROM settings WHERE workspace_id=$WS AND key=$1', [key]))[0] ?? null;
  }
  /** Put a row back exactly as it was (rollback after a failed multi-key save). No audit row. */
  async restoreRaw(key: string, row: { value: string; is_secret: boolean } | null) {
    if (!row) await this.db.query('DELETE FROM settings WHERE workspace_id=$WS AND key=$1', [key]);
    else await this.db.query(
      `INSERT INTO settings (workspace_id, key, value, is_secret, updated_at) VALUES ($WS,$1,$2,$3,now()) ON CONFLICT (workspace_id, key) DO UPDATE SET value=EXCLUDED.value, is_secret=EXCLUDED.is_secret`,
      [key, row.value, row.is_secret]);
  }

  async audit(key: string, action: 'set' | 'clear') {
    await this.db.query('INSERT INTO settings_audit (workspace_id, key, action) VALUES ($WS,$1,$2)', [key, action]);
  }

  // ----- playbook (newest version is current; the last 20 are kept) -----
  async latestPlaybook(): Promise<{ id: number; text: string } | null> {
    const r = await this.db.query<{ id: string; text: string }>('SELECT id, text FROM playbook_versions WHERE workspace_id=$WS ORDER BY id DESC LIMIT 1');
    return r[0] ? { id: Number(r[0].id), text: r[0].text } : null;
  }
  async playbookVersions(): Promise<{ id: number; at: string; preview: string }[]> {
    const r = await this.db.query<{ id: string; created_at: string; text: string }>('SELECT id, created_at, text FROM playbook_versions WHERE workspace_id=$WS ORDER BY id DESC LIMIT $1', [KEEP_VERSIONS]);
    return r.map((x) => ({ id: Number(x.id), at: new Date(x.created_at).toISOString(), preview: x.text.replace(/\s+/g, ' ').trim().slice(0, 120) }));
  }
  async savePlaybook(text: string): Promise<number> {
    const r = await this.db.query<{ id: string }>('INSERT INTO playbook_versions (workspace_id, text) VALUES ($WS,$1) RETURNING id', [text]);
    await this.db.query('DELETE FROM playbook_versions WHERE workspace_id=$WS AND id NOT IN (SELECT id FROM playbook_versions WHERE workspace_id=$WS ORDER BY id DESC LIMIT $1)', [KEEP_VERSIONS]);
    await this.audit('playbook', 'set');
    return Number(r[0]!.id);
  }
  async restorePlaybook(id: number): Promise<number | null> {
    const r = await this.db.query<{ text: string }>('SELECT text FROM playbook_versions WHERE workspace_id=$WS AND id=$1', [id]);
    return r[0] ? this.savePlaybook(r[0].text) : null;
  }
}
