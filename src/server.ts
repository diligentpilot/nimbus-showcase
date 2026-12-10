import { MeteredUsageMeter } from './credits/usage-meter.js';
import { drainMetering } from './credits/service.js';
import { canaryExists, canaryScheduler, lastCanary } from './ops/canary.js';
import http from 'node:http';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb, openDbFromEnv, type Db } from './db.js';
import { DEFAULT_WORKSPACE, scoped } from './tenancy/scope.js';
import { Engine, rowToEvent, rowToLead, type ApprovalMode } from './engine.js';
import { defaultPolicy, type PolicyConfig } from './policy.js';
import type { Channel, ChannelAdapter } from './types.js';
import { FakeAdapter } from './channels/fake.js';
import { createEmailAdapter, parseEmailInboundAsync, handleUnsubscribeRequest } from './channels/email.js';
import { createEmailingAgentsAdapter, eaConfig, eaWebhookId, emailProviderFromEnv, parseEmailingAgentsWebhook, verifyEaSignature } from './channels/emailingagents.js';
import { createWhatsappAdapter, verifyWhatsappChallenge, parseWhatsappWebhook } from './channels/whatsapp.js';
import { createBaileysAdapter, type BaileysAdapter, type BaileysOpts } from './channels/baileys.js';
import { createVoiceAdapter, parseVoiceWebhook } from './channels/voice.js';
import { createSarvamAdapter, parseSarvamWebhook } from './channels/sarvam.js';
import { createVoiceDelivery, type VoiceDelivery } from './voice/delivery.js';
import { acceptInbound, processInbound } from './messaging/intake.js';
import { createAgents, loadPlaybook } from './agents/index.js';
import { handleCalcomWebhook } from './ops/calcom.js';
import { makeNotifier, startTelegramPolling } from './ops/telegram.js';
import { buildReport } from './ops/analytics.js';
import { importLeads, loadDnd, parseCsv, type Consent } from './cli/import.js';
import { createAnalyst } from './agents/analyst.js';
import { handleUiApi } from './ops/ui-api.js';
import { serveUi } from './ops/ui-static.js';
import { serveWeb } from './ops/web-static.js';
import { createAuth, type Auth } from './auth/index.js';
import { DbApprovalGuard, DbApprovalStore, DbAuditSink, DbChatStore, DbUsageMeter } from './assistant/persist.js';
import { createAssistantStream, type AssistantStreamDeps } from './assistant/wire/route.js';
import { createWorkspaceAgents, createWorkspaceData, createWorkspaces, type Workspaces } from './workspaces/index.js';
import { runAgents } from './agents/runner.js';
import { missionFinder } from './assistant/mission-research.js';
import { runTeam } from './missions/team.js';
import { RECONCILE_EVERY_MS, createSummaryRefresher, type SummaryRefresher } from './agents/summary-refresher.js';
import { createChannelRegistry, type ChannelRegistry } from './channels/registry.js';
import { createBaileysPairingManager, createFakePairingManager, type PairingManager } from './channels/pairing.js';
import { checkLeadsSecret, extractFields, ingestLead, parseIntakeBody, type IntakeInput } from './ops/leads-intake.js';
import { Config } from './settings/config.js';
import { DEPENDS } from './settings/schema.js';
import { handleSettingsApi, TooLarge, type Applied, type RuntimeApi } from './settings/api.js';
import { createWorkspaceRuntimeManager, type WorkspaceRuntime, type WorkspaceRuntimeManager } from './runtime/workspaces.js';
import { handleWorkspaceWebhook } from './runtime/webhooks.js';
import { fetchMetaLead, metaLeadsEnabled, parseLeadgenChanges, verifyMetaChallenge, verifyMetaSignature } from './ops/meta-leads.js';
import { buildEnrichmentProviders, type EnrichmentProvider } from './enrichment/index.js';
import { geminiFromEnv } from './llm/gemini.js';
import type { LLM } from './llm/types.js';
import { runReplies } from './replies/run.js';
import { ownerWrote } from './replies/takeover.js';
import { createSocialService } from './social/service.js';
import { handleSocialWebhook } from './social/webhook.js';
import { createPlacesSourceForWorkspace } from './prospecting/index.js';
import { fetchSite } from './research/fetch.js';
import { buildResearchServices, researchPurgeScheduler } from './research/toolkit/wire.js';
import type { AssistantServices } from './assistant/services.js';
import { isSocial } from './types.js';

type Env = Record<string, string | undefined>;

export function policyFromEnv(env: Env): PolicyConfig {
  const n = (k: string, d: number) => (env[k] !== undefined && env[k] !== '' && Number.isFinite(Number(env[k])) ? Number(env[k]) : d);
  return {
    ...defaultPolicy,
    tz: env.TZ || defaultPolicy.tz,
    windowStartHour: n('CONTACT_WINDOW_START', defaultPolicy.windowStartHour),
    windowEndHour: n('CONTACT_WINDOW_END', defaultPolicy.windowEndHour),
    allowColdWhatsapp: env.ALLOW_COLD_WHATSAPP === 'true',
    allowColdCalls: env.ALLOW_COLD_CALLS !== 'false',
    whatsappWarmupStart: env.WHATSAPP_WARMUP_START || undefined,
    whatsappMinGapSeconds: n('WHATSAPP_MIN_GAP_SECONDS', defaultPolicy.whatsappMinGapSeconds),
    whatsappMaxPerLead: n('WHATSAPP_MAX_PER_LEAD', defaultPolicy.whatsappMaxPerLead),
    maxConversationalRepliesPer24h: Math.max(1, Math.floor(n('CONVERSATION_MAX_REPLIES_24H', defaultPolicy.maxConversationalRepliesPer24h))),
    inboundMaxTouchesPerDay: n('INBOUND_MAX_TOUCHES_PER_DAY', defaultPolicy.inboundMaxTouchesPerDay),
    inboundMinMinutesBetweenSameChannel: n('INBOUND_MIN_MINUTES_BETWEEN_SAME_CHANNEL', defaultPolicy.inboundMinMinutesBetweenSameChannel),
    // Off unless explicitly set. Confirm with your lawyer or telecom advisor first; this system does not give legal advice.
    allowInboundDndCalls: env.ALLOW_INBOUND_DND_CALLS === 'true',
    // Rolling-24h email sends from the one sending inbox (0 = off). emailingagents caps an inbox at 100/24h, so default to 90 there.
    emailDailyCapPerInbox: Math.max(0, Math.floor(n('EMAIL_DAILY_CAP', emailProviderFromEnv(env) === 'emailingagents' ? 90 : 0))),
  };
}

export function approvalFromEnv(env: Env): ApprovalMode {
  const v = (env.APPROVAL_MODE || 'all').toLowerCase();
  return v === 'off' || v === 'calls_only' ? v : 'all';
}

export interface App {
  server: http.Server;
  engine: Engine;
  db: Db;
  adapters: Record<Channel, ChannelAdapter>;
  dryRun: Record<Channel, boolean>;
  state: { paused: boolean };
  baileys: BaileysAdapter | null;
  config: Config;
  policy: PolicyConfig;
  auth: Auth;
  workspaces: Workspaces;
  channels: ChannelRegistry;
  /** Per-workspace WhatsApp linked-phone pairing (a fake in test mode). */
  pairing: PairingManager;
  /** Per-workspace engines (non-default) and the shared scheduler pass. */
  runtime: WorkspaceRuntimeManager;
  /** Keeps the Agents list's precomputed summaries fresh (dirty batches every tick, full reconcile every 10 minutes). */
  summaries: SummaryRefresher;
  /** One safety-net pass over work Nimbus carries on after a chat turn. */
  assistantContinuations: () => Promise<void>;
  /** Voice campaigns and outcomes for customer workspaces (unit 7.1). */
  voice: VoiceDelivery;
  /** What Nimbus's tools are given (read-only; tests check what is switched on). */
  assistantServices: AssistantServices;
  listen(port?: number, host?: string): Promise<number>;
  startBackground(): void;
  settled(): Promise<void>;
  close(): Promise<void>;
}

const MAX_BODY = 5 * 1024 * 1024;

const touches = (keys: Iterable<string>, group: readonly string[]) => { for (const k of keys) if (group.includes(k)) return true; return false; };
const touchesSaved = (c: Config, group: readonly string[]) => group.some((k) => c.hasSaved(k));

function readBody(req: http.IncomingMessage, max = MAX_BODY, tooLarge: () => Error = () => new Error('body too large')): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        // Custom (small) limits drain the rest so a clean 413 can be answered; the default limit hangs up as before.
        if (max === MAX_BODY) { reject(tooLarge()); req.destroy(); return; }
        over = true; chunks.length = 0; return;
      }
      if (!over) chunks.push(c);
    });
    req.on('end', () => (over ? reject(tooLarge()) : resolve(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

function flatHeaders(h: http.IncomingHttpHeaders): Record<string, string | undefined> {
  const o: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(h)) o[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  return o;
}

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const page = (title: string, msg: string) =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>` +
  `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>${esc(title)}</h1><p>${esc(msg)}</p></body>`;

export async function buildApp(baseEnv: Env, opts: { assistant?: Omit<AssistantStreamDeps, 'db' | 'env'>; db?: Db; now?: () => Date; fetch?: typeof fetch; /** Force the channel registry out of (false) or into (true) dry-run-only mode. Default: dry-run-only under tests. Used by the voice tests against a local mock Sarvam. */ dryRunOnly?: boolean; baileys?: Partial<BaileysOpts>; pairing?: PairingManager; enrichmentProviders?: (ws: string) => EnrichmentProvider[]; testHooks?: { prepare?: (candidate: Env) => void }; /** Replaces the wait for our own send's id before deciding someone else typed a social message (tests). */ echoWait?: () => Promise<void>; /** Replaces the platform's reply model (tests). */ replyModel?: LLM; mailbox?: { resolveMx?: (domain: string) => Promise<import('node:dns').MxRecord[]>; smtpTransportFactory?: import('./channels/mailbox-smtp.js').SmtpTransportFactory; imapFactory?: import('./channels/mailbox-imap.js').ImapClientFactory } } = {}): Promise<App> {
  const dbPath = baseEnv.DATABASE_PATH === 'memory' ? undefined : baseEnv.DATABASE_PATH || './data/db';
  const db = opts.db ?? (baseEnv.DATABASE_URL ? await openDbFromEnv(baseEnv) : await openDb(dbPath));
  // Live configuration: saved settings (database) > server environment > default. `env` reads through it on every access.
  const sdb = scoped(db, DEFAULT_WORKSPACE); // legacy /admin, webhooks and the timer all run in workspace 'default'
  const config = await Config.create(db, baseEnv, undefined, DEFAULT_WORKSPACE);
  const env: Env = config.env;
  const state = { paused: env.PAUSED === 'true' };
  const pending = new Set<Promise<unknown>>();
  const track = (p: Promise<unknown>) => {
    const q = p.catch((e) => console.error('[bg] task failed:', String(e))).finally(() => pending.delete(q));
    pending.add(q);
  };

  const hasOpenWindow = async (lead: { id: string }) =>
    (await sdb.query(
      `SELECT 1 FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received' AND channel='whatsapp' AND ts > now() - interval '24 hours' LIMIT 1`,
      [lead.id],
    )).length > 0;
  const fetchImpl = opts.fetch ?? fetch;
  let engineRef: Engine | undefined;

  // ---- builders: each takes an env snapshot and returns the new adapter (or null = test mode). Nothing is started here. ----
  const buildEmail = (e: Env): { adapter: ChannelAdapter | null; problem?: string } => {
    const prov = emailProviderFromEnv(e);
    if (e.EMAIL_PROVIDER && e.EMAIL_PROVIDER.trim() && !['resend', 'emailingagents', 'google', 'zoho'].includes(e.EMAIL_PROVIDER.trim().toLowerCase())) {
      console.warn(`EMAIL_PROVIDER="${e.EMAIL_PROVIDER}" is not recognised (use google, zoho, emailingagents or resend): using resend.`);
    }
    const adapter = prov === 'emailingagents'
      ? createEmailingAgentsAdapter(e, {
          ...(opts.fetch ? { fetch: opts.fetch } : {}),
          // Thread our email to the lead's latest inbound message (its provider message id is stored on the message_received event).
          getLastInbound: async (lead) => {
            const r = await sdb.query<{ mid: string }>(
              `SELECT payload->>'messageId' AS mid FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received' AND channel='email' AND payload->>'messageId' IS NOT NULL ORDER BY ts DESC, id DESC LIMIT 1`,
              [lead.id],
            );
            return r[0]?.mid ? { messageId: r[0].mid } : null;
          },
        })
      : createEmailAdapter(e);
    if (prov === 'resend' && adapter && !e.RESEND_WEBHOOK_SECRET) {
      return { adapter: null, problem: 'RESEND_WEBHOOK_SECRET is required when the real email adapter is enabled (inbound email signatures would not be verified)' };
    }
    return { adapter };
  };
  const buildVoice = (e: Env): ChannelAdapter | null => ((e.VOICE_PROVIDER || 'bolna').toLowerCase() === 'sarvam' ? createSarvamAdapter(e) : createVoiceAdapter(e));
  const waMode = (e: Env) => (e.WHATSAPP_MODE || 'cloud').toLowerCase();
  const newBaileys = (e: Env) => createBaileysAdapter(e as NodeJS.ProcessEnv, {
    ...opts.baileys,
    hasOpenWindow,
    onOwnerMessage: (m) => ownerWrote(engineRef!, m),
    onInbound: async (m) => {
      await acceptInbound(engineRef!, {
        channel: 'whatsapp',
        phone: m.phone,
        text: m.text,
        ...(m.messageId ? { providerMessageId: m.messageId } : {}),
        ...(m.name ? { name: m.name } : {}),
      });
      track(processInbound(engineRef!));
    },
  });
  const inboundOpts = (e: Env) => ({ business: e.COMPANY_NAME, founder: e.FOUNDER_NAME, autoFirstTouch: e.INBOUND_AUTO_FIRST_TOUCH === 'true' });

  // ----- boot -----
  const boot = config.effectiveEnv();
  const bootEmail = buildEmail(boot);
  if (bootEmail.problem) {
    // Env-only setups keep failing fast; a setup saved from the browser must never stop the server from starting.
    if (!touchesSaved(config, DEPENDS.email)) throw new Error(bootEmail.problem);
    console.warn(`!!! ${bootEmail.problem}: email stays in test mode until it is set !!!`);
  }
  // WHATSAPP_MODE=baileys: UNOFFICIAL adapter (proof-of-concept, secondary number). Default: official cloud API.
  let baileys: BaileysAdapter | null = null;
  if (waMode(boot) === 'baileys') {
    baileys = newBaileys(boot);
    console.warn('!!! WHATSAPP_MODE=baileys: the UNOFFICIAL WhatsApp API violates WhatsApp\'s Terms of Service and this number can be BANNED. Proof-of-concept use on a dedicated secondary number only. !!!');
  }
  const wa = waMode(boot) === 'off' ? null : baileys ?? createWhatsappAdapter(boot, { hasOpenWindow });
  const voice = buildVoice(boot);
  const email = bootEmail.adapter;
  const seenEaDeliveries = new Set<string>(); // emailingagents retries reuse svix-id; in-memory de-dupe
  const seenSarvamAttempts = new Set<string>(); // Sarvam can redeliver webhooks; in-memory de-dupe
  const dryRun: Record<Channel, boolean> = { email: !email, whatsapp: !wa, voice: !voice, instagram: true, facebook: true }; // these are connected per business, not on the platform's own workspace
  const adapters: Record<Channel, ChannelAdapter> = {
    email: email ?? new FakeAdapter('email'),
    whatsapp: wa ?? new FakeAdapter('whatsapp'),
    voice: voice ?? new FakeAdapter('voice'),
    instagram: new FakeAdapter('instagram'),
    facebook: new FakeAdapter('facebook'),
  };
  const dryChannels = (Object.keys(dryRun) as Channel[]).filter((c) => !isSocial(c) && dryRun[c]);
  if (dryChannels.length) {
    console.warn(`!!! DRY-RUN: no real adapter for [${dryChannels.join(', ')}] - messages/calls on these channels are only recorded, NOT sent !!!`);
  }
  if (emailProviderFromEnv(env) === 'emailingagents') {
    if (dryRun.email) console.warn(`!!! EMAIL_PROVIDER=emailingagents but the adapter is not live (${eaConfig(env).problems.join('; ')}) !!!`);
    if (!env.EA_WEBHOOK_SECRET) {
      console.warn('!!! EMAIL_PROVIDER=emailingagents but EA_WEBHOOK_SECRET is not set: POST /webhooks/emailingagents answers 503, so replies, bounces and spam complaints are NOT processed. Set it before any real send. !!!');
    }
  }
  if (!env.ADMIN_TOKEN) console.warn('ADMIN_TOKEN unset: /admin/* routes are disabled');
  const rt = { approval: approvalFromEnv(env), baileys };
  console.warn(`Approval mode: ${rt.approval}${rt.approval === 'all' ? ' (shadow mode: every outbound action waits for human approval)' : ''}`);

  const agents = createAgents(env as NodeJS.ProcessEnv);
  const notify = makeNotifier(env);
  // Replies use the platform's own model for every workspace: customer workspaces have no AI keys of their own.
  const replyModel = opts.replyModel ?? geminiFromEnv(baseEnv as NodeJS.ProcessEnv, 'strategist');
  const policy = policyFromEnv(env); // ONE shared object: mutated in place on a live change, so every holder sees it
  const engine = new Engine({
    db, workspaceId: DEFAULT_WORKSPACE, adapters, ...agents, researchCacheDays: Number(env.RESEARCH_CACHE_DAYS) > 0 ? Number(env.RESEARCH_CACHE_DAYS) : 30, policy, approval: rt.approval,
    playbook: () => config.playbook(), notify, now: opts.now,
    ...(replyModel ? { replyModel } : {}),
    inbound: inboundOpts(env),
    ...(Number(env.STRATEGIST_DEADLINE_MS) > 0 ? { strategistDeadlineMs: Number(env.STRATEGIST_DEADLINE_MS) } : {}),
  });
  if (env.INBOUND_AUTO_FIRST_TOUCH === 'true') {
    console.warn('INBOUND_AUTO_FIRST_TOUCH=true: the deterministic first touch (call + acknowledgement templates) of INBOUND leads skips the approval queue. Everything after still follows APPROVAL_MODE.');
  }
  engineRef = engine;
  const analyst = createAnalyst({ db: sdb, env, policy, now: () => engine.now(), getState: () => ({ paused: state.paused, approvalMode: rt.approval }) });

  // ---- live reconfiguration (settings API). One at a time; build first, persist, swap between sends, then stop the old Baileys. ----
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T,>(fn: () => Promise<T>): Promise<T> => { const run = chain.then(fn, fn); chain = run.catch(() => undefined); return run; };
  interface Prepared {
    email?: { adapter: ChannelAdapter | null; problem?: string }; voice?: { adapter: ChannelAdapter | null }; wa?: { adapter: ChannelAdapter | null; baileys: BaileysAdapter | null; created: boolean };
    policy: PolicyConfig; approval: ApprovalMode; inbound: ReturnType<typeof inboundOpts>; env: Env; note: { email: string; calls: string };
  }
  const prepare = async (cand: Env, changed: string[]): Promise<Prepared> => {
    opts.testHooks?.prepare?.(cand);
    const all = changed.length === 0;
    const hit = (g: readonly string[]) => all || touches(changed, g);
    const p: Prepared = { policy: policyFromEnv(cand), approval: approvalFromEnv(cand), inbound: inboundOpts(cand), env: cand, note: { email: '', calls: '' } };
    if (hit(DEPENDS.email)) p.email = buildEmail(cand);
    if (hit(DEPENDS.calls)) p.voice = { adapter: buildVoice(cand) };
    if (hit(DEPENDS.whatsapp)) {
      const mode = waMode(cand);
      if (mode === 'baileys') {
        const reuse = rt.baileys;
        p.wa = { adapter: reuse ?? newBaileys(cand), baileys: reuse ?? null, created: !reuse };
        if (!reuse) p.wa.baileys = p.wa.adapter as BaileysAdapter;
      } else p.wa = { adapter: mode === 'off' ? null : createWhatsappAdapter(cand, { hasOpenWindow }), baileys: null, created: false };
    }
    return p;
  };
  const authDirOf = () => baseEnv.BAILEYS_AUTH_DIR || './data/baileys-auth';
  const commit = async (p: Prepared): Promise<Applied> => {
    const oldBaileys = rt.baileys;
    await engine.applyRuntime(() => {
      if (p.email) { adapters.email = p.email.adapter ?? new FakeAdapter('email'); dryRun.email = !p.email.adapter; p.note.email = p.email.problem ?? ''; }
      if (p.voice) { adapters.voice = p.voice.adapter ?? new FakeAdapter('voice'); dryRun.voice = !p.voice.adapter; }
      if (p.wa) { adapters.whatsapp = p.wa.adapter ?? new FakeAdapter('whatsapp'); dryRun.whatsapp = !p.wa.adapter; rt.baileys = p.wa.baileys; }
      Object.assign(policy, p.policy);
      engine.setPolicy(policy);
      rt.approval = p.approval; engine.setApproval(p.approval);
      engine.setInbound(p.inbound);
      emailProblem = p.email ? p.email.problem ?? '' : emailProblem;
    });
    if (p.wa) {
      if (oldBaileys && oldBaileys !== p.wa.baileys) await oldBaileys.stop().catch((e) => console.error('[baileys] stop failed:', String(e)));
      // A newly selected Baileys only starts by itself when it already has a linked session; otherwise the operator presses Connect.
      if (p.wa.created && p.wa.baileys && existsSync(path.join(authDirOf(), 'creds.json'))) void p.wa.baileys.start().catch((e) => console.error('[baileys] start failed:', String(e)));
    }
    return appliedNow();
  };
  let emailProblem = '';
  const appliedNow = (): Applied => {
    const prov = emailProviderFromEnv(env);
    const wm = waMode(env);
    const vp = (env.VOICE_PROVIDER || 'bolna').toLowerCase() === 'sarvam' ? 'Sarvam' : 'Bolna';
    return {
      email: { live: !dryRun.email, detail: !dryRun.email ? `Email is live (${prov === 'emailingagents' ? 'emailingagents' : 'Resend'}).` : emailProblem ? `Test mode: ${emailProblem}.` : 'Test mode: email is recorded, not sent. Add the provider keys to go live.' },
      whatsapp: { live: !dryRun.whatsapp, detail: wm === 'off' ? 'WhatsApp is off.' : wm === 'baileys' ? `Linked phone mode (${rt.baileys?.status() ?? 'closed'}).` : !dryRun.whatsapp ? 'Official WhatsApp API is live.' : 'Test mode: add the WhatsApp token and phone number id to go live.' },
      calls: { live: !dryRun.voice, detail: !dryRun.voice ? `Calls are live (${vp}).` : `Test mode: calls are recorded, nobody is called. Add the ${vp} details to go live.` },
      safety: { live: true, detail: `Approval: ${rt.approval}. Contact hours ${policy.windowStartHour}:00 to ${policy.windowEndHour}:00. Cold WhatsApp ${policy.allowColdWhatsapp ? 'allowed' : 'off'}.` },
    };
  };
  const runtimeApi: RuntimeApi = {
    serial, prepare: (c, ch) => prepare(c, ch), commit: (p) => commit(p as Prepared), applied: appliedNow, fetch: fetchImpl,
    async whatsappConnect() {
      const mode = waMode(env);
      if (mode !== 'baileys' || !rt.baileys) return { ok: false, mode, state: 'n/a', status: 409, error: 'Choose "Linked phone" as the WhatsApp connection and save first. The official API needs no scan.' };
      const st = rt.baileys.status();
      if (st === 'logged_out') return { ok: false, mode, state: st, status: 409, error: 'WhatsApp logged this number out. Press Disconnect to clear the old link, then Connect again.' };
      if (st === 'closed') await rt.baileys.start().catch((e) => console.error('[baileys] start failed:', String(e)));
      return { ok: true, mode, state: rt.baileys.status() };
    },
    async whatsappDisconnect() {
      // Deletes ONLY the linked-device login files (BAILEYS_AUTH_DIR). Leads, messages, events and settings are untouched.
      await serial(async () => {
        if (rt.baileys) await rt.baileys.stop().catch((e) => console.error('[baileys] stop failed:', String(e)));
        try { rmSync(authDirOf(), { recursive: true, force: true }); } catch (e) { console.error('[baileys] could not clear session:', String(e)); }
      });
      return { ok: true };
    },
  };

  // One entry point for every inbound lead source: create/dedupe the lead, then run its first touch immediately (background).
  const intake = async (input: IntakeInput, o: { defaultSource: string; consent?: 'inbound' | 'existing_contact' }) => {
    const r = await ingestLead({ engine, policy }, input, o);
    // While paused the lead is still created (its wake-up waits); the instant first touch must not fire.
    if (r.ok && !r.duplicate && r.contactable && r.leadId && !state.paused) track(engine.runWakeupsFor(r.leadId));
    return r;
  };

  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    const s = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) });
    res.end(s);
  };
  const html = (res: http.ServerResponse, status: number, body: string) => {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body);
  };
  const authed = (req: http.IncomingMessage) => {
    const t = env.ADMIN_TOKEN;
    if (!t) return false;
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    return !!m && safeEq(m[1]!, t);
  };

  // Own auth (/api/v1/auth/*). Auth mail goes through the live email adapter; with no real adapter it is dry-run (never sent).
  const auth = createAuth({ db, env: () => env, email: () => ({ adapter: adapters.email, dryRun: dryRun.email }), now: opts.now });
  // Per-workspace linked-phone sessions: the real manager only opens a session on an explicit pair request (or resumes one that was
  // paired earlier); in test mode (vitest / NODE_ENV=test) it is an in-memory fake, so no test can ever start Baileys.
  const testMode = baseEnv.NODE_ENV === 'test' || !!process.env.VITEST || process.env.NODE_ENV === 'test';
  let channels!: ChannelRegistry;
  const pairing: PairingManager = opts.pairing ?? (testMode ? createFakePairingManager() : createBaileysPairingManager({
    rootDir: baseEnv.BAILEYS_WORKSPACES_DIR || './data/baileys-workspaces', env: baseEnv as NodeJS.ProcessEnv, ...(opts.baileys ? { baileys: opts.baileys } : {}),
    onInbound: async (ws, m) => {
      const eng = (await runtime.get(ws)).engine;
      await acceptInbound(eng, {
        channel: 'whatsapp',
        phone: m.phone,
        text: m.text,
        ...(m.messageId ? { providerMessageId: m.messageId } : {}),
        ...(m.name ? { name: m.name } : {}),
      });
      track(processInbound(eng));
    },
    onOwnerMessage: async (ws, m) => ownerWrote((await runtime.get(ws)).engine, m),
    onChange: (ws) => channels.invalidate(ws),
  }));
  channels = createChannelRegistry({ db, env: baseEnv, platformEnv: () => env, pairing, ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.dryRunOnly !== undefined ? { dryRunOnly: opts.dryRunOnly } : {}), ...(opts.mailbox?.smtpTransportFactory ? { smtpTransportFactory: opts.mailbox.smtpTransportFactory } : {}), defaultRuntime: () => ({ adapters, dryRun, config }) });
  // Voice for customer workspaces (unit 7.1): Sarvam campaigns per agent, outcomes by webhook. Never calls Sarvam while the registry is dry-run-only.
  const voiceDelivery = createVoiceDelivery({ db, env: () => baseEnv, ...(opts.fetch ? { fetch: opts.fetch } : {}), dryRun: channels.dryRunOnly, ...(Number(baseEnv.VOICE_MAX_WAIT_HOURS) > 0 ? { maxWaitHours: Number(baseEnv.VOICE_MAX_WAIT_HOURS) } : {}) });
  const workspaces = createWorkspaces({ db, auth, env: () => env, registry: channels, pairing, now: opts.now, policyFromEnv, fetch: fetchImpl, ...(opts.mailbox ? { mailbox: opts.mailbox } : {}) });
  // Workspace `default` keeps the engine above exactly as before; every other workspace gets its own lazily built engine.
  const defaultRt: WorkspaceRuntime = {
    workspaceId: DEFAULT_WORKSPACE, engine, config, env, policy, get approval() { return rt.approval; },
    get channels() { return { workspaceId: DEFAULT_WORKSPACE, adapters, dryRun, config }; },
    seen: { ea: seenEaDeliveries, sarvam: seenSarvamAttempts },
  } as WorkspaceRuntime;
  const runtime = createWorkspaceRuntimeManager({
    db, registry: channels, policyFromEnv, approvalFromEnv, inboundOpts, now: opts.now, defaultRuntime: () => defaultRt, voice: voiceDelivery, ...(replyModel ? { replyModel } : {}), missionFinder: (e) => finderFor(e), ...(opts.mailbox?.imapFactory ? { imapFactory: opts.mailbox.imapFactory } : {}),
  });
  const enrichmentProviders = opts.enrichmentProviders ?? (() => buildEnrichmentProviders(env));
  const dataDeps = { db, runtime, audit: workspaces.service.audit, defaultPaused: () => state.paused, enrichmentProviders };
  workspaces.attachData(createWorkspaceData({ ...dataDeps, agents: createWorkspaceAgents(dataDeps) }));
  // Nimbus: thread, parked approvals, audit and usage live in the database (migration 008), so they survive a restart. Env caps apply per workspace.
  const assistantNow = opts.now ?? (() => new Date());
  const assistantCaps = { ...(Number(baseEnv.ASSISTANT_DAILY_COST_USD) > 0 ? { dailyCostUsd: Number(baseEnv.ASSISTANT_DAILY_COST_USD) } : {}), ...(Number(baseEnv.ASSISTANT_DAILY_TOKENS) > 0 ? { dailyTokens: Number(baseEnv.ASSISTANT_DAILY_TOKENS) } : {}) };
  const approvalTtlMs = Number(baseEnv.ASSISTANT_APPROVAL_TTL_HOURS) > 0 ? Number(baseEnv.ASSISTANT_APPROVAL_TTL_HOURS) * 3600_000 : 24 * 3600_000;
  const research = buildResearchServices({ db, llm: geminiFromEnv(env as NodeJS.ProcessEnv, 'fast') });
  const assistantServices: AssistantServices = {
    guard: new DbApprovalGuard(db, assistantNow),
    whatsappPairing: (ws: string) => (ws === DEFAULT_WORKSPACE ? undefined : (pairing.state(ws).status as 'connected' | 'waiting' | 'not_connected')),
    enrichmentProviders,
    social: createSocialService({ db, env: () => env, fetch: fetchImpl }),
    prospecting: {
      resolveSource: async (ws: string) => {
        const res = await createPlacesSourceForWorkspace(db, ws, env, { fetchImpl });
        return { source: res.source, sourceKind: res.source.source, keySource: res.keySource };
      },
      llm: geminiFromEnv(env as NodeJS.ProcessEnv, 'fast') ?? undefined,
      fetchSiteFn: fetchSite,
    },
    ...(research ? { research } : {}),
    ...(opts.assistant?.services ?? {}),
  };
  const finderFor = (e: Engine) => missionFinder({ db, services: assistantServices }, e);
  const assistant = createAssistantStream({
    track: (p) => { void track(p); },
    now: opts.now, usage: new MeteredUsageMeter(new DbUsageMeter(db, assistantCaps, assistantNow), db, assistantNow), audit: new DbAuditSink(db), approvals: new DbApprovalStore(db, assistantNow, approvalTtlMs),
    chat: new DbChatStore(db, assistantNow),
    ...opts.assistant,
    services: assistantServices,
    db, env: () => env, runtime,
  });
  workspaces.attachAssistant(assistant);
  // work that carries on after a chat turn starts at once; this pass is the safety net for rounds a restart cut off
  let carriedAt = 0;
  const carryOn = () => { if (Date.now() - carriedAt < 60_000) return; carriedAt = Date.now(); track(assistant.runContinuations().catch((e) => console.error('[nimbus] background pass failed:', String(e)))); };

  async function route(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';
    const headers = flatHeaders(req.headers);

    // ----- UIs: /app/ = new React app, /legacy/ = old operator UI. Static shells are public; all data comes from the token-protected /admin/* routes -----
    if (method === 'GET' && path === '/') { res.writeHead(302, { location: '/app/' }); return void res.end(); }
    if (serveUi(path, method, res)) return; // legacy UI at /legacy/
    if (serveWeb(path, method, res, env.WEB_DIR)) return; // the React app at /app/ (SPA fallback)

    if (path === '/health/canary' && method === 'GET') {
      // "is it really working?": the last hourly canary check (fake channel, real tools and runner). No secrets, no details beyond check names.
      if (!(await canaryExists(db))) return json(res, 200, { enabled: false, message: 'The canary is not set up: run npm run canary:setup' });
      const last = await lastCanary(db);
      if (!last) return json(res, 200, { enabled: true, ok: null, message: 'The canary has not run yet' });
      return json(res, 200, { enabled: true, ok: last.ok, at: last.at, ageMinutes: Math.round((Date.now() - new Date(last.at).getTime()) / 60_000), durationMs: last.durationMs, checks: last.checks.map((c) => ({ name: c.name, ok: c.ok })) });
    }
    if (path === '/health' && method === 'GET') {
      return json(res, 200, { ok: true, paused: state.paused, dryRun, approval: rt.approval });
    }

    // ----- Inbound leads: generic intake (Zapier/Make/Google Forms/website forms) -----
    if (path === '/webhooks/leads' && method === 'POST') {
      const auth = checkLeadsSecret(headers, url.searchParams, env);
      if (auth === 'unset') return json(res, 503, { error: 'lead intake disabled: LEADS_WEBHOOK_SECRET not set' });
      if (auth === 'bad') return json(res, 401, { error: 'unauthorized' });
      let raw: string;
      try { raw = await readBody(req); } catch { return json(res, 413, { error: 'body too large' }); }
      const body = parseIntakeBody(raw, headers['content-type']);
      if (!body) return json(res, 400, { error: 'send a JSON object or a form-encoded body' });
      const r = await intake(extractFields(body), { defaultSource: 'webhook' });
      if (!r.ok) return json(res, r.status, { error: r.error });
      return json(res, 200, { lead_id: r.leadId, duplicate: r.duplicate });
    }

    // ----- Inbound leads: Meta Lead Ads (404 unless META_LEADS_VERIFY_TOKEN, META_APP_SECRET and META_LEADS_TOKEN are all set) -----
    if (path === '/webhooks/meta-leads' && metaLeadsEnabled(env)) {
      if (method === 'GET') {
        const c = verifyMetaChallenge(url.searchParams, env);
        if (c === null) { res.writeHead(403); return void res.end('forbidden'); }
        res.writeHead(200, { 'content-type': 'text/plain' });
        return void res.end(c);
      }
      if (method === 'POST') {
        let raw: string;
        try { raw = await readBody(req); } catch { return json(res, 413, { error: 'body too large' }); }
        if (!verifyMetaSignature(raw, headers['x-hub-signature-256'], env.META_APP_SECRET)) return json(res, 401, { error: 'bad signature' });
        json(res, 200, { ok: true }); // ack first: Meta retries slow responses (retries are harmless, we dedupe on the lead id)
        track((async () => {
          for (const c of parseLeadgenChanges(raw)) {
            try {
              await intake(extractFields(await fetchMetaLead(env, c, fetchImpl)), { defaultSource: 'meta_ad' });
            } catch (e) { console.error('[meta-leads] could not ingest lead', c.leadgenId, String(e)); }
          }
        })());
        return;
      }
    }

    // ----- WhatsApp -----
    if (path === '/webhooks/whatsapp') {
      if (method === 'GET') {
        const c = verifyWhatsappChallenge(url.searchParams, env as NodeJS.ProcessEnv);
        if (c === null) { res.writeHead(403); return void res.end('forbidden'); }
        res.writeHead(200, { 'content-type': 'text/plain' });
        return void res.end(c);
      }
      if (method === 'POST') {
        const raw = await readBody(req);
        const msgs = parseWhatsappWebhook(raw, headers, env as NodeJS.ProcessEnv);
        try {
          for (const m of msgs) {
            await acceptInbound(engine, {
              channel: 'whatsapp',
              phone: m.phone,
              text: m.text,
              ...(m.messageId ? { providerMessageId: m.messageId } : {}),
            });
          }
        } catch {
          return json(res, 500, { error: 'save failed' });
        }
        json(res, 200, { ok: true }); // ack after saving, Meta retries on 500
        if (msgs.length) track(processInbound(engine));
        return;
      }
    }

    // ----- Email inbound: emailingagents (only with EMAIL_PROVIDER=emailingagents) -----
    if (path === '/webhooks/emailingagents' && method === 'POST' && emailProviderFromEnv(env) === 'emailingagents') {
      if (!env.EA_WEBHOOK_SECRET) return json(res, 503, { error: 'emailingagents webhook disabled: EA_WEBHOOK_SECRET not set' });
      let raw: string;
      try { raw = await readBody(req); } catch { return json(res, 413, { error: 'body too large' }); }
      // A bad signature is a 401 (visible in the emailingagents delivery log).
      if (!verifyEaSignature(raw, headers, env)) return json(res, 401, { error: 'bad signature' });
      const did = eaWebhookId(headers);
      if (did && seenEaDeliveries.has(did)) return json(res, 200, { ok: true });
      const evs = parseEmailingAgentsWebhook(raw, headers, env);
      try {
        for (const ev of evs) {
          if (ev.kind === 'received') {
            await acceptInbound(engine, {
              email: ev.email,
              channel: 'email',
              text: ev.text!,
              ...(ev.messageId ? { providerMessageId: ev.messageId } : {}),
              ...(ev.subject ? { subject: ev.subject } : {}),
              ...(ev.headers ? { headers: ev.headers } : {}),
              meta: { provider: 'emailingagents', ...(ev.threadId ? { threadId: ev.threadId } : {}) },
            });
          }
        }
      } catch {
        return json(res, 500, { error: 'save failed' });
      }
      if (did) {
        seenEaDeliveries.add(did);
        if (seenEaDeliveries.size > 5000) seenEaDeliveries.delete(seenEaDeliveries.values().next().value!);
      }
      json(res, 200, { ok: true });
      track((async () => {
        if (evs.some((e) => e.kind === 'received')) await processInbound(engine);
        for (const ev of evs) {
          try {
            if (ev.kind === 'bounced' || ev.kind === 'complained') {
              // Find the lead by address, else by the provider id of the message we sent.
              let lead = ev.email ? await engine.findLead({ email: ev.email }) : null;
              if (!lead && ev.messageId) {
                const r = await sdb.query<{ lead_id: string }>(
                  `SELECT lead_id FROM events WHERE workspace_id=$WS AND kind='message_sent' AND channel='email' AND payload->>'externalId'=$1 LIMIT 1`, [ev.messageId]);
                if (r[0]) lead = await engine.getLead(r[0].lead_id);
              }
              const addr = ev.email || lead?.email || '';
              if (ev.kind === 'complained') {
                if (addr) await engine.suppress(addr, 'email', 'spam complaint (emailingagents)');
                if (lead) await engine.markDnc(lead.id, 'spam complaint (emailingagents)');
              } else {
                if (addr) await engine.suppress(addr, 'email', 'email bounced (emailingagents)');
                if (lead) await engine.log(lead.id, 'note', 'email', 'system', { text: 'Email bounced; address suppressed.', provider: 'emailingagents', ...(ev.messageId ? { messageId: ev.messageId } : {}) });
              }
            }
          } catch (e) { console.error('[emailingagents webhook] event failed:', ev.kind, String(e)); }
        }
      })());
      return;
    }

    // ----- Email inbound -----
    if (path === '/webhooks/email' && method === 'POST' && !(emailProviderFromEnv(env) === 'emailingagents' && !env.RESEND_WEBHOOK_SECRET)) {
      const raw = await readBody(req);
      let msgs: { email: string; text: string; messageId?: string; subject?: string; headers?: Record<string, string> }[];
      try { msgs = await parseEmailInboundAsync(raw, headers, env as NodeJS.ProcessEnv); } catch (e) {
        console.error('[email webhook]', String(e));
        return json(res, 400, { error: 'unparseable' });
      }
      try {
        for (const m of msgs) {
          await acceptInbound(engine, {
            email: m.email,
            channel: 'email',
            text: m.text,
            ...(m.messageId ? { providerMessageId: m.messageId } : {}),
            ...(m.subject ? { subject: m.subject } : {}),
            ...(m.headers ? { headers: m.headers } : {}),
          });
        }
      } catch {
        return json(res, 500, { error: 'save failed' });
      }
      json(res, 200, { ok: true, processed: msgs.length });
      if (msgs.length) track(processInbound(engine));
      return;
    }

    // ----- Voice -----
    if (path === '/webhooks/voice' && method === 'POST') {
      const raw = await readBody(req);
      let call: ReturnType<typeof parseVoiceWebhook>;
      const qs = url.searchParams.get('secret');
      const vh = qs ? { ...headers, 'x-webhook-secret': qs } : headers; // Bolna cannot set custom headers
      try { call = parseVoiceWebhook(raw, vh, env as NodeJS.ProcessEnv); } catch (e) {
        console.error('[voice webhook]', String(e));
        return json(res, 400, { error: 'unparseable' });
      }
      if (!call) return json(res, 200, { ignored: true });
      await engine.handleCallEnded(call);
      return json(res, 200, { ok: true });
    }

    // ----- Voice: Sarvam call outcome (only with VOICE_PROVIDER=sarvam). Secret is in the URL query: ?secret=SARVAM_WEBHOOK_SECRET -----
    if (path === '/webhooks/sarvam' && method === 'POST' && (env.VOICE_PROVIDER || 'bolna').toLowerCase() === 'sarvam') {
      const raw = await readBody(req);
      json(res, 200, { ok: true }); // ack immediately; processing continues in the background
      track((async () => {
        const call = parseSarvamWebhook(raw, headers, url.searchParams, env);
        if (!call) return;
        if (call.attemptId) {
          if (seenSarvamAttempts.has(call.attemptId)) return;
          seenSarvamAttempts.add(call.attemptId);
          if (seenSarvamAttempts.size > 5000) seenSarvamAttempts.delete(seenSarvamAttempts.values().next().value!);
        }
        const { attemptId, ...rest } = call;
        await engine.handleCallEnded({ ...rest, ...(attemptId ? { callId: attemptId } : {}) });
      })());
      return;
    }

    // ----- Voice tools (Bolna / Sarvam call these mid-call) -----
    // URL forms: /voice-tools/<tool>, or /voice-tools/<secret>/<tool>; secret may also be ?secret= or a header/bearer.
    if (path.startsWith('/voice-tools/') && method === 'POST') {
      const parts = path.split('/').slice(2);
      const tool = parts[parts.length - 1];
      // Accepted secrets: BOLNA_WEBHOOK_SECRET and (for Sarvam) SARVAM_WEBHOOK_SECRET. With VOICE_PROVIDER=sarvam a secret is mandatory.
      const secrets = [env.BOLNA_WEBHOOK_SECRET, env.SARVAM_WEBHOOK_SECRET].filter((x): x is string => !!x);
      if (secrets.length || (env.VOICE_PROVIDER || 'bolna').toLowerCase() === 'sarvam') {
        const bearer = /^Bearer (.+)$/.exec(headers.authorization ?? '')?.[1];
        const given = [parts.length > 1 ? parts[0] : undefined, url.searchParams.get('secret'), headers['x-webhook-secret'], bearer];
        if (!given.some((g) => g && secrets.some((s) => safeEq(g, s)))) return json(res, 401, { error: 'unauthorized' });
      }
      let body: any = {};
      try { const raw = await readBody(req); body = raw.trim() ? JSON.parse(raw) : {}; } catch { return json(res, 400, { error: 'invalid json' }); }
      const leadId = String(body.lead_id ?? body.user_data?.lead_id ?? body.extra_info?.lead_id ?? '');
      if (!leadId || !(await engine.getLead(leadId))) return json(res, 404, { error: 'unknown lead' });
      if (tool === 'trigger_dnc') {
        await engine.markDnc(leadId, 'asked to stop on live call');
        return json(res, 200, { ok: true });
      }
      if (tool === 'book_slot') {
        const at = new Date(String(body.booked_at ?? ''));
        if (isNaN(at.getTime())) return json(res, 400, { error: 'invalid booked_at' });
        await engine.markBooked(leadId, at.toISOString(), 'voice', body);
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'unknown tool' });
    }

    // ----- Cal.com -----
    if (path === '/webhooks/calcom' && method === 'POST') {
      const raw = await readBody(req);
      const r = await handleCalcomWebhook(engine, raw, headers, env, notify);
      return json(res, r.status, r.body);
    }

    // ----- Workspace webhooks: /webhooks/w/<workspaceKey>/<hook>. The key only selects whose engine and secrets apply. -----
    if (path.startsWith('/webhooks/w/')) {
      const [key, ...hook] = path.slice('/webhooks/w/'.length).split('/');
      const w = key ? await runtime.byWebhookKey(key) : null;
      if (!w) return json(res, 404, { error: 'not found' });
      const handled = await handleWorkspaceWebhook({
        req, res, method, url, headers, hook: hook.join('/'), rt: await runtime.get(w.id), paused: w.paused,
        readBody: (r) => readBody(r), json, track, platformEnv: baseEnv, voice: voiceDelivery,
      });
      if (!handled) json(res, 404, { error: 'not found' });
      return;
    }

    // ----- Instagram and other social accounts: one webhook for the whole platform -----
    if (path === '/webhooks/zernio' && method === 'POST') {
      const r = await handleSocialWebhook({
        db, apiKey: baseEnv.ZERNIO_API_KEY, payload: await readBody(req), headers, track, engineFor: async (ws) => (await runtime.get(ws)).engine,
        ...(opts.echoWait ? { echoWait: opts.echoWait } : {}),
      });
      return json(res, r.status, r.body);
    }

    // ----- Unsubscribe (GET link click, POST one-click) -----
    if (path === '/unsubscribe' && (method === 'GET' || method === 'POST')) {
      if (method === 'POST') await readBody(req).catch(() => '');
      const u = handleUnsubscribeRequest(url.searchParams, env as NodeJS.ProcessEnv);
      if (!u) return html(res, 400, page('Invalid link', 'This unsubscribe link is invalid or has expired. Reply STOP to any of our messages instead.'));
      // A customer workspace's link names that workspace (the signature covers it): the opt-out lands in THAT workspace only.
      let target = engine;
      if (u.workspaceId && u.workspaceId !== DEFAULT_WORKSPACE) {
        const row = (await db.query<{ id: string }>(`SELECT id FROM workspaces WHERE id=$1 AND status='active'`, [u.workspaceId]))[0];
        if (!row) return html(res, 400, page('Invalid link', 'This unsubscribe link is invalid or has expired. Reply STOP to any of our messages instead.'));
        target = (await runtime.get(row.id)).engine;
      }
      await target.suppress(u.email, 'email', 'unsubscribe link');
      const lead = await target.findLead({ email: u.email });
      if (lead && lead.status !== 'DNC') await target.markDnc(lead.id, 'unsubscribe link');
      await target.handleInbound({ email: u.email, channel: 'email', text: 'unsubscribe' });
      return html(res, 200, page('You are unsubscribed', `${u.email} will not receive further emails from us.`));
    }

    // ----- Own auth -----
    if (await auth.routes.handle(req, res, path)) return;
    if (await workspaces.routes.handle(req, res, path)) return;

    // ----- Admin -----
    if (path.startsWith('/admin')) {
      if (!env.ADMIN_TOKEN) return json(res, 503, { error: 'admin disabled: ADMIN_TOKEN not set' });
      if (!authed(req)) {
        res.setHeader('www-authenticate', 'Bearer');
        return json(res, 401, { error: 'unauthorized' });
      }
      const q = url.searchParams;
      const seg = path.split('/').slice(2); // after /admin
      res.setHeader('cache-control', 'no-store');
      res.setHeader('x-content-type-options', 'nosniff');

      const sres = await handleSettingsApi(
        { config, runtime: runtimeApi, readBody: (max) => readBody(req, max, () => new TooLarge()), host: { proto: headers['x-forwarded-proto'], host: headers['x-forwarded-host'] ?? headers.host } },
        method, seg,
      );
      if (sres) return json(res, sres.status, sres.body);

      const ui = await handleUiApi(
        { db: sdb, engine, env, policy, state, dryRun, get approval() { return rt.approval; }, get baileys() { return rt.baileys; }, analyst, adapters, readBody: () => readBody(req), leadIntake: intake },
        method, seg, q,
      );
      if (ui) return json(res, ui.status, ui.body);

      if (method === 'GET' && seg[0] === 'leads' && seg.length === 1) {
        const limit = Math.min(Number(q.get('limit')) || 100, 500);
        const offset = Number(q.get('offset')) || 0;
        const status = q.get('status');
        const rows = await sdb.query(
          `SELECT l.*, (SELECT max(ts) FROM events e WHERE e.workspace_id=$WS AND e.lead_id = l.id) AS last_event_at FROM leads l
           WHERE l.workspace_id=$WS ${status ? 'AND l.status = $3' : ''} ORDER BY l.created_at DESC, l.id LIMIT $1 OFFSET $2`,
          status ? [limit, offset, status] : [limit, offset],
        );
        return json(res, 200, { leads: rows.map((r) => ({ ...rowToLead(r), lastEventAt: r.last_event_at ? new Date(r.last_event_at).toISOString() : null })) });
      }
      if (method === 'GET' && seg[0] === 'leads' && seg.length === 2 && seg[1] !== 'import') {
        const lead = await engine.getLead(seg[1]!);
        if (!lead) return json(res, 404, { error: 'not found' });
        const events = (await sdb.query('SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 ORDER BY ts, id', [lead.id])).map(rowToEvent);
        const approvals = await sdb.query('SELECT * FROM approvals WHERE workspace_id=$WS AND lead_id=$1 ORDER BY id', [lead.id]);
        const bookings = await sdb.query('SELECT * FROM bookings WHERE workspace_id=$WS AND lead_id=$1 ORDER BY id', [lead.id]);
        return json(res, 200, { lead, timeline: events, approvals, bookings, handoff: await engine.getOpenHandoff(lead.id) });
      }
      if (method === 'POST' && seg[0] === 'leads' && seg[1] === 'import') {
        const consent = q.get('consent') as Consent | null;
        if (consent && !['inbound', 'existing_contact', 'cold'].includes(consent)) return json(res, 400, { error: 'bad consent' });
        const summary = await importLeads(engine, parseCsv(await readBody(req)), { consent: consent ?? undefined });
        return json(res, 200, summary);
      }
      if (method === 'POST' && seg[0] === 'dnd') {
        return json(res, 200, await loadDnd(sdb, await readBody(req)));
      }
      if (method === 'GET' && seg[0] === 'approvals' && seg.length === 1) {
        const rows = await sdb.query(
          `SELECT a.*, l.name AS lead_name, l.company AS lead_company FROM approvals a JOIN leads l ON l.workspace_id = a.workspace_id AND l.id = a.lead_id
           WHERE a.workspace_id=$WS AND a.status = $1 ORDER BY a.id`,
          [q.get('status') || 'pending'],
        );
        return json(res, 200, { approvals: rows });
      }
      if (method === 'POST' && seg[0] === 'approvals' && seg.length === 3 && /^\d+$/.test(seg[1]!)) {
        const id = Number(seg[1]);
        if (seg[2] === 'approve') {
          let edited: { subject?: string; body: string } | undefined;
          const raw = await readBody(req);
          if (raw.trim()) {
            try {
              const b = JSON.parse(raw);
              if (typeof b?.body === 'string' && b.body.trim()) edited = { ...(typeof b.subject === 'string' ? { subject: b.subject } : {}), body: b.body };
            } catch { return json(res, 400, { error: 'invalid json' }); }
          }
          // Approving executes the send right away, so it must respect the pause switch too.
          if (state.paused) return json(res, 409, { ok: false, error: 'Outreach is paused. Resume it before approving drafts.' });
          return json(res, 200, { ok: await engine.approve(id, edited) });
        }
        if (seg[2] === 'reject') return json(res, 200, { ok: await engine.reject(id) });
      }
      if (method === 'GET' && seg[0] === 'report') return json(res, 200, await buildReport(sdb, env));
      if (method === 'POST' && seg[0] === 'pause') { state.paused = true; return json(res, 200, { paused: true }); }
      if (method === 'POST' && seg[0] === 'resume') { state.paused = false; return json(res, 200, { paused: false }); }
      return json(res, 404, { error: 'not found' });
    }

    json(res, 404, { error: 'not found' });
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((e) => {
      console.error('[http] error:', String(e));
      if (!res.headersSent) json(res, 500, { error: 'internal error' });
      else res.end();
    });
  });

  // ----- background work -----
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  const abort = new AbortController();
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await processInbound(engine).catch((e) => console.error('[inbound] recovery failed:', String(e)));
      if (state.paused) return;
      try { await runReplies(engine); } catch (e) { console.error('[replies] failed:', String(e)); }
      // saved agents first (they claim new leads before the strategist wakes them), then the strategist's own wake-ups
      try { await runAgents(engine); } catch (e) { console.error('[agents] failed:', String(e)); }
      try { await runTeam(engine, { find: finderFor(engine) }); } catch (e) { console.error('[missions] failed:', String(e)); }
      await engine.runDueWakeups();
    } catch (e) { console.error('[wakeups] failed:', String(e)); } finally { running = false; }
  };
  // Every other workspace: own error boundary, busy guard and pause flag per workspace; never blocks `default` or the others.
  // No global guard: a slow workspace keeps its own busy flag while the next pass still serves the others.
  const tickWorkspaces = () => track(runtime.tick());
  const summaries = createSummaryRefresher({ db, runtime });
  let reconcileTimer: NodeJS.Timeout | undefined;
  let mailboxTimer: NodeJS.Timeout | undefined;
  const canaryCheck = canaryScheduler(db);
  const researchPurge = researchPurgeScheduler(db, { now: assistantNow });

  return {
    server, engine, db, adapters, assistantContinuations: () => assistant.runContinuations(), dryRun, state, config, policy, auth, workspaces, channels, pairing, runtime, summaries, voice: voiceDelivery, assistantServices,
    get baileys() { return rt.baileys; },
    listen: (port = 0, host = '127.0.0.1') =>
      new Promise((resolve) => server.listen(port, host, () => resolve((server.address() as any).port))),
    startBackground() {
      timer = setInterval(() => { void tick(); tickWorkspaces(); carryOn(); track(summaries.tick()); void canaryCheck().catch((e) => console.error('[canary] failed:', String(e))); }, 5_000);
      timer.unref();
      // the safety net: every agent of every workspace is recomputed on start and every 10 minutes
      track(summaries.reconcile());
      // daily housekeeping rides the reconcile pass: saved research copies older than 30 days go (at most once a day)
      const housekeeping = () => track(researchPurge().catch((e) => console.error('[research] purge failed:', String(e))));
      housekeeping();
      reconcileTimer = setInterval(() => { track(summaries.reconcile()); housekeeping(); }, RECONCILE_EVERY_MS);
      reconcileTimer.unref();
      mailboxTimer = setInterval(() => track(runtime.pollMailboxes()), 60_000);
      mailboxTimer.unref();
      void startTelegramPolling(engine, env, abort.signal);
      // keeps the platform's social webhook right after a key change, without waiting for someone to connect
      if (env.ZERNIO_API_KEY && !channels.dryRunOnly) track(createSocialService({ db, env: () => env, fetch: fetchImpl }).ensureWebhook().catch((e) => console.error('[social] webhook check failed:', String(e))));
      if (rt.baileys) void rt.baileys.start().catch((e) => console.error('[baileys] start failed:', String(e)));
    },
    settled: async () => { while (pending.size) await Promise.all([...pending]); },
    async close() {
      abort.abort();
      await auth.service.settled();
      if (rt.baileys) await rt.baileys.stop().catch((e) => console.error('[baileys] stop failed:', String(e)));
      await pairing.stopAll().catch((e) => console.error('[pairing] stop failed:', String(e)));
      if (timer) clearInterval(timer);
      if (reconcileTimer) clearInterval(reconcileTimer);
      if (mailboxTimer) clearInterval(mailboxTimer);
      await summaries.idle();
      await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections?.(); });
      while (running) await new Promise((r) => setTimeout(r, 20));
      await runtime.idle();
      await Promise.all([...pending]);
      await engine.idle();
      await drainMetering();
      await db.close();
    },
  };
}

async function main() {
  const app = await buildApp(process.env);
  const port = Number(process.env.PORT) || 8080;
  await app.listen(port, process.env.HOST || '0.0.0.0');
  app.startBackground();
  console.log(`Listening on :${port}${app.state.paused ? ' (PAUSED: wakeups not running)' : ''}`);
  let stopping = false;
  const stop = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`${sig}: shutting down`);
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    await app.close().catch((e) => console.error(e));
    process.exit(0);
  };
  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
