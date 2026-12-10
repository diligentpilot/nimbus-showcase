import type { Db } from '../db.js';
import type { ChannelRegistry } from '../channels/registry.js';
import { DEFAULT_WORKSPACE } from '../tenancy/scope.js';
import { Config } from '../settings/config.js';
import { FIELD_BY_KEY, FIELDS, GROUP_TITLES, validateValue, type FieldDef, type GroupId } from '../settings/schema.js';
import { SecretsLocked } from '../settings/store.js';
import type { Actor } from './service.js';

type Env = Record<string, string | undefined>;
export type SettingsResult = { status: number; body: unknown };

/** Channel settings a workspace admin may change. Calls (voice) are read-only: managed by us. */
const WRITABLE_KEYS = new Set([
  ...FIELDS.filter((f) => (f.group === 'email' || f.group === 'whatsapp') && !f.derived && f.key !== 'UNSUBSCRIBE_SECRET' && f.key !== 'PUBLIC_URL').map((f) => f.key),
  'APPROVAL_MODE',
  'GOOGLE_PLACES_API_KEY',
]);
const VIEW_GROUPS: GroupId[] = ['email', 'whatsapp', 'calls', 'safety', 'leads'];
const inView = (f: FieldDef) => !f.derived && (f.key === 'APPROVAL_MODE' || f.key === 'GOOGLE_PLACES_API_KEY' || (f.group !== 'safety' && f.group !== 'business' && f.group !== 'leads' && f.key !== 'PUBLIC_URL' && f.key !== 'UNSUBSCRIBE_SECRET'));
const bad = (status: number, error: string, extra: Record<string, unknown> = {}): SettingsResult => ({ status, body: { ok: false, error, ...extra } });

export function createWorkspaceSettings(o: {
  db: Db; env: () => Env; registry: ChannelRegistry;
  audit: (workspaceId: string | null, actor: Actor, action: string, target?: { type: string; id: string }, meta?: Record<string, unknown>) => Promise<void>;
}) {
  const load = (ws: string) => Config.create(o.db, o.env(), undefined, ws);

  /** Masked view: secrets are reported as set/unset only, never their value. */
  async function view(ws: string, role: string): Promise<SettingsResult> {
    const config = await load(ws);
    const ch = await o.registry.forWorkspace(ws);
    const snap = config.snapshot();
    const groups = VIEW_GROUPS.map((id) => ({
      id, title: GROUP_TITLES[id], readOnly: id === 'calls',
      // (unit 6.6: APPROVAL_MODE shows 'off' for a new business until it saves one)
      fields: FIELDS.filter((f) => f.group === id && inView(f)).map((f) => ({
        key: f.key, label: f.label, type: f.type, secret: !!f.secret, options: f.options ?? null,
        value: f.secret ? null : f.key === 'APPROVAL_MODE' && !snap[f.key]?.isSet && ws !== DEFAULT_WORKSPACE ? 'off' : snap[f.key]?.value ?? null, isSet: snap[f.key]?.isSet ?? false, source: snap[f.key]?.source ?? 'unset',
        writable: WRITABLE_KEYS.has(f.key),
      })),
    })).filter((g) => g.fields.length);
    const live = (c: 'email' | 'whatsapp' | 'voice') => !ch.dryRun[c];
    return { status: 200, body: {
      workspaceId: ws, role, canEdit: role === 'owner' || role === 'admin',
      secretsEditable: config.store.secretsEditable, keyProblem: config.store.keyProblem,
      testMode: o.registry.dryRunOnly || (ch.dryRun.email && ch.dryRun.whatsapp && ch.dryRun.voice),
      channels: { email: { live: live('email') }, whatsapp: { live: live('whatsapp') }, voice: { live: live('voice'), managed: true } },
      groups,
    } };
  }

  async function update(ws: string, actor: Actor, body: Record<string, unknown>): Promise<SettingsResult> {
    if (ws === DEFAULT_WORKSPACE) return bad(409, 'default_workspace_uses_admin_settings');
    const values = body.values && typeof body.values === 'object' && !Array.isArray(body.values) ? body.values as Record<string, unknown> : {};
    const clear = Array.isArray(body.clear) ? body.clear.filter((k): k is string => typeof k === 'string') : [];
    if (!Object.keys(values).length && !clear.length) return bad(400, 'nothing_to_change');
    const confirm = typeof body.confirm === 'string' ? body.confirm : '';
    const errors: { key: string; message: string }[] = [];
    const checked = new Map<string, string>();
    for (const k of [...Object.keys(values), ...clear]) if (!WRITABLE_KEYS.has(k)) errors.push({ key: k, message: 'This setting cannot be changed here.' });
    if (errors.length) return bad(400, 'invalid', { errors });
    for (const [k, raw] of Object.entries(values)) {
      const def = FIELD_BY_KEY.get(k)!;
      const v = validateValue(def, raw);
      if (!v.ok) { errors.push({ key: k, message: v.message }); continue; }
      if (k === 'WHATSAPP_MODE' && v.value === 'baileys') { errors.push({ key: k, message: 'Linked phone is not available for this workspace. Use the official API or off.' }); continue; }
      if (def.confirm?.when(v.value) && confirm !== def.confirm.token) return bad(409, 'confirmation_required', { key: k, message: def.confirm.message });
      checked.set(k, v.value);
    }
    if (errors.length) return bad(400, 'invalid', { errors });
    const config = await load(ws);
    try {
      for (const [k, v] of checked) await config.store.set(k, v);
      for (const k of clear) await config.store.clear(k);
    } catch (e) {
      if (e instanceof SecretsLocked) return bad(409, 'secrets_locked', { message: config.store.keyProblem });
      throw e;
    }
    o.registry.invalidate(ws);
    // Audit rows carry setting names only, never values.
    await o.audit(ws, actor, 'settings.update', { type: 'workspace', id: ws }, { set: [...checked.keys()], cleared: clear });
    return view(ws, 'admin');
  }

  return { view, update, writableKeys: WRITABLE_KEYS };
}
export type WorkspaceSettings = ReturnType<typeof createWorkspaceSettings>;
