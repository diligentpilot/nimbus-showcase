import QRCode from 'qrcode';
import type { Db } from '../db.js';
import type { ChannelRegistry } from '../channels/registry.js';
import type { PairingManager, PairingState } from '../channels/pairing.js';
import { EA_DEFAULT_BASE_URL, eaConfig, emailProviderFromEnv } from '../channels/emailingagents.js';
import { MAILBOX_HOSTS, classifyMailboxError, detectEmailProvider, type MailboxProvider } from '../channels/mailbox-providers.js';
import { buildSmtpTransportOptions, type SmtpTransportFactory } from '../channels/mailbox-smtp.js';
import { buildImapClientOptions, type ImapClientFactory } from '../channels/mailbox-imap.js';
import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';
import type { MxRecord } from 'node:dns';
import { ProvisionError, brandSlug, provisionResources, publicUrlProblem } from '../settings/ea-connect.js';
import { DEFAULT_WORKSPACE, scoped } from '../tenancy/scope.js';
import { localYmd, startOfLocalDay } from '../ops/ui-api.js';
import type { Lead } from '../types.js';
import { defaultPolicy, type PolicyConfig } from '../policy.js';
import { safeCapacity } from '../agents/pacing.js';
import { voiceStatus } from '../voice/profiles.js';
import { readSending } from '../sending.js';
import { can, type Action } from './permissions.js';
import type { DataRequest, DataResult } from './data.js';
import type { Actor } from './service.js';
import type { WorkspaceSettings } from './settings.js';
import { createSocialConnect } from '../social/connect.js';
import { isSocial } from '../types.js';

// Channel connection endpoints (unit 3.3), mounted by routes.ts under /api/v1/workspaces/:id/channels[/...]. Auth, membership,
// CSRF and JSON-only bodies happen in routes.ts. Reads need viewer; every write needs admin ('settings.write'). Secrets are never
// returned (set / unset flags and masked tails only) and never written to the audit log (names and booleans only).

type Env = Record<string, string | undefined>;
const ok = (body: unknown, status = 200): DataResult => ({ status, body });
const fail = (status: number, error: string, extra: Record<string, unknown> = {}): DataResult => ({ status, body: { error, ...extra } });
const maskTail = (v: string | undefined | null) => (v ? `••••${v.slice(-4)}` : null);
const line = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/[\r\n<>"]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n) : '');
const EMAIL_RE = /^[^\s@<>,;"]{1,64}@[^\s@<>,;"]{1,190}\.[^\s@<>,;"]{2,}$/;
const WA_CLOUD_KEYS = ['WHATSAPP_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_TEMPLATE_NAME', 'WHATSAPP_TEMPLATE_LANG'];
const EMAIL_KEYS = ['EMAIL_PROVIDER', 'RESEND_API_KEY', 'EMAIL_FROM', 'EMAIL_REPLY_TO', 'RESEND_WEBHOOK_SECRET', 'EA_API_KEY', 'EA_INBOX_ID', 'EA_INBOX_EMAIL', 'EA_WEBHOOK_SECRET', 'MAILBOX_PASSWORD', 'MAILBOX_EMAIL', 'MAILBOX_FROM_NAME'];
const TEST_LIMIT = { max: 5, windowMs: 60 * 60_000 };
const CONNECT_LIMIT = { max: 10, windowMs: 60 * 60_000 };

/** Plain-English answers for the EmailingAgents connect. `field` is the form field to fix (the web drawer shows it inline). */
const EA_ERRORS: Record<string, { message: string; field?: string; status?: number; code?: string }> = {
  invalid_key: { message: 'EmailingAgents did not accept that key. Check you copied all of it, and that it is an organization key that has not been deleted.', field: 'apiKey', status: 400 },
  email_unverified: { message: 'Your EmailingAgents account email is not verified yet. Open the verification email from EmailingAgents, click the link, then connect again.', field: 'apiKey', status: 403 },
  missing_permission: { message: 'That key is not allowed to set things up. Create an organization key with full access in EmailingAgents and use that one.', field: 'apiKey', status: 403 },
  plan_limit_inboxes: { message: 'Your EmailingAgents plan has no inboxes left. Delete an inbox you no longer use there, or upgrade your plan, then connect again.', status: 402, code: 'inbox_limit' },
  plan_limit_webhooks: { message: 'Your EmailingAgents plan has no webhooks left, and we need one to receive replies. Delete one you no longer use there, or upgrade your plan, then connect again.', status: 402, code: 'webhook_limit' },
  plan_limit: { message: 'Your EmailingAgents plan limit has been reached. Free something up there, or upgrade your plan, then connect again.', status: 402, code: 'plan_limit' },
  username_taken: { message: 'That inbox name is already taken. Choose another.', field: 'username', status: 409 },
  username_reserved: { message: 'That inbox name is not allowed. Choose another.', field: 'username', status: 400 },
  unreachable: { message: 'We could not reach EmailingAgents. Try again in a minute.', status: 502, code: 'emailingagents_unreachable' },
  save_failed: { message: 'The inbox was created but we could not save it. Try again.', status: 500, code: 'save_failed' },
};

export interface WorkspaceChannelsDeps {
  db: Db;
  registry: ChannelRegistry;
  pairing: PairingManager;
  settings: WorkspaceSettings;
  env: () => Env;
  /** The workspace's inbound webhook key (admins only see URLs built from it). */
  webhookKey: (workspaceId: string) => Promise<string | null>;
  audit: (workspaceId: string | null, actor: Actor, action: string, target?: { type: string; id: string }, meta?: Record<string, unknown>) => Promise<void>;
  now?: () => Date;
  /** Used for the EmailingAgents connect only (a fake server in tests). */
  fetch?: typeof fetch;
  /** The sending rules for a workspace's settings (WhatsApp number age, gap, email inbox cap). Falls back to the built-in defaults. */
  policyFromEnv?: (env: Env) => PolicyConfig;
  resolveMx?: (domain: string) => Promise<MxRecord[]>;
  smtpTransportFactory?: SmtpTransportFactory;
  imapFactory?: ImapClientFactory;
}

/** Why this server cannot send EmailingAgents email yet, in owner-facing words (null = fine). The operator fixes it in the server settings. */
export function serverEmailProblem(env: Env): string | null {
  if (!env.UNSUBSCRIBE_SECRET?.trim()) return 'Email cannot go out yet: the server is missing the key that signs unsubscribe links. Ask the person who runs this server to finish its email setup.';
  const pub = publicUrlProblem(env.PUBLIC_URL?.trim() || undefined);
  if (pub) return 'Email cannot go out yet: the server has no public web address set, so unsubscribe links and replies cannot work. Ask the person who runs this server to set it.';
  return null;
}

export function createWorkspaceChannels(d: WorkspaceChannelsDeps) {
  const sends = new Map<string, number[]>(); // email test sends per workspace (in memory)
  const connects = new Map<string, number[]>(); // EmailingAgents connect attempts per workspace (in memory)
  const nowMs = () => (d.now ? d.now() : new Date()).getTime();

  /** The ChannelsState the web client expects, plus testMode flags. `channels` repeats it for the unit 3.1 shape. */
  async function state(req: DataRequest): Promise<Record<string, unknown>> {
    const ws = req.wid;
    const ch = await d.registry.forWorkspace(ws);
    const env = ch.config.effectiveEnv();
    const dry = ch.dryRun;
    const set = (k: string) => !!(env[k] && env[k]!.trim());
    const isDefault = ws === DEFAULT_WORKSPACE;
    const tz = env.TZ || 'Asia/Kolkata';
    const db = scoped(d.db, ws);
    const [y, m, dd] = localYmd(new Date(nowMs()), tz);
    const dayStart = startOfLocalDay(y, m, dd, tz).toISOString();
    const lastAt = async (kind: string, channel: string) => (await db.query<{ t: unknown }>(`SELECT max(ts) AS t FROM events WHERE workspace_id=$WS AND kind=$1 AND channel=$2`, [kind, channel]))[0]?.t;
    const lastWa = await lastAt('message_received', 'whatsapp');
    const calls = Number((await db.query(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='call_placed' AND ts >= $1::timestamptz`, [dayStart]))[0].n);

    // How many more each channel can safely send today (WhatsApp ramp by number age, email inbox cap), from the rolling 24 hours
    const sendSet = await readSending(d.db, ws);
    const safe = await safeCapacity(db, d.policyFromEnv ? d.policyFromEnv(env) : defaultPolicy, new Date(nowMs()), { mode: sendSet.mode });

    // WhatsApp
    const pair: PairingState = isDefault ? { status: 'not_connected', qr: null, number: null } : d.pairing.state(ws);
    const waMode = (env.WHATSAPP_MODE || 'cloud').toLowerCase();
    const apiConfigured = set('WHATSAPP_TOKEN') && set('WHATSAPP_PHONE_NUMBER_ID');
    const admin = can(req.role, 'settings.write');
    let wa: Record<string, unknown>;
    if (pair.status !== 'not_connected') {
      // the QR code can link a phone to this workspace: only admins see it
      wa = { status: pair.status, mode: 'qr', ...(pair.number ? { number: pair.number } : {}), qr: pair.status === 'waiting' && admin ? pair.qr : null };
    } else if (isDefault && waMode === 'baileys') {
      wa = { status: dry.whatsapp ? 'not_connected' : 'connected', mode: 'qr' };
    } else {
      wa = { status: (isDefault ? !dry.whatsapp : apiConfigured) ? 'connected' : 'not_connected', mode: set('WHATSAPP_TOKEN') ? 'api' : null };
    }
    // Server-side QR drawing (no client library, no external request): same visibility as `qr` (admins, while waiting).
    const qrSvg = typeof wa.qr === 'string' && wa.qr ? await QRCode.toString(wa.qr, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' }) : null;
    const key = isDefault ? null : await d.webhookKey(ws);
    const base = (d.env().PUBLIC_URL ?? '').replace(/\/+$/, '');
    const webhookUrl = isDefault ? `${base}/webhooks/whatsapp` : key && admin ? `${base}/webhooks/w/${key}/whatsapp` : '';
    const whatsapp = {
      qr: null, qrSvg: null, ...wa, ...(qrSvg ? { qrSvg } : {}), testMode: !!dry.whatsapp, safeToday: safe.whatsapp,
      phoneNumberId: maskTail(env.WHATSAPP_PHONE_NUMBER_ID), tokenSaved: set('WHATSAPP_TOKEN'), appSecretSaved: set('WHATSAPP_APP_SECRET'),
      verifyTokenSaved: set('WHATSAPP_VERIFY_TOKEN'), templateSet: set('WHATSAPP_TEMPLATE_NAME'),
      lastMessage: lastWa ? new Date(lastWa as any).toISOString() : null, webhookUrl,
    };

    // Email
    const provider = emailProviderFromEnv(env);
    const isMailbox = provider === 'google' || provider === 'zoho';
    const mbRow = isMailbox
      ? (await db.query<{ provider: string; email: string; from_name: string; status: string; last_error: string | null }>(
          `SELECT provider, email, from_name, status, last_error FROM mailbox_connections WHERE workspace_id=$WS`,
        ))[0]
      : undefined;
    const fromRaw = isMailbox
      ? (mbRow?.email || env.MAILBOX_EMAIL || '').trim()
      : (provider === 'emailingagents' ? env.EA_INBOX_EMAIL : env.EMAIL_FROM)?.trim() || '';
    const parsed = /^(.*?)\s*<([^<>]+)>$/.exec(fromRaw);
    const secretSaved = isMailbox ? set('MAILBOX_PASSWORD') : provider === 'emailingagents' ? set('EA_API_KEY') : set('RESEND_API_KEY');
    const lastTest = (await d.db.query<{ ts: unknown }>(`SELECT max(ts) AS ts FROM audit_log WHERE workspace_id=$1 AND action='channel.email.test'`, [ws]))[0]?.ts;
    const connectedNow = isMailbox ? secretSaved && !!mbRow : secretSaved && !!fromRaw;
    const inboundOk = isMailbox ? connectedNow && mbRow?.status === 'connected' : provider === 'emailingagents' ? set('EA_WEBHOOK_SECRET') : set('RESEND_WEBHOOK_SECRET');
    const platform = d.env();
    // The server's own half of EmailingAgents email: the public address and the unsubscribe-link key. Said plainly when missing.
    const serverProblem = (provider === 'emailingagents' || isMailbox) && connectedNow ? serverEmailProblem(platform) : null;
    const mbProblem = isMailbox && mbRow?.status === 'paused' ? (mbRow.last_error || 'Mailbox sign-in paused. Reconnect with a fresh app password.') : null;
    const responderAll = await db.query(
      `SELECT 1 FROM reply_settings s JOIN agents a ON a.workspace_id=s.workspace_id AND a.id=s.agent_id
       WHERE s.workspace_id=$WS AND a.template='responder' AND a.status='running' AND NOT coalesce((a.stop_rules->>'archived')::boolean, false) AND s.audience='everyone' LIMIT 1`,
    );
    const emailStatus = !connectedNow ? 'not_connected' : isMailbox && mbRow?.status === 'paused' ? 'paused' : inboundOk ? 'connected' : 'waiting';
    const email = {
      connected: connectedNow, status: emailStatus, ...((mbProblem || serverProblem) ? { problem: mbProblem || serverProblem } : {}),
      provider, testMode: !!dry.email, secretSaved, safeToday: safe.email,
      fromName: isMailbox ? (mbRow?.from_name || env.MAILBOX_FROM_NAME?.trim() || undefined) : (parsed ? parsed[1] : undefined),
      fromEmail: (parsed ? parsed[2] : fromRaw) || null, replyTo: env.EMAIL_REPLY_TO?.trim() || undefined,
      ...(lastTest ? { lastTest: new Date(lastTest as any).toISOString() } : {}),
      inboundConfigured: inboundOk,
      responderWarnsAll: responderAll.length > 0,
    };

    // Voice: managed by us, read only
    const vprov = (env.VOICE_PROVIDER || 'bolna').toLowerCase() === 'sarvam' ? 'sarvam' : 'bolna';
    const number = (vprov === 'sarvam' ? env.SARVAM_AGENT_PHONE_NUMBER : env.VOICE_FROM_NUMBER)?.trim();
    let voice: Record<string, unknown> = { managed: true, status: dry.voice ? 'Test mode' : 'Good', testMode: !!dry.voice, number: maskTail(number), callsToday: calls };
    if (!isDefault) {
      // Customer workspaces: truthful status from the voice profiles our team set up (unit 7.1). Profile names and masked numbers only, never keys or ids.
      const vs = await voiceStatus(d.db, d.env(), ws, new Date(dayStart));
      const ready = vs.state === 'ready';
      voice = {
        managed: true, state: vs.state, status: !ready ? 'Test mode' : vs.failuresToday > 0 ? 'Needs attention' : 'Good', testMode: !ready,
        number: vs.primary ? vs.primary.numberMasked : null, callsToday: vs.callsToday, queuedToday: vs.queuedToday,
        profile: vs.primary, profiles: vs.profiles.map((p) => ({ name: p.name, number: p.numberMasked, isDefault: p.isDefault, purpose: p.purpose })),
        lastCall: vs.lastCallAt, lastFailure: vs.lastFailure,
      };
    }

    const testMode = !!(dry.email && dry.whatsapp && dry.voice && dry.instagram && dry.facebook);
    return { testMode, whatsapp, email, voice, sending: { mode: sendSet.mode, paceBursts: sendSet.paceBursts, ackRequired: sendSet.ackRequired }, channels: { whatsapp, email, voice } };
  }

  /** Clears the listed settings that are actually set, through the settings write path (validation, audit of names, cache invalidation). */
  async function clearSet(req: DataRequest, keys: string[]): Promise<DataResult | null> {
    const snap = (await d.registry.forWorkspace(req.wid)).config.snapshot();
    const clear = keys.filter((k) => snap[k]?.source === 'saved');
    if (!clear.length) return null;
    const r = await d.settings.update(req.wid, req.actor, { clear });
    return r.status === 200 ? null : { status: r.status, body: r.body };
  }

  const guardDefault = (req: DataRequest) => (req.wid === DEFAULT_WORKSPACE ? fail(409, 'default_workspace_uses_admin_settings') : null);

  // ----------------------------------------------------------------------------------------------- WhatsApp
  async function pairRoute(req: DataRequest): Promise<DataResult> {
    const g = guardDefault(req); if (g) return g;
    if (req.method === 'GET') {
      const st = await state(req);
      const w = st.whatsapp as { status: string; qr: string | null; qrSvg: string | null };
      return ok({ status: w.status, qr: w.qr, qrSvg: w.qrSvg, ...st });
    }
    if (req.method !== 'POST') return fail(405, 'method_not_allowed');
    const snap = (await d.registry.forWorkspace(req.wid)).config.snapshot();
    if (snap.WHATSAPP_TOKEN?.source === 'saved' && snap.WHATSAPP_PHONE_NUMBER_ID?.source === 'saved') return fail(409, 'disconnect_first', { message: 'The WhatsApp Business API is connected. Disconnect it before linking a phone.' });
    const was = d.pairing.state(req.wid).status;
    let s: PairingState;
    try { s = await d.pairing.start(req.wid); } catch (e) { console.error('[pairing] start failed:', String(e)); return fail(502, 'pairing_failed'); }
    d.registry.invalidate(req.wid);
    if (was === 'not_connected') await d.audit(req.wid, req.actor, 'channel.whatsapp.pair_start', { type: 'workspace', id: req.wid }, { mode: 'qr' });
    const st = await state(req);
    const w = st.whatsapp as { qr: string | null; qrSvg: string | null };
    return ok({ status: s.status, qr: s.status === 'waiting' ? w.qr : null, qrSvg: s.status === 'waiting' ? w.qrSvg : null, ...st });
  }

  async function whatsappApi(req: DataRequest): Promise<DataResult> {
    if (req.method !== 'PUT') return fail(405, 'method_not_allowed');
    const g = guardDefault(req); if (g) return g;
    const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
    const phoneNumberId = line(b.body.phoneNumberId, 40), token = typeof b.body.token === 'string' ? b.body.token.trim() : '';
    const snap = (await d.registry.forWorkspace(req.wid)).config.snapshot();
    if (!phoneNumberId) return fail(400, 'invalid', { errors: [{ key: 'phoneNumberId', message: 'Enter the phone number id.' }] });
    if (!token && !snap.WHATSAPP_TOKEN?.isSet) return fail(400, 'invalid', { errors: [{ key: 'token', message: 'Enter the access token.' }] });
    if (d.pairing.state(req.wid).status !== 'not_connected') return fail(409, 'disconnect_first', { message: 'A linked phone is connected. Disconnect it before using the Business API.' });
    const values: Record<string, string> = { WHATSAPP_PHONE_NUMBER_ID: phoneNumberId };
    if (token) values.WHATSAPP_TOKEN = token;
    for (const [field, key] of [['appSecret', 'WHATSAPP_APP_SECRET'], ['verifyToken', 'WHATSAPP_VERIFY_TOKEN'], ['templateName', 'WHATSAPP_TEMPLATE_NAME'], ['templateLang', 'WHATSAPP_TEMPLATE_LANG']] as const) {
      const v = b.body[field];
      if (typeof v === 'string' && v.trim()) values[key] = v.trim();
    }
    const r = await d.settings.update(req.wid, req.actor, { values });
    if (r.status !== 200) return { status: r.status, body: r.body };
    await d.audit(req.wid, req.actor, 'channel.whatsapp.connect_api', { type: 'workspace', id: req.wid }, { mode: 'api', set: Object.keys(values) });
    return ok(await state(req));
  }

  async function whatsapp(req: DataRequest): Promise<DataResult> {
    const g = guardDefault(req);
    if (req.method !== 'DELETE') return fail(405, 'method_not_allowed');
    if (g) return g;
    const had = d.pairing.state(req.wid).status !== 'not_connected' || d.pairing.hasSession(req.wid);
    if (had) await d.pairing.disconnect(req.wid);
    const e = await clearSet(req, WA_CLOUD_KEYS); if (e) return e;
    d.registry.invalidate(req.wid);
    await d.audit(req.wid, req.actor, 'channel.whatsapp.disconnect', { type: 'workspace', id: req.wid }, { pairedSession: had });
    return ok(await state(req));
  }

  // ----------------------------------------------------------------------------------------------- Email
  async function emailSave(req: DataRequest): Promise<DataResult> {
    const g = guardDefault(req); if (g) return g;
    const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
    const provider = typeof b.body.provider === 'string' ? b.body.provider : 'resend';
    if (provider === 'google' || provider === 'zoho') return connectMailbox(req, provider, b.body);
    if (provider === 'emailingagents') return connectEmailingAgents(req, b.body);
    if (provider === 'smtp') return fail(400, 'smtp_not_supported', { message: 'SMTP is not available yet. Use Google, Zoho, EmailingAgents or Resend.' });
    if (provider !== 'resend') return fail(400, 'invalid', { errors: [{ key: 'provider', message: 'Choose Google, Zoho, EmailingAgents or Resend.' }] });
    const fromEmail = line(b.body.fromEmail, 200), fromName = line(b.body.fromName, 100), replyTo = line(b.body.replyTo, 254);
    const secret = typeof b.body.secret === 'string' ? b.body.secret.trim() : '';
    const snap = (await d.registry.forWorkspace(req.wid)).config.snapshot();
    const errors: { key: string; message: string }[] = [];
    if (!EMAIL_RE.test(fromEmail)) errors.push({ key: 'fromEmail', message: 'Enter a valid sending address.' });
    if (replyTo && !EMAIL_RE.test(replyTo)) errors.push({ key: 'replyTo', message: 'Enter a valid reply-to address.' });
    if (!secret && !snap.RESEND_API_KEY?.isSet) errors.push({ key: 'secret', message: 'Enter the API key.' });
    if (errors.length) return fail(400, 'invalid', { errors });
    const values: Record<string, string> = { EMAIL_PROVIDER: 'resend', EMAIL_FROM: fromName ? `${fromName} <${fromEmail}>` : fromEmail };
    if (secret) values.RESEND_API_KEY = secret;
    if (replyTo) values.EMAIL_REPLY_TO = replyTo;
    const clear = !replyTo && snap.EMAIL_REPLY_TO?.source === 'saved' ? ['EMAIL_REPLY_TO'] : undefined;
    const r = await d.settings.update(req.wid, req.actor, { values, ...(clear ? { clear } : {}) });
    if (r.status !== 200) return { status: r.status, body: r.body };
    await d.audit(req.wid, req.actor, 'channel.email.connect', { type: 'workspace', id: req.wid }, { provider: 'resend', keyReplaced: !!secret });
    return ok(await state(req));
  }

  async function emailDetect(req: DataRequest): Promise<DataResult> {
    if (req.method !== 'GET') return fail(405, 'method_not_allowed');
    const g = guardDefault(req); if (g) return g;
    const addr = line(req.query.get('email') ?? '', 254);
    if (!addr || !addr.includes('@')) return ok({ provider: 'none', mxHosts: [] });
    return ok(await detectEmailProvider(addr, d.resolveMx));
  }

  async function connectMailbox(req: DataRequest, provider: MailboxProvider, body: Record<string, unknown>): Promise<DataResult> {
    const fromEmail = line(body.fromEmail ?? body.email, 200).toLowerCase();
    const fromName = line(body.fromName, 100);
    const passwordRaw = typeof body.secret === 'string' ? body.secret : typeof body.password === 'string' ? body.password : '';
    const password = passwordRaw.trim();
    const ch = await d.registry.forWorkspace(req.wid);
    const snap = ch.config.snapshot();
    const effectivePass = password || (snap.MAILBOX_PASSWORD?.isSet ? ch.config.effectiveEnv().MAILBOX_PASSWORD?.trim() ?? '' : '');
    const errors: { key: string; message: string }[] = [];
    if (!EMAIL_RE.test(fromEmail)) errors.push({ key: 'fromEmail', message: 'Enter a valid email address.' });
    if (!effectivePass) errors.push({ key: 'secret', message: 'Paste your app password.' });
    if (errors.length) return fail(400, 'invalid', { errors });

    if (!ch.config.store.secretsEditable) {
      return fail(409, 'secrets_locked', { message: ch.config.store.keyProblem ?? 'Saved keys cannot be changed on this server right now.' });
    }
    const sp = serverEmailProblem(d.env());
    if (sp) return fail(503, 'server_not_ready', { message: sp });

    const t = nowMs();
    const recent = (connects.get(req.wid) ?? []).filter((x) => t - x < CONNECT_LIMIT.windowMs);
    if (recent.length >= CONNECT_LIMIT.max) return fail(429, 'rate_limited', { message: 'Too many connection attempts. Try again in a little while.' });
    connects.set(req.wid, [...recent, t]);

    const hosts = MAILBOX_HOSTS[provider];
    const smtpFactory: SmtpTransportFactory = d.smtpTransportFactory ?? ((o) => nodemailer.createTransport(o));
    const imapFactory: ImapClientFactory = d.imapFactory ?? ((o) => new ImapFlow(o));

    // 1. Verify SMTP candidate
    let smtpOk: { host: string; port: number } | null = null;
    let lastSmtpErr: unknown = null;
    for (const c of hosts.smtp) {
      const tr = smtpFactory(buildSmtpTransportOptions({ host: c.host, port: c.port, email: fromEmail, password: effectivePass }));
      try {
        await Promise.race([
          tr.verify(),
          new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), 8000)),
        ]);
        smtpOk = { host: c.host, port: c.port };
        break;
      } catch (e) {
        lastSmtpErr = e;
      } finally {
        try { tr.close(); } catch { /* ignore */ }
      }
    }
    if (!smtpOk) {
      const cls = classifyMailboxError(provider, 'smtp', lastSmtpErr, effectivePass);
      return fail(cls.code === 'bad_credentials' || cls.code === 'app_password_required' || cls.code === 'admin_blocked' ? 400 : 502, cls.code, {
        message: cls.message,
        ...(cls.field ? { errors: [{ key: cls.field, message: cls.message }] } : {}),
      });
    }

    // 2. Verify IMAP candidate (read-only INBOX tip so old mail is never imported)
    type ImapOk = { host: string; port: number; uidValidity: number | null; lastUid: number };
    let imapOk: ImapOk | null = null;
    let lastImapErr: unknown = null;
    for (const c of hosts.imap) {
      const client = imapFactory(buildImapClientOptions({ host: c.host, port: c.port, email: fromEmail, password: effectivePass }));
      try {
        imapOk = await Promise.race([
          (async (): Promise<ImapOk> => {
            await client.connect();
            const lock = await client.getMailboxLock('INBOX', { readOnly: true });
            try {
              const mb = client.mailbox && typeof client.mailbox === 'object' ? client.mailbox : {};
              const uidValidity = mb.uidValidity != null ? Number(mb.uidValidity) : null;
              const uidNext = mb.uidNext != null ? Number(mb.uidNext) : 1;
              return { host: c.host, port: c.port, uidValidity, lastUid: Math.max(0, uidNext - 1) };
            } finally {
              lock.release();
            }
          })(),
          new Promise<ImapOk>((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), 8000)),
        ]);
        break;
      } catch (e) {
        lastImapErr = e;
      } finally {
        try { await client.logout(); } catch { try { client.close(); } catch { /* ignore */ } }
      }
    }
    if (!imapOk) {
      const cls = classifyMailboxError(provider, 'imap', lastImapErr, effectivePass);
      return fail(cls.code === 'bad_credentials' || cls.code === 'app_password_required' || cls.code === 'admin_blocked' || cls.code === 'imap_disabled' ? 400 : 502, cls.code, {
        message: cls.message,
        ...(cls.field ? { errors: [{ key: cls.field, message: cls.message }] } : {}),
      });
    }

    const values: Record<string, string> = {
      EMAIL_PROVIDER: provider,
      MAILBOX_EMAIL: fromEmail,
      MAILBOX_FROM_NAME: fromName,
    };
    if (password) values.MAILBOX_PASSWORD = password;
    const r = await d.settings.update(req.wid, req.actor, { values });
    if (r.status !== 200) return { status: r.status, body: r.body };

    const sdb = scoped(d.db, req.wid);
    await sdb.query(
      `INSERT INTO mailbox_connections (workspace_id, provider, email, from_name, smtp_host, smtp_port, imap_host, imap_port, uid_validity, last_uid, status, consecutive_auth_failures, failed_uid_attempts, last_error, updated_at)
       VALUES ($WS, $1, $2, $3, $4, $5, $6, $7, $8, $9, 'connected', 0, '{}'::jsonb, NULL, now())
       ON CONFLICT (workspace_id) DO UPDATE SET
         provider=EXCLUDED.provider, email=EXCLUDED.email, from_name=EXCLUDED.from_name,
         smtp_host=EXCLUDED.smtp_host, smtp_port=EXCLUDED.smtp_port, imap_host=EXCLUDED.imap_host, imap_port=EXCLUDED.imap_port,
         uid_validity=EXCLUDED.uid_validity, last_uid=EXCLUDED.last_uid,
         status='connected', consecutive_auth_failures=0, failed_uid_attempts='{}'::jsonb, last_error=NULL, updated_at=now()`,
      [provider, fromEmail, fromName, smtpOk.host, smtpOk.port, imapOk.host, imapOk.port, imapOk.uidValidity, imapOk.lastUid],
    );

    d.registry.invalidate(req.wid);
    await d.audit(req.wid, req.actor, 'channel.email.connect', { type: 'workspace', id: req.wid }, { provider, keyReplaced: !!password });
    return ok(await state(req));
  }

  /**
   * Connect this workspace's own EmailingAgents inbox (unit 7.2). The owner's ORGANIZATION key is used for this one call (in memory) to create or
   * reuse a pod, an inbox, a pod-scoped key with only the engine permissions and a webhook to this workspace's own URL. Only the results are stored
   * (encrypted): EMAIL_PROVIDER, EA_API_KEY (the scoped key), EA_INBOX_ID, EA_INBOX_EMAIL, EA_WEBHOOK_SECRET. The organization key is never stored,
   * logged, audited or returned. Everything is named by the workspace id, so one workspace can never reuse another's pod, inbox, key or webhook.
   */
  async function connectEmailingAgents(req: DataRequest, body: Record<string, unknown>): Promise<DataResult> {
    const adminKey = (typeof body.apiKey === 'string' ? body.apiKey : typeof body.secret === 'string' ? body.secret : '').trim();
    const typedName = line(body.username, 64).toLowerCase();
    const errors: { key: string; message: string }[] = [];
    if (!adminKey) errors.push({ key: 'apiKey', message: 'Paste your EmailingAgents API key.' });
    else if (!adminKey.startsWith('am_') || /\s/.test(adminKey) || adminKey.length > 300) errors.push({ key: 'apiKey', message: 'That does not look like an EmailingAgents key. Keys start with am_.' });
    if (typedName && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(typedName)) errors.push({ key: 'username', message: 'Use only letters, numbers, dots, dashes and underscores, starting with a letter or number.' });
    if (errors.length) return fail(400, 'invalid', { errors });

    const t = nowMs();
    const recent = (connects.get(req.wid) ?? []).filter((x) => t - x < CONNECT_LIMIT.windowMs);
    if (recent.length >= CONNECT_LIMIT.max) return fail(429, 'rate_limited', { message: 'Too many connection attempts. Try again in a little while.' });
    connects.set(req.wid, [...recent, t]);

    const platform = d.env();
    const sp = serverEmailProblem(platform);
    if (sp) return fail(503, 'server_not_ready', { message: sp });
    const baseCfg = eaConfig({ EA_BASE_URL: platform.EA_BASE_URL?.trim() || EA_DEFAULT_BASE_URL });
    if (baseCfg.problems.some((p) => p.includes('EA_BASE_URL'))) return fail(503, 'server_not_ready', { message: 'Email cannot be connected yet: the server is pointed at an email service address that is not allowed. Ask the person who runs this server to fix it.' });
    const key = await d.webhookKey(req.wid);
    if (!key) return fail(409, 'no_webhook_key', { message: 'This workspace has no inbound address yet. Reload and try again.' });
    const ch = await d.registry.forWorkspace(req.wid);
    const config = ch.config;
    if (!config.store.secretsEditable) return fail(409, 'secrets_locked', { message: config.store.keyProblem ?? 'Saved keys cannot be changed on this server right now.' });
    const name = (await d.db.query<{ name: string }>(`SELECT name FROM workspaces WHERE id=$1`, [req.wid]))[0]?.name ?? 'Workspace';

    const secrets = new Set<string>([adminKey]);
    const publicUrl = platform.PUBLIC_URL!.trim().replace(/\/+$/, '');
    // Everything at EmailingAgents is named by the workspace id (and its name for readability), never by the name alone.
    const slug = `${brandSlug(name).slice(0, 24).replace(/-+$/g, '') || 'workspace'}-${req.wid.replace(/^ws_/, '').slice(0, 8)}`;
    const username = typedName || brandSlug(name).slice(0, 24).replace(/-+$/g, '') || 'outreach';
    const stored = { key: config.explicit('EA_API_KEY') ?? '', hook: config.explicit('EA_WEBHOOK_SECRET') ?? '', inbox: config.explicit('EA_INBOX_ID') ?? '' };
    const written = new Map<string, string>();
    const writeSaved = async (values: Record<string, string>) => {
      const fresh = Object.fromEntries(Object.entries(values).filter(([k, v]) => written.get(k) !== v));
      if (!Object.keys(fresh).length) return;
      const r = await d.settings.update(req.wid, req.actor, { values: fresh });
      if (r.status !== 200) throw new ProvisionError('save_failed', 1, 500, 'save_failed');
      for (const [k, v] of Object.entries(fresh)) written.set(k, v);
    };
    try {
      const res = await provisionResources({
        adminKey, brand: name, username, usernameExplicit: !!typedName, apply: true,
        // After a disconnect the stored secrets are gone but the old key and webhook still exist at EmailingAgents: issue a new key / webhook then.
        rotateKey: !stored.key, recreateWebhook: !stored.hook,
        baseUrl: baseCfg.baseUrl, publicUrl, slug, hookPath: `/webhooks/w/${key}/emailingagents`,
        fetch: d.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a)), stamp: new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'),
        existing: { EA_API_KEY: stored.key, EA_WEBHOOK_SECRET: stored.hook, EA_INBOX_ID: stored.inbox },
        where: 'this workspace', adminKeyHint: 'enter it again.', secrets, out: () => undefined,
        persist: async ({ inbox, secrets: sec }) => {
          const v: Record<string, string> = {};
          if (inbox?.inbox_id) { v.EA_INBOX_ID = String(inbox.inbox_id); if (inbox.email) v.EA_INBOX_EMAIL = String(inbox.email); }
          if (sec.EA_API_KEY) v.EA_API_KEY = sec.EA_API_KEY;
          if (sec.EA_WEBHOOK_SECRET) v.EA_WEBHOOK_SECRET = sec.EA_WEBHOOK_SECRET;
          if ((v.EA_API_KEY ?? stored.key) && v.EA_INBOX_ID) v.EMAIL_PROVIDER = 'emailingagents'; // only flip the provider once it can really send
          await writeSaved(v);
        },
      });
      if (res.blocked || res.todo.length) {
        return fail(409, 'connect_blocked', { message: 'EmailingAgents already has a key or webhook for this workspace that we cannot reuse. Delete that key or webhook in your EmailingAgents dashboard, then connect again.' });
      }
      d.registry.invalidate(req.wid);
      await d.audit(req.wid, req.actor, 'channel.email.connect', { type: 'workspace', id: req.wid }, { provider: 'emailingagents', newKey: !!written.get('EA_API_KEY'), newWebhook: !!written.get('EA_WEBHOOK_SECRET') });
      return ok({ ...(await state(req)), address: res.inbox?.email ?? null });
    } catch (e) {
      d.registry.invalidate(req.wid);
      const redact = (m: string) => { let x = m; for (const sec of secrets) if (sec.length >= 6) x = x.split(sec).join('[redacted]'); return x; };
      if (e instanceof ProvisionError) {
        const r = EA_ERRORS[e.reason];
        if (r) return fail(r.status ?? e.http, r.code ?? e.reason, { message: r.message, ...(e.field || r.field ? { errors: [{ key: e.field || r.field, message: r.message }] } : {}) });
        console.error('[email connect] unexpected provisioning error:', redact(e.message).slice(0, 300));
        return fail(502, 'emailingagents_error', { message: 'EmailingAgents could not finish setting up your inbox. Try again in a moment.' });
      }
      console.error('[email connect] failed:', redact(String((e as Error)?.message ?? e)).slice(0, 300));
      return fail(502, 'emailingagents_error', { message: 'EmailingAgents could not finish setting up your inbox. Try again in a moment.' });
    }
  }

  async function emailTest(req: DataRequest): Promise<DataResult> {
    if (req.method !== 'POST') return fail(405, 'method_not_allowed');
    const g = guardDefault(req); if (g) return g;
    const b = await req.json(); if (!b.ok) return fail(b.status, b.error);
    const to = line(b.body.to, 254);
    if (!EMAIL_RE.test(to)) return fail(400, 'invalid', { errors: [{ key: 'to', message: 'Enter a valid email address.' }] });
    const t = nowMs();
    const recent = (sends.get(req.wid) ?? []).filter((x) => t - x < TEST_LIMIT.windowMs);
    if (recent.length >= TEST_LIMIT.max) return fail(429, 'rate_limited', { message: 'Too many test emails. Try again later.' });
    sends.set(req.wid, [...recent, t]);
    const ch = await d.registry.forWorkspace(req.wid);
    const lead = { id: '__channel_test__', name: 'Test recipient', company: null, email: to, phone: null, status: 'new', attrs: {}, consent: 'existing_contact', createdAt: new Date(t).toISOString() } as unknown as Lead;
    const r = await ch.adapters.email.send(lead, { subject: 'Test email', body: 'This is a test email from your workspace. Your email connection works.' });
    const recorded = !!ch.dryRun.email;
    await d.audit(req.wid, req.actor, 'channel.email.test', { type: 'workspace', id: req.wid }, { recorded, ok: r.ok, toDomain: to.split('@')[1] });
    if (!r.ok) return fail(502, 'send_failed', { message: 'The test email could not be sent.' });
    return ok(recorded ? { recorded: true } : { recorded: false, sent: true });
  }

  async function email(req: DataRequest): Promise<DataResult> {
    if (req.method === 'PUT') return emailSave(req);
    if (req.method !== 'DELETE') return fail(405, 'method_not_allowed');
    const g = guardDefault(req); if (g) return g;
    const e = await clearSet(req, EMAIL_KEYS); if (e) return e;
    await scoped(d.db, req.wid).query(`DELETE FROM mailbox_connections WHERE workspace_id=$WS`);
    d.registry.invalidate(req.wid);
    await d.audit(req.wid, req.actor, 'channel.email.disconnect', { type: 'workspace', id: req.wid });
    return ok(await state(req));
  }

  const social = createSocialConnect({ db: d.db, env: d.env, changed: (ws) => d.registry.invalidate(ws), audit: d.audit, now: nowMs, ...(d.fetch ? { fetch: d.fetch } : {}) });

  // ----------------------------------------------------------------------------------------------- router
  async function handle(req: DataRequest): Promise<DataResult> {
    const [a, b, ...more] = req.rest;
    const action: Action = req.method === 'GET' ? 'data.read' : 'settings.write';
    if (!can(req.role, action)) return fail(403, 'forbidden');
    if (more.length) return fail(404, 'not_found');
    if (!a) return req.method === 'GET' ? ok(await state(req)) : fail(405, 'method_not_allowed');
    if (a === 'voice' && !b) return req.method === 'GET' ? ok((await state(req)).voice) : fail(405, 'method_not_allowed');
    if (a === 'whatsapp') {
      if (!b) return whatsapp(req);
      if (b === 'pair') return pairRoute(req);
      if (b === 'api') return whatsappApi(req);
      return fail(404, 'not_found');
    }
    if (isSocial(a)) return guardDefault(req) ?? social.handle(req, a, b);
    if (a === 'email') {
      if (!b) return email(req);
      if (b === 'test') return emailTest(req);
      if (b === 'detect') return emailDetect(req);
      return fail(404, 'not_found');
    }
    return fail(404, 'not_found');
  }

  return { handle, state };
}
export type WorkspaceChannelsApi = ReturnType<typeof createWorkspaceChannels>;
