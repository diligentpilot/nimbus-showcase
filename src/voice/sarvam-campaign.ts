import { fileURLToPath } from 'node:url';
import { openDbFromEnv, type Db } from '../db.js';
import { rowToEvent, rowToLead } from '../engine.js';
import { isSuppressed } from '../policy.js';
import { ws } from '../tenancy/scope.js';
import { loadPlaybook } from '../agents/index.js';
import { callVariables } from './agent.js';
import { missingSarvamEnv, sarvamConfig, sarvamRequest, type SarvamConfig } from '../channels/sarvam.js';
import type { Lead, LeadContext } from '../types.js';

// Sarvam outbound CAMPAIGNS from the command line.
//
//   npx tsx src/voice/sarvam-campaign.ts create --name "Nov batch" --start 2026-11-02T09:00:00+05:30 --end 2026-11-06T18:00:00+05:30 [--rate 0.5] [--yes]
//   npx tsx src/voice/sarvam-campaign.ts upload --campaign <id> --leads-from-db [--ids a,b,c] [--limit N] [--objective "..."] [--yes]
//   npx tsx src/voice/sarvam-campaign.ts status --campaign <id> --action pause|resume|cancel [--yes]
//
// SAFE BY DEFAULT: without --yes (or with --dry-run) nothing is created, uploaded or recorded; you only see what WOULD happen.
//
// !!! IMPORTANT: once a cohort is uploaded, Sarvam dials those people on ITS OWN schedule and retries. Campaign dials are NOT
// governed by the engine's per-lead wake-ups, strategist, approvals or policy checks. They are governed only by (1) the pre-upload
// filter in selectCohort() below and (2) Sarvam's own calling window / retries / rate. Use campaigns for pre-cleared batches only.
// A lead who later says STOP or is marked DNC in our DB is NOT removed from an already-uploaded cohort: use `status --action pause`
// or `cancel` (and Sarvam's org-wide DND list) for that.

type Env = Record<string, string | undefined>;

const E164 = /^\+[1-9]\d{7,14}$/;
export const CAMPAIGN_OBJECTIVE = 'sarvam campaign';

// ---------- payload builders ----------
export function hhmm(hour: number): string {
  return `${String(Math.min(24, Math.max(0, Math.floor(hour)))).padStart(2, '0')}:00`;
}

// ASSUMPTION (Sarvam docs disagree with their OpenAPI): the OpenAPI says connection_configs[].agent_phone_number, the docs example
// says connection_configs[].phone_numbers. We send both. If Sarvam answers 422 about unknown fields, edit this one function.
export function connectionConfig(cfg: SarvamConfig): Record<string, unknown> {
  // VERIFIED against the live API (2026-11-27): connection_configs[].phone_numbers is REQUIRED (a 422 names it when missing), even though the OpenAPI schema omits it.
  return { connection_id: cfg.connectionId, agent_phone_number: cfg.agentPhoneNumber, phone_numbers: [cfg.agentPhoneNumber] };
}

// ASSUMPTION (same disagreement): the docs example and the webhook page put webhook_config inside app_config; the OpenAPI puts it
// at the top level. We follow the docs. If webhooks never arrive, move it. Isolated here.
export function campaignWebhook(cfg: SarvamConfig, metadata: Record<string, string> = {}): { inAppConfig: Record<string, unknown> } {
  return { inAppConfig: cfg.webhookUrl ? { webhook_config: { url: cfg.webhookUrl, metadata: { source: 'gtm-agents', ...metadata } } } : {} };
}

/** The calling window of a campaign. Unset = the server's global contact hours (the legacy CLI). Agent campaigns pass the AGENT's own schedule. */
export interface CampaignSchedule { days: string[]; from: string; to: string; tz: string }
export const ALL_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const AGENT_DAYS: Record<string, string[]> = { every_day: ALL_DAYS, weekdays: ALL_DAYS.slice(0, 5), mon_sat: ALL_DAYS.slice(0, 6), monday: ['Monday'] };
/** An agent's schedule (days, from, to, tz) as the campaign's allowed_schedule. */
export function scheduleOfAgent(s: { days: string; from: string; to: string; tz: string }): CampaignSchedule {
  return { days: AGENT_DAYS[s.days] ?? ALL_DAYS, from: s.from, to: s.to, tz: s.tz };
}

export interface CampaignOpts {
  name: string; start: string; end: string; rate?: number; description?: string;
  /** The agent's own window (owner-set). Unset: CONTACT_WINDOW_START/END from the environment (legacy CLI). */
  schedule?: CampaignSchedule;
  /** Sarvam retries per person (busy / no answer). Default 1 (legacy CLI); agent campaigns pass 0 so an outcome is final and the plan decides what next. */
  retries?: number;
  /** Echoed back on every webhook (campaign wide). */
  metadata?: Record<string, string>;
}

export function buildCampaignPayload(opts: CampaignOpts, env: Env, cfg: SarvamConfig): Record<string, unknown> {
  const n = (k: string, d: number) => (env[k] !== undefined && env[k] !== '' && Number.isFinite(Number(env[k])) ? Number(env[k]) : d);
  const start = new Date(opts.start), end = new Date(opts.end);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new Error('--start and --end must be ISO 8601 timestamps');
  if (end <= start) throw new Error('--end must be after --start');
  const rate = opts.rate ?? 0.5;
  if (!(rate >= 0.1 && rate <= 500)) throw new Error('--rate must be between 0.1 and 500 attempts per second');
  return {
    name: opts.name,
    ...(opts.description ? { description: opts.description.slice(0, 150) } : {}),
    app_config: {
      app_id: cfg.appId,
      app_version: cfg.appVersion,
      app_type: 'agent',
      attempts_per_second: rate,
      connection_configs: [connectionConfig(cfg)],
      retry_config: {
        max_retries: opts.retries ?? 1,
        retry_interval_minutes: 60,
        retry_on: {
          busy: { enabled: (opts.retries ?? 1) > 0 },
          no_answer: { enabled: (opts.retries ?? 1) > 0 },
          failed: { enabled: false },
          short_duration: { enabled: false, threshold_seconds: 30 },
        },
      },
      ...campaignWebhook(cfg, opts.metadata).inAppConfig,
    },
    start_timestamp: start.toISOString(),
    end_timestamp: end.toISOString(),
    allowed_schedule: opts.schedule
      ? { allowed_start_time: opts.schedule.from, allowed_end_time: opts.schedule.to > opts.schedule.from ? opts.schedule.to : '23:59', allowed_days: opts.schedule.days, timezone: opts.schedule.tz }
      : {
        allowed_start_time: hhmm(n('CONTACT_WINDOW_START', 9)),
        allowed_end_time: hhmm(n('CONTACT_WINDOW_END', 21)),
        allowed_days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
        timezone: env.TZ || 'Asia/Kolkata',
      },
  };
}

// ---------- the pre-upload safety filter ----------
export interface Exclusion { lead: Lead; reason: string }
export interface CohortSelection { included: Lead[]; excluded: Exclusion[]; /** Free mode only: what an owner should know about people who were still included, by lead id. */ warnings?: Map<string, string[]> }

/**
 * The pre-upload filter. `db` decides the workspace (a plain Db means the legacy default workspace, a ScopedDb its own: never pass a plain
 * Db for a customer workspace). Strict (default): consent, DND, recent-call and status rules exclude people (the legacy CLI).
 * `free: true` (non-default workspaces, owner direction "inform, never obstruct"): only the hard lines exclude (no usable number, the person's own
 * opt-out, status that ended the conversation); consent, the DND registry and a recent call become warnings returned in `warnings`.
 */
export async function selectCohort(db: Db, env: Env, opts: { ids?: string[]; limit?: number; now?: Date; free?: boolean } = {}): Promise<CohortSelection> {
  db = ws(db);
  const now = opts.now ?? new Date();
  const rows = opts.ids
    ? (opts.ids.length ? await db.query('SELECT * FROM leads WHERE workspace_id=$WS AND id = ANY($1::text[]) ORDER BY created_at, id', [opts.ids]) : []) // an explicit empty list selects nobody
    : await db.query('SELECT * FROM leads WHERE workspace_id=$WS ORDER BY created_at, id');
  const allowCold = env.ALLOW_COLD_CALLS === 'true';
  const recentCut = new Date(now.getTime() - 20 * 3600 * 1000).toISOString(); // policy.minHoursBetweenSameChannel
  const included: Lead[] = [];
  const excluded: Exclusion[] = [];
  const seenPhones = new Set<string>();
  const warnings = new Map<string, string[]>();
  for (const row of rows) {
    const lead = rowToLead(row);
    const no = (reason: string) => void excluded.push({ lead, reason });
    const warn = (text: string) => void warnings.set(lead.id, [...(warnings.get(lead.id) ?? []), text]);
    if (opts.limit !== undefined && included.length >= opts.limit) { no('over --limit'); continue; }
    if (lead.status !== 'ACTIVE' && lead.status !== 'NEW') { no(`status ${lead.status}`); continue; }
    if (!lead.phone) { no('no phone'); continue; }
    if (!E164.test(lead.phone)) { no('phone not E.164'); continue; }
    if (await isSuppressed(db, lead)) { no('suppressed'); continue; }
    const onDnd = (await db.query('SELECT 1 FROM dnd_numbers WHERE workspace_id=$WS AND phone=$1', [lead.phone])).length > 0;
    if (onDnd) { if (opts.free) warn('this number is on the do-not-disturb registry'); else { no('on DND list'); continue; } }
    if (lead.consent === 'cold' && !allowCold) { if (opts.free) warn('this person is a cold contact'); else { no('cold lead and ALLOW_COLD_CALLS is not true'); continue; } }
    const recent = (await db.query(`SELECT 1 FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind IN ('call_placed','call_queued') AND ts > $2::timestamptz LIMIT 1`, [lead.id, recentCut])).length > 0;
    if (recent) { if (opts.free) warn('this person was called in the last 20 hours'); else { no('called in the last 20h'); continue; } }
    if (seenPhones.has(lead.phone)) { no('duplicate phone in batch'); continue; }
    seenPhones.add(lead.phone);
    included.push(lead);
  }
  return { included, excluded, ...(opts.free ? { warnings } : {}) };
}

export function summarize(sel: CohortSelection): string {
  const byReason = new Map<string, number>();
  for (const e of sel.excluded) byReason.set(e.reason, (byReason.get(e.reason) ?? 0) + 1);
  const lines = [`Included: ${sel.included.length}`, `Excluded: ${sel.excluded.length}`];
  for (const [r, c] of [...byReason].sort((a, b) => b[1] - a[1])) lines.push(`  - ${r}: ${c}`);
  return lines.join('\n');
}

// agent variables must match the input variables defined on the agent (see sarvam-prompt.ts); values must be strings.
export async function buildStreamUsers(db: Db, leads: Lead[], env: Env, objective: string, now: Date): Promise<Record<string, unknown>[]> {
  db = ws(db);
  const playbook = loadPlaybook(env as NodeJS.ProcessEnv);
  const users: Record<string, unknown>[] = [];
  for (const lead of leads) {
    const rows = await db.query(`SELECT * FROM (SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 ORDER BY ts DESC, id DESC LIMIT 60) t ORDER BY ts ASC, id ASC`, [lead.id]);
    const ctx: LeadContext = {
      lead, timeline: rows.map(rowToEvent), now: now.toISOString(), stepsDone: { email: 0, whatsapp: 0, voice: 0 }, channelsAvailable: ['voice'], playbook,
    };
    users.push({ user_phone_number: lead.phone, user_identifier: lead.id, app_variables: callVariables(ctx, objective, env as NodeJS.ProcessEnv) });
  }
  return users;
}

export function cohortName(base: string, chunk: number, total: number): string {
  const safe = base.replace(/[^\w\- ]/g, '-');
  const suffix = total > 1 ? `-${chunk + 1}` : '';
  return safe.slice(0, 50 - suffix.length) + suffix;
}

// ---------- commands ----------
type Log = (s: string) => void;
function requireConfig(env: Env, needWebhook: boolean): SarvamConfig {
  const cfg = sarvamConfig(env);
  if (!cfg) throw new Error(`missing env: ${missingSarvamEnv(env).join(', ')}`);
  if (needWebhook && !cfg.webhookUrl) throw new Error('SARVAM_WEBHOOK_URL is not set: outcomes (DNC, bookings) would be lost');
  return cfg;
}

export async function runCreate(env: Env, a: { name: string; start: string; end: string; rate?: number; yes: boolean; dryRun: boolean }, log: Log = console.log): Promise<{ campaignId?: string }> {
  const cfg = requireConfig(env, true);
  if (cfg.webhookUrl && !/[?&]secret=/.test(cfg.webhookUrl)) log('WARNING: SARVAM_WEBHOOK_URL has no ?secret=... so our server will reject every webhook.');
  const payload = buildCampaignPayload(a, env, cfg);
  log(JSON.stringify(payload, null, 2));
  if (!a.yes || a.dryRun) { log('\nDRY RUN: nothing was created. Re-run with --yes to create the campaign.'); return {}; }
  const r = await sarvamRequest(cfg, 'scheduling', 'campaigns', 'POST', payload);
  if (!r.ok) throw new Error(r.error);
  log(`\nCreated campaign ${String(r.body.campaign_id)} (status ${String(r.body.status)}). It starts automatically at start_timestamp but only dials once a cohort is uploaded.`);
  return { campaignId: String(r.body.campaign_id) };
}

export async function runUpload(
  db: Db, env: Env,
  a: { campaignId: string; ids?: string[]; limit?: number; objective?: string; cohortName?: string; yes: boolean; dryRun: boolean },
  log: Log = console.log, now = new Date(),
): Promise<{ selection: CohortSelection; uploaded: number }> {
  db = ws(db);
  const cfg = requireConfig(env, false);
  const sel = await selectCohort(db, env, { ids: a.ids, limit: a.limit, now });
  log(summarize(sel));
  for (const e of sel.excluded.slice(0, 25)) log(`  excluded ${e.lead.id} ${e.lead.name}: ${e.reason}`);
  if (sel.excluded.length > 25) log(`  ... and ${sel.excluded.length - 25} more`);
  if (!sel.included.length) { log('Nothing to upload.'); return { selection: sel, uploaded: 0 }; }
  if (!a.yes || a.dryRun) {
    log(`\nDRY RUN: nothing was uploaded or recorded. These ${sel.included.length} leads WOULD be dialed by Sarvam (not governed by engine policy after upload). Re-run with --yes.`);
    return { selection: sel, uploaded: 0 };
  }
  const objective = a.objective || 'Introduce us and offer a 20-minute meeting';
  const base = a.cohortName || `batch-${now.toISOString().slice(0, 16).replace(/[:T]/g, '')}`;
  const chunks: Lead[][] = [];
  for (let i = 0; i < sel.included.length; i += 1000) chunks.push(sel.included.slice(i, i + 1000));
  let uploaded = 0;
  for (let i = 0; i < chunks.length; i++) {
    const users = await buildStreamUsers(db, chunks[i]!, env, objective, now);
    const r = await sarvamRequest(cfg, 'scheduling', `campaigns/${encodeURIComponent(a.campaignId)}/cohorts/stream`, 'POST', { name: cohortName(base, i, chunks.length), users });
    if (!r.ok) throw new Error(`${r.error} (${uploaded} leads uploaded before this failure; they ARE queued at Sarvam)`);
    // Record the dial so the engine's caps and analytics see it. Only after Sarvam accepted the chunk.
    for (const lead of chunks[i]!) {
      await db.query(
        `INSERT INTO events (workspace_id, lead_id, ts, kind, channel, direction, payload) VALUES ($WS,$1,$2::timestamptz,'call_placed','voice','out',$3::jsonb)`,
        [lead.id, now.toISOString(), JSON.stringify({ objective: CAMPAIGN_OBJECTIVE, campaignId: a.campaignId, cohortId: r.body.cohort_id ?? null })],
      );
    }
    uploaded += chunks[i]!.length;
    log(`Uploaded chunk ${i + 1}/${chunks.length}: ${chunks[i]!.length} leads, cohort ${String(r.body.cohort_id)} (${String(r.body.status)}). Poll the campaign page for valid/rejected counts.`);
  }
  return { selection: sel, uploaded };
}

export async function runStatus(env: Env, a: { campaignId: string; action: string; yes: boolean }, log: Log = console.log) {
  const cfg = requireConfig(env, false);
  if (!['pause', 'resume', 'cancel'].includes(a.action)) throw new Error('--action must be pause, resume or cancel');
  if (!a.yes) { log(`DRY RUN: would ${a.action} campaign ${a.campaignId}. Re-run with --yes.`); return; }
  const r = await sarvamRequest(cfg, 'scheduling', `campaigns/${encodeURIComponent(a.campaignId)}/status`, 'PUT', { action: a.action });
  if (!r.ok) throw new Error(r.error);
  log(`Campaign ${a.campaignId} is now ${String(r.body.status)}.`);
}

// ---------- CLI ----------
export function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string | true> } {
  const [cmd = '', ...rest] = argv;
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--')) { flags[k] = next; i++; } else flags[k] = true;
  }
  return { cmd, flags };
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const str = (k: string) => (typeof flags[k] === 'string' ? (flags[k] as string) : undefined);
  const yes = flags.yes === true, dryRun = flags['dry-run'] === true;
  if (cmd === 'create') {
    const name = str('name'), start = str('start'), end = str('end');
    if (!name || !start || !end) throw new Error('create needs --name, --start and --end');
    await runCreate(process.env, { name, start, end, rate: str('rate') ? Number(str('rate')) : undefined, yes, dryRun });
  } else if (cmd === 'upload') {
    const campaignId = str('campaign');
    if (!campaignId) throw new Error('upload needs --campaign');
    if (flags['leads-from-db'] !== true) throw new Error('upload needs --leads-from-db (the only supported source)');
    const db = await openDbFromEnv(process.env);
    try {
      await runUpload(db, process.env, {
        campaignId, yes, dryRun, objective: str('objective'), cohortName: str('cohort'),
        ids: str('ids')?.split(',').map((s) => s.trim()).filter(Boolean), limit: str('limit') ? Number(str('limit')) : undefined,
      });
    } finally { await db.close(); }
  } else if (cmd === 'status') {
    const campaignId = str('campaign');
    if (!campaignId) throw new Error('status needs --campaign');
    await runStatus(process.env, { campaignId, action: str('action') ?? '', yes });
  } else {
    console.log('usage: sarvam-campaign.ts create|upload|status ... (see header of this file). Dry run unless --yes.');
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(String(e instanceof Error ? e.message : e)); process.exit(1); });
}
