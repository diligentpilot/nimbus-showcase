import { randomBytes } from 'node:crypto';
import type { Config } from './config.js';
import { DEPENDS, FIELDS, FIELD_BY_KEY, GROUP_TITLES, validateValue, type GroupId } from './schema.js';
import { PLAYBOOK_MAX, SecretsLocked } from './store.js';
import { ProvisionError, brandSlug, provisionResources, publicUrlProblem } from './ea-connect.js';
import { EA_DEFAULT_BASE_URL, eaConfig } from '../channels/emailingagents.js';
import { runEaCheck } from '../cli/ea-check.js';

type Env = Record<string, string | undefined>;
export type ApiResult = { status: number; body: unknown };
export type Applied = Record<'email' | 'whatsapp' | 'calls' | 'safety', { live: boolean; detail: string }>;

/** What the settings API needs from the running server. All swaps are serialised and atomic inside the runtime. */
export interface RuntimeApi {
  /** Run `fn` after every earlier reconfiguration has finished. */
  serial<T>(fn: () => Promise<T>): Promise<T>;
  /** Build the new running parts from a candidate env WITHOUT touching anything. Throws a plain Error when impossible. */
  prepare(candidate: Env, changed: string[]): Promise<unknown>;
  /** Swap the prepared parts in (between sends), then start/stop Baileys. Returns the live summary. */
  commit(prepared: unknown): Promise<Applied>;
  applied(): Applied;
  whatsappConnect(): Promise<{ ok: boolean; mode: string; state: string; error?: string; status?: number }>;
  whatsappDisconnect(): Promise<{ ok: boolean }>;
  fetch: typeof fetch;
}

export interface SettingsCtx {
  config: Config;
  runtime: RuntimeApi;
  readBody(max: number): Promise<string>;
  host?: { proto?: string; host?: string };
}

export const SETTINGS_BODY_MAX = 64 * 1024;
export const PLAYBOOK_BODY_MAX = 96 * 1024;
const WRITES_PER_MINUTE = 30;
const writeTimes = new WeakMap<object, number[]>();
const ok = (body: unknown, status = 200): ApiResult => ({ status, body });
const bad = (status: number, error: string): ApiResult => ({ status, body: { ok: false, error } });
const errors = (list: { key: string; message: string }[]): ApiResult => ({ status: 400, body: { ok: false, errors: list } });

export class TooLarge extends Error {}

function rateLimited(c: Config): boolean {
  const now = Date.now();
  const t = (writeTimes.get(c) ?? []).filter((x) => now - x < 60_000);
  if (t.length >= WRITES_PER_MINUTE) { writeTimes.set(c, t); return true; }
  writeTimes.set(c, [...t, now]);
  return false;
}

async function json(ctx: SettingsCtx, max: number): Promise<{ b: any } | ApiResult> {
  let raw: string;
  try { raw = await ctx.readBody(max); } catch (e) { return e instanceof TooLarge ? bad(413, `That request is too large (limit ${Math.round(max / 1024)} KB).`) : bad(400, 'Could not read the request.'); }
  try { const b = JSON.parse(raw || '{}'); return b && typeof b === 'object' && !Array.isArray(b) ? { b } : bad(400, 'Send a JSON object.'); } catch { return bad(400, 'invalid json'); }
}
const isResult = (x: any): x is ApiResult => typeof x?.status === 'number' && 'body' in x;

function typed(key: string, v: string | undefined): string | number | boolean | null {
  if (v === undefined) return null;
  const t = FIELD_BY_KEY.get(key)!.type;
  return t === 'number' ? Number(v) : t === 'bool' ? v === 'true' : v;
}

function suggestion(ctx: SettingsCtx): string | undefined {
  const h = ctx.host?.host?.split(',')[0]?.trim();
  if (!h || ctx.config.explicit('PUBLIC_URL')) return undefined;
  if (/^(localhost|127\.|\[::1\]|0\.0\.0\.0)/i.test(h)) return undefined;
  const proto = ctx.host?.proto === 'http' ? 'http' : 'https';
  const v = validateValue(FIELD_BY_KEY.get('PUBLIC_URL')!, `${proto}://${h}`);
  return v.ok ? v.value : undefined;
}

export function buildSettingsView(ctx: SettingsCtx) {
  const { config } = ctx;
  const st = config.store;
  const groups = (Object.keys(GROUP_TITLES) as GroupId[]).map((id) => ({
    id, title: GROUP_TITLES[id],
    fields: FIELDS.filter((f) => f.group === id).map((f) => {
      if (f.derived) {
        const v = config.displayDerived(f.key);
        return { key: f.key, label: f.label, help: f.help, type: 'readonly' as const, value: v, isSet: v !== null, source: (v ? 'default' : 'unset') as string, sensitive: f.key !== 'LEADS_WEBHOOK_URL' };
      }
      const eff = config.explicit(f.key);
      return {
        key: f.key, label: f.label, help: f.help, type: f.type,
        ...(f.options ? { options: f.options } : {}), ...(f.min !== undefined ? { min: f.min } : {}), ...(f.max !== undefined ? { max: f.max } : {}),
        ...(f.placeholder ? { placeholder: f.placeholder } : {}),
        value: f.secret ? null : typed(f.key, config.get(f.key)),
        isSet: eff !== undefined, source: config.source(f.key),
        confirm: f.confirm ? { token: f.confirm.token, message: f.confirm.message } : null,
        ...(f.generated ? { generated: true } : {}),
      };
    }),
  }));
  const reasons: string[] = [];
  if (st.keyProblem) reasons.push(st.keyProblem);
  if (st.unreadable.size) reasons.push(`${st.unreadable.size} saved key${st.unreadable.size > 1 ? 's' : ''} could not be read with the current encryption key and ${st.unreadable.size > 1 ? 'are' : 'is'} treated as not set: ${[...st.unreadable].join(', ')}. Enter ${st.unreadable.size > 1 ? 'them' : 'it'} again.`);
  const sug = suggestion(ctx);
  return {
    editable: true, secretsEditable: st.secretsEditable,
    ...(reasons.length ? { reason: reasons.join(' ') } : {}),
    ...(sug ? { publicUrlSuggestion: sug } : {}),
    ...(st.unreadable.size ? { unreadable: [...st.unreadable] } : {}),
    groups,
  };
}

function touches(keys: Iterable<string>, group: readonly string[]) { for (const k of keys) if (group.includes(k)) return true; return false; }

/** Save values (validated) and apply them live. Used by PUT and by generate-secret. */
async function saveAndApply(ctx: SettingsCtx, overrides: Record<string, string | null>, changed: string[]): Promise<{ applied: Applied } | { error: string }> {
  const { config, runtime } = ctx;
  const st = config.store;
  return runtime.serial(async () => {
    let prepared: unknown;
    try { prepared = await runtime.prepare(config.effectiveEnv(overrides), changed); }
    catch (e) { return { error: `Not saved: ${(e as Error).message}. The previous settings are still running.` }; }
    const before = new Map<string, { value: string; is_secret: boolean } | null>();
    try {
      for (const k of Object.keys(overrides)) before.set(k, await st.rawRow(k));
      for (const [k, v] of Object.entries(overrides)) { if (v === null) await st.clear(k); else await st.set(k, v); }
    } catch (e) {
      for (const [k, row] of before) { try { await st.restoreRaw(k, row); } catch { /* best effort */ } }
      await config.reload().catch(() => undefined);
      return { error: e instanceof SecretsLocked ? e.message : 'The settings could not be saved. Nothing was changed.' };
    }
    await config.reload();
    return { applied: await runtime.commit(prepared) };
  });
}

function generatedNeeds(config: Config, cand: Record<string, string | null>, requested: string[]): string[] {
  if (!config.store.secretsEditable) return [];
  const eff = (k: string) => (k in cand ? cand[k] ?? config.base[k] : config.explicit(k)) || undefined;
  const need: string[] = [];
  if (touches(requested, DEPENDS.email) && !eff('UNSUBSCRIBE_SECRET')) need.push('UNSUBSCRIBE_SECRET');
  if (requested.some((k) => FIELD_BY_KEY.get(k)?.group === 'calls')) {
    const sec = eff('VOICE_PROVIDER') === 'sarvam' ? 'SARVAM_WEBHOOK_SECRET' : 'BOLNA_WEBHOOK_SECRET';
    if (!eff(sec)) need.push(sec);
  }
  return need;
}

export async function handleSettingsApi(ctx: SettingsCtx, method: string, seg: string[]): Promise<ApiResult | null> {
  const { config } = ctx;
  const st = config.store;
  const isSettings = seg[0] === 'settings';
  const isPlaybook = seg[0] === 'playbook';
  if (!isSettings && !isPlaybook) return null;

  // ---------- GET /admin/settings ----------
  if (method === 'GET' && isSettings && seg.length === 1) return ok(buildSettingsView(ctx));

  // ---------- PUT /admin/settings ----------
  if (method === 'PUT' && isSettings && seg.length === 1) {
    if (rateLimited(config)) return bad(429, 'Too many changes in a minute. Wait a little, then try again.');
    const r = await json(ctx, SETTINGS_BODY_MAX); if (isResult(r)) return r;
    const values = r.b.values;
    if (!values || typeof values !== 'object' || Array.isArray(values)) return errors([{ key: '', message: 'Send { "values": { ... } }.' }]);
    const confirm: string[] = Array.isArray(r.b.confirm) ? r.b.confirm.filter((x: unknown) => typeof x === 'string') : [];
    const errs: { key: string; message: string }[] = [];
    const cand: Record<string, string | null> = {};
    for (const [key, raw] of Object.entries(values as Record<string, unknown>)) {
      const def = FIELD_BY_KEY.get(key);
      if (!def) { errs.push({ key, message: 'That setting does not exist or cannot be changed here.' }); continue; }
      if (def.derived) { errs.push({ key, message: `${def.label} is read-only.` }); continue; }
      if (raw === null) {
        if (key === 'UNSUBSCRIBE_SECRET' && config.explicit(key)) errs.push({ key, message: 'The unsubscribe secret cannot be removed: unsubscribe links already sent depend on it.' });
        else cand[key] = null;
        continue;
      }
      if (def.secret && !st.secretsEditable) { errs.push({ key, message: st.keyProblem! }); continue; }
      if (key === 'UNSUBSCRIBE_SECRET' && config.explicit(key)) { errs.push({ key, message: 'The unsubscribe secret cannot be replaced: unsubscribe links already sent depend on it.' }); continue; }
      const v = validateValue(def, raw);
      if (!v.ok) errs.push({ key, message: v.message }); else cand[key] = v.value;
    }
    const eff = (k: string) => (k in cand ? cand[k] ?? config.base[k] : config.explicit(k)) || FIELD_BY_KEY.get(k)?.default;
    if ('CONTACT_WINDOW_START' in cand || 'CONTACT_WINDOW_END' in cand) {
      const s = Number(eff('CONTACT_WINDOW_START')), e = Number(eff('CONTACT_WINDOW_END'));
      if (Number.isFinite(s) && Number.isFinite(e) && s >= e && !errs.some((x) => x.key.startsWith('CONTACT_WINDOW'))) errs.push({ key: 'CONTACT_WINDOW_END', message: 'Contact hours must end after they start.' });
    }
    for (const [key, v] of Object.entries(cand)) {
      const def = FIELD_BY_KEY.get(key)!;
      if (v !== null && def.confirm?.when(v) && config.explicit(key) !== v && (config.get(key) ?? '') !== v && !confirm.includes(def.confirm.token)) {
        errs.push({ key, message: `${def.confirm.message} (confirmation "${def.confirm.token}" is missing)` });
      }
    }
    if (errs.length) return errors(errs);

    for (const k of generatedNeeds(config, cand, Object.keys(cand))) cand[k] = randomBytes(32).toString('hex');
    const changed = Object.keys(cand).filter((k) => (cand[k] === null ? config.hasSaved(k) : config.hasSaved(k) ? config.explicit(k) !== cand[k] : true));
    const overrides: Record<string, string | null> = {};
    for (const k of changed) overrides[k] = cand[k]!;
    if (!changed.length) return ok({ ok: true, changed: [], applied: ctx.runtime.applied() });
    const res = await saveAndApply(ctx, overrides, changed);
    if ('error' in res) return errors([{ key: '', message: res.error }]);
    return ok({ ok: true, changed, applied: res.applied });
  }

  // ---------- POST /admin/settings/generate-secret ----------
  if (method === 'POST' && isSettings && seg.length === 2 && seg[1] === 'generate-secret') {
    if (rateLimited(config)) return bad(429, 'Too many changes in a minute. Wait a little, then try again.');
    const r = await json(ctx, SETTINGS_BODY_MAX); if (isResult(r)) return r;
    const key = typeof r.b.key === 'string' ? r.b.key : '';
    const def = FIELD_BY_KEY.get(key);
    if (!def?.generated) return bad(400, 'That setting cannot be generated.');
    if (!st.secretsEditable) return bad(409, st.keyProblem!);
    if (key === 'UNSUBSCRIBE_SECRET' && config.explicit(key)) return bad(409, 'The unsubscribe secret is already set and cannot be replaced: unsubscribe links already sent depend on it.');
    const res = await saveAndApply(ctx, { [key]: randomBytes(32).toString('hex') }, [key]);
    if ('error' in res) return bad(500, res.error);
    return ok({ ok: true, isSet: true });
  }

  // ---------- POST /admin/settings/email/connect ----------
  if (method === 'POST' && isSettings && seg.length === 3 && seg[1] === 'email' && seg[2] === 'connect') return connectEmail(ctx);

  // ---------- WhatsApp connect / disconnect ----------
  if (method === 'POST' && isSettings && seg.length === 3 && seg[1] === 'whatsapp' && (seg[2] === 'connect' || seg[2] === 'disconnect')) {
    const r = await json(ctx, SETTINGS_BODY_MAX); if (isResult(r)) return r;
    if (seg[2] === 'disconnect') return ok(await ctx.runtime.whatsappDisconnect());
    const c = await ctx.runtime.whatsappConnect();
    if (!c.ok) return { status: c.status ?? 409, body: { ok: false, error: c.error, mode: c.mode, state: c.state } };
    return ok({ ok: true, mode: c.mode, state: c.state });
  }

  // ---------- playbook ----------
  if (isPlaybook) {
    if (method === 'GET' && seg.length === 1) {
      return ok({ text: config.playbook(), source: config.playbookSource(), versions: await st.playbookVersions() });
    }
    if (method === 'PUT' && seg.length === 1) {
      if (rateLimited(config)) return bad(429, 'Too many changes in a minute. Wait a little, then try again.');
      const r = await json(ctx, PLAYBOOK_BODY_MAX); if (isResult(r)) return r;
      const text = r.b.text;
      if (typeof text !== 'string' || !text.trim()) return bad(400, 'Write the playbook text first.');
      if (text.length > PLAYBOOK_MAX) return bad(400, `The playbook is too long (limit ${PLAYBOOK_MAX} characters).`);
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return bad(400, 'The playbook contains characters that are not allowed.');
      const id = await st.savePlaybook(text);
      await config.refreshPlaybook();
      return ok({ ok: true, id });
    }
    if (method === 'POST' && seg.length === 2 && seg[1] === 'restore') {
      if (rateLimited(config)) return bad(429, 'Too many changes in a minute. Wait a little, then try again.');
      const r = await json(ctx, SETTINGS_BODY_MAX); if (isResult(r)) return r;
      const id = Number(r.b.id);
      if (!Number.isInteger(id) || id < 1) return bad(400, 'Choose a version to restore.');
      const nid = await st.restorePlaybook(id);
      if (nid === null) return bad(404, 'That version no longer exists.');
      await config.refreshPlaybook();
      return ok({ ok: true });
    }
  }
  return null;
}

// ---------- emailingagents one-click connect ----------
async function connectEmail(ctx: SettingsCtx): Promise<ApiResult> {
  const { config, runtime } = ctx;
  const st = config.store;
  if (rateLimited(config)) return bad(429, 'Too many changes in a minute. Wait a little, then try again.');
  const r = await json(ctx, SETTINGS_BODY_MAX); if (isResult(r)) return r;
  const steps: { name: string; status: 'done' | 'skipped' | 'failed'; detail: string }[] = [];
  const fail = (status: number, msg: string, extra: object = {}) => ({ status, body: { ok: false, error: msg, steps, email: { live: !runtime.applied().email.live ? false : true }, ...extra } });
  const adminKey = typeof r.b.adminKey === 'string' ? r.b.adminKey.trim() : '';
  const secrets = new Set<string>();
  if (adminKey) secrets.add(adminKey);
  const redact = (s: string) => { let x = s; for (const sec of secrets) if (sec.length >= 6) x = x.split(sec).join('[redacted]'); return x.replace(/\bam_[A-Za-z0-9]{6,}/g, 'am_[redacted]').replace(/\bwhsec_[A-Za-z0-9+/=_-]{6,}/g, 'whsec_[redacted]'); };
  if (!adminKey.startsWith('am_') || /\s/.test(adminKey)) return bad(400, 'That does not look like an emailingagents admin key (they start with am_). Create an organization-scope key in the emailingagents dashboard and paste it here.');
  const brand = typeof r.b.brand === 'string' ? r.b.brand.trim() : '';
  if (!brand || brand.length > 80 || /[\u0000-\u001f\u007f]/.test(brand) || !brandSlug(brand)) return bad(400, 'Enter your brand name (letters or digits, up to 80 characters).');
  const username = (typeof r.b.username === 'string' && r.b.username.trim() ? r.b.username.trim() : 'outreach').toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(username)) return bad(400, 'The inbox name may contain only letters, digits, dot, dash and underscore.');
  let publicUrl = config.explicit('PUBLIC_URL')?.trim().replace(/\/+$/, '') ?? '';
  let publicFromBody = false;
  if (r.b.publicUrl !== undefined && r.b.publicUrl !== null && r.b.publicUrl !== '') {
    const v = validateValue(FIELD_BY_KEY.get('PUBLIC_URL')!, r.b.publicUrl);
    if (!v.ok) return bad(400, v.message);
    publicFromBody = v.value !== publicUrl; publicUrl = v.value;
  }
  const problem = publicUrlProblem(publicUrl || undefined);
  if (problem) return bad(400, problem.replace('in the env file', 'in Setup'));
  if (!st.secretsEditable) return bad(409, st.keyProblem!);
  const baseCfg = eaConfig({ EA_BASE_URL: config.base.EA_BASE_URL?.trim() || EA_DEFAULT_BASE_URL });
  if (baseCfg.problems.some((p) => p.includes('EA_BASE_URL'))) return bad(400, 'The emailingagents server address configured on the server is not allowed (use https).');

  const lines: string[] = [];
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const changedKeys = new Set<string>();
  return runtime.serial(async () => {
    try {
      const write = async (k: string, v: string) => {
        const def = FIELD_BY_KEY.get(k)!;
        const val = validateValue(def, v);
        if (!val.ok) throw new ProvisionError(`emailingagents returned a value that cannot be saved (${k}).`, 1, 502);
        if (config.explicit(k) === val.value && config.hasSaved(k)) return;
        await st.set(k, val.value); await config.reload(); changedKeys.add(k);
      };
      const res = await provisionResources({
        adminKey, brand, username, usernameExplicit: typeof r.b.username === 'string' && !!r.b.username.trim(),
        apply: true, rotateKey: false, recreateWebhook: false,
        baseUrl: baseCfg.baseUrl, publicUrl, fetch: runtime.fetch, stamp,
        existing: { EA_API_KEY: config.explicit('EA_API_KEY') ?? '', EA_WEBHOOK_SECRET: config.explicit('EA_WEBHOOK_SECRET') ?? '', EA_INBOX_ID: config.explicit('EA_INBOX_ID') ?? '' },
        where: 'the saved settings', adminKeyHint: 'enter it again.',
        secrets, out: (s) => { if (s) lines.push(redact(s)); },
        step: (name, status, detail) => { steps.push({ name, status, detail: redact(detail) }); },
        persist: async ({ inbox, secrets: sec }) => {
          if (publicFromBody || !config.explicit('PUBLIC_URL')) await write('PUBLIC_URL', publicUrl);
          if (inbox?.inbox_id) { await write('EA_INBOX_ID', inbox.inbox_id); if (inbox.email) await write('EA_INBOX_EMAIL', inbox.email); }
          if (sec.EA_API_KEY) await write('EA_API_KEY', sec.EA_API_KEY);
          if (sec.EA_WEBHOOK_SECRET) await write('EA_WEBHOOK_SECRET', sec.EA_WEBHOOK_SECRET);
          if (!config.explicit('UNSUBSCRIBE_SECRET')) await write('UNSUBSCRIBE_SECRET', randomBytes(32).toString('hex'));
          if (config.explicit('EMAIL_DAILY_CAP') === undefined) await write('EMAIL_DAILY_CAP', '90');
          if (config.explicit('EA_API_KEY') && config.explicit('EA_INBOX_ID')) await write('EMAIL_PROVIDER', 'emailingagents');
        },
      });
      if (res.blocked || res.todo.length) {
        steps.push({ name: 'Connect', status: 'failed', detail: redact(res.todo.join(' ')) });
        if (changedKeys.size) { try { await runtime.commit(await runtime.prepare(config.effectiveEnv(), [...changedKeys])); } catch { /* keep going */ } }
        return fail(409, redact(res.todo.join(' ')));
      }
      steps.push({ name: 'Save settings', status: 'done', detail: 'The key, inbox and webhook secret are saved (encrypted).' });
      let live = false;
      try {
        await runtime.commit(await runtime.prepare(config.effectiveEnv(), [...changedKeys, 'EMAIL_PROVIDER']));
        live = runtime.applied().email.live;
        steps.push({ name: 'Go live', status: live ? 'done' : 'failed', detail: runtime.applied().email.detail });
      } catch (e) { steps.push({ name: 'Go live', status: 'failed', detail: redact(`Saved, but it could not be switched on yet: ${(e as Error).message}`) }); }
      const eenv = config.effectiveEnv();
      const checkLines: string[] = [];
      await runEaCheck(eenv, [], { fetch: runtime.fetch, log: (s) => checkLines.push(redact(s)) });
      const fails = checkLines.filter((l) => l.startsWith('FAIL'));
      steps.push({ name: 'Checks', status: fails.length ? 'failed' : 'done', detail: fails.length ? fails.join('; ').slice(0, 400) : 'The key works, the inbox is active and the webhook is registered.' });
      return ok({ ok: live && !fails.length, steps, email: { live, ...(eenv.EA_INBOX_EMAIL ? { address: eenv.EA_INBOX_EMAIL } : {}) } });
    } catch (e) {
      const msg = redact(e instanceof ProvisionError ? e.message : `Something went wrong: ${(e as Error).message}`);
      steps.push({ name: 'Connect', status: 'failed', detail: msg });
      if (changedKeys.size) { try { await runtime.commit(await runtime.prepare(config.effectiveEnv(), [...changedKeys])); } catch { /* keep going */ } }
      return fail(e instanceof ProvisionError ? e.http : 502, msg);
    }
  });
}
