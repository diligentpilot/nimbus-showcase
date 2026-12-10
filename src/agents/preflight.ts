import type { Db } from '../db.js';
import { openDb } from '../db.js';
import { Engine } from '../engine.js';
import { FakeAdapter } from '../channels/fake.js';
import type { WorkspaceRuntime } from '../runtime/workspaces.js';
import { scoped } from '../tenancy/scope.js';
import type { Channel, Lead } from '../types.js';
import { applyAgentEdit, patched, type AgentPatch } from './edit.js';
import {
  CHANNEL_OF_WEB, ENRICHMENT_TEMPLATE_TOKENS, nextWindowOpen, scheduleLabel, templateOf, windowOpen,
  type AgentTemplateId, type Autonomy, type EnrichmentTemplateToken, type Schedule, type StepRow, type StopRules, type WebChannel,
} from './model.js';
import { CONFIDENCE_RANK, readEnrichmentSettings, type Confidence } from '../enrichment/index.js';
import { enrollLeadsDetailed, runAgents } from './runner.js';
import { getAgent, getSteps, insertAgent, listAgents, toolsFor, type AgentRow } from './store.js';
import { whenWords } from './schedule.js';

// PREFLIGHT (unit 6.11): "will this work, and what exactly will happen?", answered by running the REAL code in a throwaway shadow world.
//   * A fresh in-memory database (PGlite, all migrations applied) that never touches the real one. It receives ONLY what the plan touches:
//     the audience leads (no message history: only a bare record of earlier sends and replies, so spacing, caps and stop rules behave),
//     their do-not-disturb and opt-out rows, the sending settings rows, the workspace's other agents (paused) and the recent send counts
//     the account pacing needs. No secrets, no message text, no channel credentials: channels are fake adapters, and "connected" is a boolean.
//   * The SAME runner, policy gate and enrolment code as production (runAgents, enrollLeadsDetailed, Engine.agentSend, applyAgentEdit),
//     a fake clock that starts at "now" and is stepped through the whole timeline of the plan.
//   * Output: a verdict (ready | ready_with_heads_up | will_not_work), who is and is not enrolled, every send with time and channel, every
//     hold and warning with its real reason, heads-ups, blockers and the one-tap fixes Nimbus may offer.
// Time box: typically under 3 s, hard cap 8 s. If the shadow world fails, only the deterministic checks run and the result says so.

export interface PreflightSpec {
  name: string; template: AgentTemplateId; goal: string; autonomy: Autonomy; schedule: Schedule; channels: WebChannel[]; stopRules: StopRules; budgetInr: number; steps: StepRow[];
  leadIds?: string[];
}
export interface PreflightCtx { db: Db; workspaceId: string; now: () => Date; runtime: () => Promise<WorkspaceRuntime>; /** Channels known to be connected by other means (the WhatsApp pairing state), which override the adapter's dry-run flag. */ connected?: Partial<Record<Channel, boolean>> }
export type PreflightChange =
  | { kind: 'launch'; spec: PreflightSpec }
  | { kind: 'edit'; agentId: string; patch: AgentPatch };

export type Verdict = 'ready' | 'ready_with_heads_up' | 'will_not_work';
export interface Blocker { code: string; message: string }
export interface AutoFix { id: string; label: string; /** A same-app page for the button, or the change Nimbus can apply once the owner taps. */ href?: string; change?: Record<string, unknown> }
export interface PlannedSend { leadId: string; person: string; channel: Channel; step: number; at: string; text: string }
export interface PlannedHold { person: string; step: number; until: string | null; reason: string }
export interface PreflightResult {
  verdict: Verdict; mode: 'shadow' | 'deterministic'; degraded?: string; tookMs: number;
  enrolled: { leadId: string; name: string }[]; notEnrolled: { leadId: string; name: string; reason: string }[];
  sends: PlannedSend[]; holds: PlannedHold[]; skips: string[]; warnings: { code: string; message: string; count: number }[];
  headsUps: string[]; blockers: Blocker[]; autoFixes: AutoFix[];
  firstSendAt: string | null; waitingForApproval: boolean; tz: string;
  /** Where the time went (ms): gather, open + seed, simulate (and how many runner passes). */ timing?: { gatherMs: number; openMs: number; simMs: number; passes: number };
  /** Edits only: what happens to people already in the flow. */
  impact?: { peopleInFlow: number; keepPlace: number; restarted: number; moved: number; finishNow: number; removed: number; alreadySent: number; nextBefore: string | null; nextAfter: string | null; notes: string[] };
}

const HARD_CAP_MS = 8000;
const HORIZON_MS = 45 * 86_400_000;
const MAX_ITER = 400;
const isOutbound = (s: StepRow) => s.kind === 'message' || s.kind === 'email' || s.kind === 'call';
const CH_WORD: Record<string, string> = { whatsapp: 'WhatsApp', email: 'Email', voice: 'Voice calls' };
const WEB_WORD: Record<WebChannel, string> = { whatsapp: 'WhatsApp', email: 'Email', call: 'Voice calls', instagram: 'Instagram', facebook: 'Facebook' };

/** Keys of an event payload that may be copied into the shadow world (never message text, addresses or secrets). */
const SAFE_PAYLOAD = ['tag', 'agentId', 'agentName', 'step', 'stepId', 'dryRun', 'by', 'conversational'];

interface Seed {
  leads: any[]; events: any[]; suppression: any[]; dnd: any[]; settings: any[]; agents: any[]; steps: any[]; enrollments: any[];
  enrichmentPresence: Record<string, Record<string, boolean>>;
}

const stripAttrs = (a: any) => { const o = a && typeof a === 'object' ? a : {}; return Object.fromEntries(['test_contact', 'inbound', 'agent_id', 'agent_name'].filter((k) => k in o).map((k) => [k, o[k]])); };
const safePayload = (p: any) => Object.fromEntries(SAFE_PAYLOAD.filter((k) => p && k in p).map((k) => [k, p[k]]));
const ins = (db: Db, table: string, rows: any[]) => rows.length ? db.query(`INSERT INTO ${table} SELECT * FROM jsonb_populate_recordset(null::${table}, $1::jsonb)`, [JSON.stringify(rows)]) : Promise.resolve([]);

function enrichmentTokensUsed(steps: StepRow[]): EnrichmentTemplateToken[] {
  const used = new Set<EnrichmentTemplateToken>();
  for (const s of steps) {
    if (!isOutbound(s)) continue;
    const text = `${s.subject ?? ''} ${s.body}`;
    for (const m of text.matchAll(/\{\{\s*(business_summary|city|industry)\s*\}\}|\{\s*(business_summary|city|industry)\s*\}/gi)) {
      const k = (m[1] ?? m[2] ?? '').toLowerCase() as EnrichmentTemplateToken;
      if ((ENRICHMENT_TEMPLATE_TOKENS as readonly string[]).includes(k)) used.add(k);
    }
  }
  return [...used];
}

/** Read what the plan touches from the REAL database (read only). */
async function gather(ctx: PreflightCtx, audience: string[], editAgentIds: string[], now: Date, enrichmentTokens: EnrichmentTemplateToken[]): Promise<Seed> {
  const sdb = scoped(ctx.db, ctx.workspaceId);
  const ids = [...new Set(audience)];
  const since = new Date(now.getTime() - 2 * 86_400_000).toISOString();
  const leadsAud = ids.length ? await sdb.query(`SELECT * FROM leads WHERE workspace_id=$WS AND id = ANY($1::text[])`, [ids]) : [];
  const recent = await sdb.query(`SELECT * FROM events WHERE workspace_id=$WS AND kind IN ('message_sent','call_placed') AND ts >= $1::timestamptz ORDER BY id DESC LIMIT 2000`, [since]);
  const own = ids.length ? await sdb.query(`SELECT * FROM events WHERE workspace_id=$WS AND lead_id = ANY($1::text[]) AND kind IN ('message_sent','call_placed','message_received') ORDER BY id DESC LIMIT 3000`, [ids]) : [];
  const evById = new Map<string, any>(); for (const e of [...recent, ...own]) evById.set(String(e.id), e);
  const have = new Set(leadsAud.map((l: any) => l.id));
  const agents = await listAgents(sdb);
  // other agents' enrolments of the audience (a person may be in several agents), plus the whole flow of an agent being edited
  const enrollments = await sdb.query(`SELECT * FROM agent_enrollments WHERE workspace_id=$WS AND (lead_id = ANY($1::text[]) OR agent_id = ANY($2::text[]))`, [ids, editAgentIds]);
  const enrLeadIds = [...new Set(enrollments.map((e: any) => e.lead_id as string))].filter((id) => !have.has(id));
  const extra = enrLeadIds.length ? await sdb.query(`SELECT * FROM leads WHERE workspace_id=$WS AND id = ANY($1::text[])`, [enrLeadIds]) : [];
  const strangers = [...new Set([...evById.values()].map((e) => e.lead_id as string))].filter((id) => !have.has(id) && !extra.some((l: any) => l.id === id));
  const phones = [...leadsAud, ...extra].map((l: any) => l.phone).filter(Boolean);
  const idents = [...leadsAud, ...extra].flatMap((l: any) => [l.phone, l.email ? String(l.email).toLowerCase() : null]).filter(Boolean);
  const suppression = idents.length ? await sdb.query(`SELECT * FROM suppression WHERE workspace_id=$WS AND identifier = ANY($1::text[])`, [idents]) : [];
  const dnd = phones.length ? await sdb.query(`SELECT * FROM dnd_numbers WHERE workspace_id=$WS AND phone = ANY($1::text[])`, [phones]) : [];
  const settings = await sdb.query(`SELECT * FROM settings WHERE workspace_id=$WS AND key LIKE 'SENDING\\_%'`);
  const steps: any[] = []; for (const a of agents) steps.push(...(await sdb.query(`SELECT * FROM agent_steps WHERE workspace_id=$WS AND agent_id=$1`, [a.id])));
  const enrichmentPresence: Record<string, Record<string, boolean>> = {};
  const checkLeads = [...leadsAud, ...extra];
  if (checkLeads.length && enrichmentTokens.length) {
    const checkIds = checkLeads.map((l: any) => String(l.id));
    for (const l of checkLeads) {
      const attrs = (l.attrs ?? {}) as Record<string, unknown>;
      enrichmentPresence[String(l.id)] = {
        city: typeof attrs.city === 'string' && attrs.city.trim().length > 0,
      };
    }
    const es = await readEnrichmentSettings(ctx.db, ctx.workspaceId);
    const minRank = CONFIDENCE_RANK[es.confidenceThreshold];
    const factRows = await sdb.query<{ lead_id: string; field: string; confidence: Confidence; value: unknown }>(
      `SELECT lead_id, field, confidence, value FROM enrichment_facts
       WHERE workspace_id=$WS AND lead_id = ANY($1::text[]) AND field = ANY($2::text[]) AND expires_at > $3::timestamptz`,
      [checkIds, enrichmentTokens, now.toISOString()],
    );
    for (const r of factRows) {
      if ((CONFIDENCE_RANK[r.confidence] ?? 0) < minRank) continue;
      if (typeof r.value !== 'string' || !r.value.trim()) continue;
      enrichmentPresence[r.lead_id] ??= {};
      enrichmentPresence[r.lead_id]![r.field] = true;
    }
  }
  const redact = (l: any, bare: boolean) => ({ ...l, ...(bare ? { name: 'Someone', company: null, email: null, phone: null, consent: 'owner_provided', status: 'ACTIVE' } : {}), attrs: stripAttrs(l.attrs) });
  return {
    leads: [...leadsAud.map((l: any) => redact(l, false)), ...extra.map((l: any) => redact(l, false)), ...strangers.map((id) => ({ ...redact({ id, workspace_id: ctx.workspaceId, tenant_id: 'default', created_at: now.toISOString(), attrs: {} }, true), id }))],
    events: [...evById.values()].map((e) => ({ lead_id: e.lead_id, ts: e.ts, kind: e.kind, channel: e.channel, direction: e.direction, payload: safePayload(e.payload) })),
    suppression, dnd, settings, agents: agents.map((a) => ({ id: a.id, name: a.name, template: a.template, status: a.status, autonomy: a.autonomy, goal: a.goal, schedule: a.schedule, channels: a.channels, allowed_tools: a.allowedTools, stop_rules: a.stopRules, budget_inr_per_day: a.budgetInr, created_at: a.createdAt, updated_at: a.updatedAt })),
    steps, enrollments, enrichmentPresence,
  };
}

async function seedShadow(shadow: Db, ws: string, seed: Seed, rt: { name?: string }, pausedExcept: string | null): Promise<void> {
  if (ws !== 'default') await shadow.query(`INSERT INTO workspaces (id, name, slug) VALUES ($1,'shadow',$2) ON CONFLICT (id) DO NOTHING`, [ws, `shadow-${ws}`.slice(0, 60)]);
  const w = (rows: any[]) => rows.map((r) => ({ ...r, workspace_id: ws }));
  await ins(shadow, 'leads', w(seed.leads));
  if (seed.events.length) await shadow.query(`INSERT INTO events (workspace_id, lead_id, ts, kind, channel, direction, payload) SELECT $2, x.lead_id, x.ts, x.kind, x.channel, coalesce(x.direction,'system'), coalesce(x.payload,'{}'::jsonb) FROM jsonb_to_recordset($1::jsonb) AS x(lead_id text, ts timestamptz, kind text, channel text, direction text, payload jsonb)`, [JSON.stringify(seed.events), ws]);
  await ins(shadow, 'suppression', w(seed.suppression)); await ins(shadow, 'dnd_numbers', w(seed.dnd)); await ins(shadow, 'settings', w(seed.settings));
  await ins(shadow, 'agents', w(seed.agents.map((a) => ({ ...a, status: a.id === pausedExcept ? 'running' : a.status === 'running' ? 'paused' : a.status }))));
  await ins(shadow, 'agent_steps', w(seed.steps));
  await ins(shadow, 'agent_enrollments', w(seed.enrollments.map((e) => ({ ...e, pending_approval_id: null }))));
  void rt;
}

// ---------------------------------------------------------------------------------------------------------------- the shadow database
// One in-memory database is kept warm for a few minutes after use (opening and migrating one takes seconds on a busy machine), emptied
// before every run and used by one preflight at a time. It holds nothing between runs, and it is a different database from the real one.
const WARM_MS = 3 * 60_000;
let warm: { db: Db } | null = null;
let opening: Promise<Db> | null = null;
let warmTimer: ReturnType<typeof setTimeout> | undefined;
let lock: Promise<unknown> = Promise.resolve();
const RESET = `TRUNCATE leads, events, suppression, dnd_numbers, wakeups, approvals, bookings, research_cache, handoffs, deferred_sends, settings, agents, agent_steps, agent_enrollments RESTART IDENTITY CASCADE; DELETE FROM workspaces WHERE id <> 'default'`;
async function shadowDb(): Promise<Db> {
  if (warm) return warm.db;
  opening ??= openDb().then((db) => { warm = { db }; return db; }).finally(() => { opening = null; });
  return opening;
}
/** Start opening the shadow database in the background (so the first preflight of a conversation is fast). Never throws. */
export function warmShadow(): void { void shadowDb().then(() => touch()).catch(() => undefined); }
function touch() {
  if (warmTimer) clearTimeout(warmTimer);
  warmTimer = setTimeout(() => { const w = warm; warm = null; void w?.db.close().catch(() => undefined); }, WARM_MS);
  warmTimer.unref?.();
}
/** Runs fn with the (emptied) shadow database, one run at a time. */
async function withShadow<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const run = lock.then(async () => {
    const db = await shadowDb();
    await db.exec(RESET);
    touch();
    return fn(db);
  });
  lock = run.catch(() => undefined);
  return run;
}

// ---------------------------------------------------------------------------------------------------------------- the check

const plainName = (n: string) => !n.trim() || /^[+\d\s()-]{6,}$/.test(n.trim()) || /@/.test(n);
const usesName = (steps: StepRow[]) => steps.some((s) => isOutbound(s) && /\{\{?\s*(first_name|name)\s*\}?\}/i.test(s.body));

export async function preflight(ctx: PreflightCtx, change: PreflightChange, o: { capMs?: number } = {}): Promise<PreflightResult> {
  const t0 = Date.now();
  const cap = o.capMs ?? HARD_CAP_MS;
  const now = ctx.now();
  const sdb = scoped(ctx.db, ctx.workspaceId);
  const rt = await ctx.runtime();
  const mode = await rt.engine.sendingMode();
  const paceBursts = await rt.engine.paceBursts();
  const honor = await rt.engine.honorOptOuts();

  // 1. the plan after the change, and the people it concerns
  let spec: PreflightSpec; let patch: AgentPatch | undefined; let real: AgentRow | null = null; let oldSteps: StepRow[] = [];
  if (change.kind === 'edit') {
    real = await getAgent(sdb, change.agentId);
    if (!real) throw new Error('agent not found');
    oldSteps = await getSteps(sdb, real.id); patch = change.patch;
    const p = patched(real, oldSteps, patch);
    spec = { name: p.agent.name, template: p.agent.template, goal: p.agent.goal, autonomy: p.agent.autonomy, schedule: p.agent.schedule, channels: p.agent.channels, stopRules: p.agent.stopRules, budgetInr: p.agent.budgetInr, steps: p.steps };
  } else spec = change.spec;

  const targeted = change.kind === 'edit' ? false : !!spec.leadIds?.length;
  const tpl = templateOf(spec.template);
  let audience: string[] = change.kind === 'launch' ? [...(spec.leadIds ?? [])] : [...(patch!.addLeadIds ?? [])];
  if (change.kind === 'launch' && !targeted && tpl.autoEnroll) audience = (await sdb.query(`SELECT id FROM leads WHERE workspace_id=$WS AND status='NEW' AND coalesce(attrs->>'agent_id','')='' AND coalesce(attrs->>'inbound','')<>'true' ORDER BY created_at, id LIMIT 200`)).map((r: any) => r.id);

  const res: PreflightResult = {
    verdict: 'ready', mode: 'deterministic', tookMs: 0, enrolled: [], notEnrolled: [], sends: [], holds: [], skips: [], warnings: [], headsUps: [], blockers: [], autoFixes: [], firstSendAt: null,
    waitingForApproval: spec.autonomy === 'asks_first', tz: spec.schedule.tz,
  };

  // 2. deterministic checks on the REAL state (always run)
  const outbound = spec.steps.filter(isOutbound);
  if (!outbound.length) res.blockers.push({ code: 'no_outbound_step', message: 'None of the steps contacts anyone, so nothing would ever be sent.' });
  const used = [...new Set(outbound.map((s) => s.channel as Channel))];
  for (const ch of used) {
    if (rt.channels.dryRun[ch] && !ctx.connected?.[ch]) {
      res.blockers.push({ code: `channel_not_connected_${ch}`, message: `${CH_WORD[ch]} is not connected, so nothing can be sent on it.` });
      res.autoFixes.push({ id: `connect_${ch}`, label: `Connect ${CH_WORD[ch] === 'Voice calls' ? 'voice' : CH_WORD[ch]}`, ...(ch === 'voice' ? {} : { href: `/app/integrations?open=${ch}` }) });
    }
  }
  if (!windowOpen(spec.schedule, now)) {
    const at = nextWindowOpen(spec.schedule, now);
    res.headsUps.push(`The sending window (${scheduleLabel(spec.schedule)}) is closed right now, so the first message waits until ${whenWords(at, now, spec.schedule.tz)}.`);
    res.autoFixes.push({ id: 'open_window', label: 'Send any time', change: { window: { from: '00:00', to: '23:59' } } });
  }
  if (spec.autonomy === 'asks_first') res.headsUps.push('This agent asks you before each message, so nothing goes out until you approve it.');

  // 3. the shadow world
  const enrichmentTokens = enrichmentTokensUsed(spec.steps);
  let enrichmentPresence: Record<string, Record<string, boolean>> = {};
  let placeholderTargetIds: string[] = [...audience];
  const deadline = t0 + cap;
  let awaitingOutcomeCount = 0;
  try {
    const seed = await gather(ctx, audience, change.kind === 'edit' ? [change.agentId, ...(change.patch.moveFrom ?? [])] : [], now, enrichmentTokens);
    enrichmentPresence = seed.enrichmentPresence;
    if (change.kind === 'edit') {
      placeholderTargetIds = [...new Set([
        ...audience,
        ...seed.enrollments
          .filter((e: any) => e.agent_id === change.agentId && e.state === 'active')
          .map((e: any) => String(e.lead_id)),
      ])];
    }
    const tg = Date.now() - t0; const to = Date.now(); let ts0 = 0;
    await withShadow(async (shadow) => {
    const ws = ctx.workspaceId;
    ts0 = Date.now();
    await seedShadow(shadow, ws, seed, {}, change.kind === 'edit' ? change.agentId : null);
    const adapters = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
    let clock = now.getTime();
    const engine = new Engine({ db: shadow, workspaceId: ws, adapters, policy: rt.policy, approval: rt.approval, sendingMode: mode, paceBursts, honorOptOuts: honor, now: () => new Date(clock) });
    const base = Number((await shadow.query(`SELECT coalesce(max(id),0)::bigint AS m FROM events WHERE workspace_id=$1`, [ws]))[0].m);
    const agentId = change.kind === 'edit' ? change.agentId : 'preflight_agent';
    const nextOf = async () => (await shadow!.query(`SELECT min(next_run_at) AS m FROM agent_enrollments WHERE workspace_id=$1 AND agent_id=$2 AND state='active' AND next_run_at IS NOT NULL`, [ws, agentId]))[0]?.m as string | null;

    if (change.kind === 'launch') {
      await insertAgent(engine.sdb, { id: agentId, name: spec.name, template: spec.template, status: 'running', autonomy: spec.autonomy, goal: spec.goal, schedule: spec.schedule, channels: spec.channels, allowedTools: toolsFor(spec.channels), stopRules: { ...spec.stopRules, ...(targeted ? { onlyLeads: spec.leadIds! } : {}) }, budgetInr: spec.budgetInr }, spec.steps, new Date(clock));
      if (targeted) {
        const row = (await getAgent(engine.sdb, agentId))!;
        const r = await enrollLeadsDetailed(engine, row, spec.steps, spec.leadIds!);
        res.notEnrolled.push(...r.skipped.map((s) => ({ leadId: s.leadId, name: s.name, reason: s.reason })));
        res.headsUps.push(...r.notes);
      }
    } else {
      const row = (await getAgent(engine.sdb, agentId))!;
      const before = await nextOf();
      const inFlow = await engine.sdb.query<any>(`SELECT current_step FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1 AND state='active'`, [agentId]);
      const out = await applyAgentEdit(engine, row, patch!, new Date(clock));
      if (out.added) { res.notEnrolled.push(...out.added.skipped.map((s) => ({ leadId: s.leadId, name: s.name, reason: s.reason }))); res.headsUps.push(...out.added.notes); }
      const alreadySent = inFlow.reduce((n: number, e: any) => n + Number(e.current_step), 0);
      res.impact = { peopleInFlow: inFlow.length, keepPlace: out.rescheduled || (inFlow.length - out.removed - out.restarted - out.finished), restarted: out.restarted, moved: out.moved, finishNow: out.finished, removed: out.removed, alreadySent, nextBefore: before, nextAfter: await nextOf(), notes: [] };
      if (patch!.restart && alreadySent > 0) res.impact.notes.push(`Restarting puts everyone back at step 1, so the ${alreadySent} ${alreadySent === 1 ? 'message' : 'messages'} already sent to these people will go out again.`);
      if (!patch!.restart && alreadySent > 0) res.impact.notes.push('Messages already sent stay sent. People carry on from where they are, with the new plan from their next step.');
      if (out.finished) res.impact.notes.push(`${out.finished} ${out.finished === 1 ? 'person has' : 'people have'} already done every step of the shorter plan, so they finish now.`);
    }

    const tOpen = ts0 - to; const ts = Date.now(); let passes = 0;
    // step the fake clock through the whole timeline
    const stopAt = now.getTime() + HORIZON_MS;
    for (let i = 0; i < MAX_ITER && Date.now() < deadline; i++) {
      await runAgents(engine, { rng: () => 0.5 }); passes++;
      const m = await nextOf();
      if (!m) break;
      const t = new Date(m).getTime();
      if (t > stopAt) break;
      clock = Math.max(t, clock + 1000);
    }
    res.timing = { gatherMs: tg, openMs: tOpen, simMs: Date.now() - ts, passes };
    if (Date.now() >= deadline) throw new Error(`shadow world took too long (${JSON.stringify(res.timing)})`);

    // 4. read the outcome from the shadow database
    const nameOf = new Map<string, string>((await engine.sdb.query<any>(`SELECT id, name FROM leads WHERE workspace_id=$WS`)).map((l: any) => [l.id, l.name]));
    const enr = await engine.sdb.query<any>(`SELECT lead_id, state, current_step, awaiting_attempt FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1`, [agentId]);
    awaitingOutcomeCount = enr.filter((e: any) => e.state === 'active' && e.awaiting_attempt !== null).length;
    res.enrolled = enr.map((e: any) => ({ leadId: e.lead_id, name: nameOf.get(e.lead_id) ?? '' }));
    const evs = await engine.sdb.query<any>(`SELECT id, lead_id, ts, kind, channel, payload FROM events WHERE workspace_id=$WS AND id > $1 ORDER BY id`, [base]);
    const stepIndex = (p: any) => Number(p?.step ?? 0);
    for (const e of evs) {
      const p = e.payload ?? {};
      if ((e.kind === 'message_sent' || e.kind === 'call_placed' || e.kind === 'call_queued') && p.tag === `agent:${agentId}`) {
        const text = String(p.body ?? p.objective ?? p.intent ?? '').replace(/\s+/g, ' ').slice(0, 240);
        res.sends.push({ leadId: e.lead_id, person: nameOf.get(e.lead_id) ?? '', channel: e.channel as Channel, step: stepIndex(p) + 1, at: new Date(e.ts).toISOString(), text });
      } else if (e.kind === 'policy_block' && p.agentId === agentId) {
        const reason = String(p.reason ?? '').replace(/^plan pacing:\s*/i, '');
        if (!res.holds.some((h) => h.person === (nameOf.get(e.lead_id) ?? '') && h.reason === reason && h.step === stepIndex(p) + 1)) res.holds.push({ person: nameOf.get(e.lead_id) ?? '', step: stepIndex(p) + 1, until: p.retryAt ?? null, reason });
      } else if (e.kind === 'policy_warning' && (p.agentId === agentId || !p.agentId)) {
        const w = res.warnings.find((x) => x.code === p.code); if (w) w.count += Number(p.count ?? 1); else res.warnings.push({ code: String(p.code), message: String(p.message ?? ''), count: Number(p.count ?? 1) });
      } else if (e.kind === 'note' && p.agentId === agentId && p.agentEvent === 'skipped') res.skips.push(String(p.text ?? '').slice(0, 200));
    }
    res.mode = 'shadow';
    res.waitingForApproval = spec.autonomy === 'asks_first' && ((await engine.sdb.query<any>(`SELECT count(*)::int AS n FROM approvals WHERE workspace_id=$WS AND status='pending'`))[0]?.n ?? 0) > 0;
    // asks-first agents stop at an approval: predicted "sends" are the approvals waiting
    const firstTimes = res.sends.map((s) => s.at).sort();
    res.firstSendAt = firstTimes[0] ?? (res.waitingForApproval ? (await nextOf()) ?? null : null);
    if (change.kind === 'launch' && !targeted && enr.length === 0 && !tpl.autoEnroll) res.notEnrolled.push({ leadId: '', name: 'Everyone', reason: 'this kind of agent only works on people you add to it' });
    });
  } catch (e) {
    res.mode = 'deterministic'; res.degraded = `The full simulation could not run (${e instanceof Error ? e.message.slice(0, 80) : 'unknown'}), so only the basic checks were done.`;
    if (change.kind === 'launch' && targeted) {
      const leads = (await Promise.all(spec.leadIds!.map(async (id) => (await sdb.query(`SELECT id, name FROM leads WHERE workspace_id=$WS AND id=$1`, [id]))[0]))).filter(Boolean);
      res.enrolled = leads.map((l: any) => ({ leadId: l.id, name: l.name }));
    }
  }

  // 5. verdict from what actually happened
  const audienceLeads = audience.length ? (await sdb.query<Lead>(`SELECT id, name, phone, email, consent, status FROM leads WHERE workspace_id=$WS AND id = ANY($1::text[])`, [audience])) : [];
  if (usesName(spec.steps)) {
    const nameless = audienceLeads.filter((l) => plainName(l.name));
    if (nameless.length) res.headsUps.push(`${nameless.length === 1 ? nameless[0]!.name || 'One person has' : `${nameless.length} people have`} no real name on record, so "{first_name}" would read "there" in the message.`);
  }
  if (enrichmentTokens.length && placeholderTargetIds.length) {
    for (const token of enrichmentTokens) {
      const missingCount = placeholderTargetIds.filter((lid) => !enrichmentPresence[lid]?.[token]).length;
      if (missingCount > 0) {
        const label = token.replace('_', ' ');
        res.headsUps.push(`${missingCount} of ${placeholderTargetIds.length} ${placeholderTargetIds.length === 1 ? 'person has' : 'people have'} no ${label} on record, so "{${token}}" would be blank in the message.`);
      }
    }
  }
  if (res.mode === 'shadow') {
    if (change.kind === 'launch' && res.enrolled.length === 0) {
      if (targeted || !tpl.autoEnroll) res.blockers.push({ code: 'nobody_enrolled', message: `Nobody would be in this agent, so nothing would send${res.notEnrolled.length ? `: ${res.notEnrolled.slice(0, 3).map((n) => `${n.name} (${n.reason})`).join('; ')}` : ''}.` });
      else res.headsUps.push('Nobody is in it yet. It takes new people as they arrive.');
      if (targeted || !tpl.autoEnroll) res.autoFixes.push({ id: 'add_people', label: 'Add people', href: '/app/people' });
    } else if (res.enrolled.length > 0 && res.sends.length === 0 && !res.waitingForApproval && !res.blockers.length && outbound.length) {
      const namedCause = res.holds[0]?.reason ?? res.skips[0] ?? null;
      if (namedCause && change.kind !== 'edit') {
        res.blockers.push({ code: 'nothing_would_send', message: `Nothing would be sent to anyone: ${namedCause}.` });
      } else if (namedCause) {
        res.headsUps.push(`After this change nothing would be sent for now: ${namedCause}.`);
      } else {
        const detail = awaitingOutcomeCount > 0
            ? `${awaitingOutcomeCount} ${awaitingOutcomeCount === 1 ? 'person is' : 'people are'} waiting on a call outcome`
            : `${res.enrolled.length} ${res.enrolled.length === 1 ? 'person is' : 'people are'} in the flow`;
        res.headsUps.push(`I could not simulate this change (${detail}), here is what I checked: ${outbound.length} outbound ${outbound.length === 1 ? 'step' : 'steps'} for ${res.enrolled.length} ${res.enrolled.length === 1 ? 'person' : 'people'}.`);
      }
    }
    if (res.holds.length) res.headsUps.push(...[...new Set(res.holds.slice(0, 3).map((h) => `Message ${h.step} to ${h.person} would wait${h.until ? ` until ${whenWords(h.until, now, spec.schedule.tz)}` : ''}: ${h.reason}.`))]);
    for (const w of res.warnings.slice(0, 3)) res.headsUps.push(`${w.message}${w.count > 1 ? ` (${w.count} messages)` : ''}`);
    if (res.skips.length && res.sends.length) res.headsUps.push(...res.skips.slice(0, 2));
  }
  res.headsUps = [...new Set(res.headsUps)].slice(0, 8);
  res.verdict = res.blockers.length ? 'will_not_work' : res.headsUps.length || res.warnings.length ? 'ready_with_heads_up' : 'ready';
  res.tookMs = Date.now() - t0;
  return res;
}

/** The short sentence the card and Nimbus use for a verdict. */
export function verdictLine(r: PreflightResult): string {
  if (r.verdict === 'will_not_work') return `This will not work yet: ${r.blockers.map((b) => b.message).join(' ')}`;
  const n = r.sends.length;
  const first = r.firstSendAt ? ` First message ${whenWords(r.firstSendAt, new Date(), r.tz)}.` : '';
  return r.verdict === 'ready' ? `Checked: this will work. ${n ? `${n} ${n === 1 ? 'message' : 'messages'} planned.` : ''}${first}` : `Checked: this will work, with ${r.headsUps.length === 1 ? 'one thing' : 'a few things'} to know.${first}`;
}

export { CHANNEL_OF_WEB, WEB_WORD };
