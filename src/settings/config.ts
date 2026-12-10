import { randomBytes } from 'node:crypto';
import type { Db } from '../db.js';
import { DEFAULT_WORKSPACE } from '../tenancy/scope.js';
import { loadPlaybook, PLAYBOOK_SYMBOL } from '../agents/index.js';
import { FIELD_BY_KEY, FIELDS, isWhitelisted } from './schema.js';
import { SettingsStore, type Loaded } from './store.js';

type Env = Record<string, string | undefined>;
export type Source = 'saved' | 'server' | 'default' | 'unset';

/**
 * Live effective configuration. Precedence: saved setting (database) > server environment > default.
 * `env` is a Proxy that behaves like process.env but answers whitelisted keys from this object at read time, so code that
 * reads env.X per request or per call sees a saved change at once. Defaults are for display (get()) only: `env` never
 * injects a default, so existing env-only behaviour is unchanged.
 */
export class Config {
  private saved = new Map<string, Loaded>();
  private playbookText: string | null = null;
  readonly env: Env;
  constructor(readonly store: SettingsStore, readonly base: Env, /** Only workspace `default` may fall back to the server's playbook file. */ private readonly serverPlaybook = true) {
    const self = this;
    this.env = new Proxy(base, {
      get(t, p) {
        if (p === PLAYBOOK_SYMBOL) return () => self.playbook();
        if (typeof p !== 'string') return Reflect.get(t, p);
        return self.explicit(p) ?? (FIELD_BY_KEY.get(p)?.derived ? self.derivedValue(p, false) : undefined) ?? (isWhitelisted(p) ? undefined : t[p]);
      },
      has(t, p) { return typeof p === 'string' ? self.explicit(p) !== undefined || p in t : p in t; },
      ownKeys(t) { return [...new Set([...Reflect.ownKeys(t), ...self.saved.keys()])]; },
      getOwnPropertyDescriptor(t, p) {
        if (typeof p === 'string' && self.saved.has(p)) return { value: self.saved.get(p)!.value, enumerable: true, configurable: true, writable: true };
        return Reflect.getOwnPropertyDescriptor(t, p);
      },
      set() { throw new Error('configuration is read-only here; use the settings API'); },
      deleteProperty() { throw new Error('configuration is read-only here; use the settings API'); },
    });
  }

  static async create(db: Db, base: Env, warn?: (m: string) => void, workspaceId?: string): Promise<Config> {
    // The server environment is a fallback for workspace 'default' ONLY. Any other workspace sees just its own stored settings
    // (only the master encryption key is borrowed from the environment, to decrypt that workspace's own secrets).
    const own = workspaceId !== undefined && workspaceId !== DEFAULT_WORKSPACE;
    const c = new Config(new SettingsStore(db, base.SETTINGS_ENCRYPTION_KEY, warn, workspaceId), own ? {} : base, !own);
    await c.reload();
    return c;
  }

  async reload() {
    this.saved = await this.store.loadAll();
    this.playbookText = (await this.store.latestPlaybook())?.text ?? null;
  }

  /** Saved value, else server environment value (whitelisted keys only for the saved part). Empty strings count as unset. */
  explicit(key: string): string | undefined {
    const s = this.saved.get(key);
    if (s) return s.value;
    const b = this.base[key];
    return b !== undefined && b !== '' ? b : undefined;
  }
  get(key: string): string | undefined {
    return this.explicit(key) ?? FIELD_BY_KEY.get(key)?.default;
  }
  source(key: string): Source {
    if (this.saved.has(key)) return 'saved';
    const b = this.base[key];
    if (b !== undefined && b !== '') return 'server';
    return FIELD_BY_KEY.get(key)?.default !== undefined ? 'default' : 'unset';
  }
  hasSaved(key: string) { return this.saved.has(key); }

  /** Effective values for display: secrets are reported as set/unset only. */
  snapshot(): Record<string, { value: string | null; isSet: boolean; source: Source }> {
    const out: Record<string, { value: string | null; isSet: boolean; source: Source }> = {};
    for (const f of FIELDS) {
      if (f.derived) continue;
      const v = this.get(f.key);
      out[f.key] = { value: f.secret ? null : v ?? null, isSet: v !== undefined, source: this.source(f.key) };
    }
    return out;
  }

  /** A plain env object for building adapters: the current effective values with `overrides` applied (null = cleared). */
  effectiveEnv(overrides: Record<string, string | null> = {}): Env {
    const e: Env = { ...this.base };
    const sources = new Set(this.saved.keys());
    for (const [k, v] of this.saved) e[k] = v.value;
    for (const [k, v] of Object.entries(overrides)) {
      if (v === null) { sources.delete(k); if (this.base[k] !== undefined && this.base[k] !== '') e[k] = this.base[k]; else delete e[k]; }
      else { sources.add(k); e[k] = v; }
    }
    for (const k of ['SARVAM_WEBHOOK_URL', 'VOICE_WEBHOOK_URL', 'VOICE_TOOL_BASE_URL'] as const) {
      const d = this.derivedFrom(k, (x) => e[x] || undefined, (x) => sources.has(x), false);
      if (!e[k] && d) e[k] = d;
    }
    Object.defineProperty(e, PLAYBOOK_SYMBOL, { value: () => this.playbook(), enumerable: false });
    return e;
  }

  private derivedFrom(key: string, val: (k: string) => string | undefined, wasSaved: (k: string) => boolean, forDisplay: boolean): string | undefined {
    const pub = val('PUBLIC_URL')?.replace(/\/+$/, '');
    if (!pub) return undefined;
    if (key === 'LEADS_WEBHOOK_URL') return `${pub}/webhooks/leads`;
    const sarvam = key === 'SARVAM_WEBHOOK_URL';
    const secretKey = sarvam ? 'SARVAM_WEBHOOK_SECRET' : 'BOLNA_WEBHOOK_SECRET';
    const secret = val(secretKey);
    if (!secret) return undefined;
    // Only derived into behaviour when the secret was saved from the browser: env-only setups keep their exact behaviour.
    if (!forDisplay && !wasSaved(secretKey)) return undefined;
    const q = encodeURIComponent(secret);
    if (sarvam) return `${pub}/webhooks/sarvam?secret=${q}`;
    return key === 'VOICE_WEBHOOK_URL' ? `${pub}/webhooks/voice?secret=${q}` : `${pub}/voice-tools/${q}`;
  }
  private derivedValue(key: string, forDisplay: boolean) {
    return this.derivedFrom(key, (k) => this.explicit(k), (k) => this.saved.has(k), forDisplay);
  }
  /** Read-only derived value for the API (shown even for env-only setups). */
  displayDerived(key: string): string | null {
    return this.explicit(key) ?? this.derivedValue(key, true) ?? null;
  }

  /** Playbook: newest saved version, else (workspace `default` only) the PLAYBOOK_PATH file, read per call. */
  playbook(): string {
    return this.playbookText ?? this.filePlaybook();
  }
  private filePlaybook(): string {
    return this.serverPlaybook ? loadPlaybook(this.base as NodeJS.ProcessEnv) : '';
  }
  playbookSource(): 'saved' | 'file' | 'none' {
    if (this.playbookText !== null) return 'saved';
    return this.filePlaybook() ? 'file' : 'none';
  }

  async refreshPlaybook() { this.playbookText = (await this.store.latestPlaybook())?.text ?? null; }

  /** Generate a 32-byte hex secret for a `generated` key when none is set anywhere. Returns true if one was created. */
  async ensureGenerated(key: string): Promise<boolean> {
    if (this.explicit(key) !== undefined || !this.store.secretsEditable) return false;
    await this.store.set(key, randomBytes(32).toString('hex'));
    await this.reload();
    return true;
  }
}
