import { randomBytes } from 'node:crypto';
import type { Db } from '../db.js';
import type { Engine } from '../engine.js';
import type { Lead, LeadContext } from '../types.js';
import { scoped } from '../tenancy/scope.js';
import { localYmd, startOfLocalDay } from '../ops/ui-api.js';
import { getAgent, type AgentRow } from '../agents/store.js';
import { minutesOf, renderTemplate, type StepRow } from '../agents/model.js';
import { completeVoiceStep } from '../agents/runner.js';
import { pickVariables, sarvamRequest, type SarvamConfig } from '../channels/sarvam.js';
import { callVariables } from './agent.js';
import { buildCampaignPayload, cohortName, scheduleOfAgent, selectCohort } from './sarvam-campaign.js';
import { newAttemptRef, profileConfig } from './config.js';
import { parseSarvamEvent } from './outcomes.js';
import { VoiceProfiles, profileReadiness, type VoiceProfile } from './profiles.js';

// Campaign delivery for agent VOICE STEPS in customer workspaces (unit 7.1). A due call step is not dialled one by one: the runner groups
// the steps of one agent that are due in a pass and hands them here. We create ONE Sarvam campaign per agent + profile + local day (window and
// pace from the agent's own schedule), then stream a cohort of the newly due people into it. Each person gets a row in `voice_attempts`
// (our `attempt_ref` is the cohort row's user_identifier, so the webhook maps back to workspace, agent, lead and step) and a `call_queued` event.
// The step is "queued" until the webhook reports a final outcome, then "done" (see completeVoiceStep in the runner), or until a max wait passes.
//
// Principle (owner, DECISIONS.md): inform, never obstruct. Consent, the do-not-disturb registry, a recent call: warnings recorded on the attempt, the
// event and the campaign counter, never a reason to skip. Hard lines only: no usable number, the person's own opt-out.

type Env = Record<string, string | undefined>;

export interface VoiceDeliveryDeps {
  db: Db;
  /** The PLATFORM environment (SARVAM_API_KEY, SARVAM_WEBHOOK_SECRET, PUBLIC_URL, SETTINGS_ENCRYPTION_KEY). */
  env: () => Env;
  fetch?: typeof fetch;
  /** Never call Sarvam (test mode / dry-run-only registry): campaigns and cohorts are simulated and recorded with dryRun:true. */
  dryRun: boolean;
  /** Default 24 hours. */
  maxWaitHours?: number;
}

export interface DueCall { leadId: string; lead: Lead; step: StepRow }

export type QueueResult =
  | { leadId: string; kind: 'queued'; attemptRef: string; campaignId: string; awaitingUntil: Date; warnings: string[] }
  | { leadId: string; kind: 'skip'; reason: string }   // technically impossible for this person: the runner moves to the next step with a note
  | { leadId: string; kind: 'defer'; reason: string }  // not now (setup unfinished, duplicate number): the runner tries again later, no attempt counted
  | { leadId: string; kind: 'failed'; error: string }; // Sarvam refused the request: counts as a failed attempt

export interface WebhookResult { status: 'processed' | 'duplicate' | 'ignored'; reason?: string; outcome?: string; leadId?: string }

const CHUNK = 1000;
const pad = (n: number) => String(n).padStart(2, '0');
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const isEndedCampaignError = (err: string): boolean => /422\b/.test(err) && /\bin ['"]?ended['"]? state\b/i.test(err);

/** UNVERIFIED: the shape of the stream-cohort response. We read cohort_id and, when present, a list of rejected rows (objects or strings carrying our user_identifier). */
export function parseCohortResponse(body: Record<string, unknown>): { cohortId: string | null; rejected: Set<string> } {
  const rejected = new Set<string>();
  for (const k of ['rejected_users', 'invalid_users', 'rejected']) {
    const list = body[k];
    if (!Array.isArray(list)) continue;
    for (const r of list) {
      const id = typeof r === 'string' ? r : r && typeof r === 'object' ? str((r as Record<string, unknown>).user_identifier) : '';
      if (id) rejected.add(id);
    }
  }
  return { cohortId: str(body.cohort_id) || null, rejected };
}

/** UNVERIFIED: the per-person variables of a cohort row. They must match the input variables defined on the Sarvam agent (docs/team/VOICE.md). */
export function cohortVariables(ctx: LeadContext, o: { objective: string; stepText: string; agentName: string; attemptRef: string }, env: Env): Record<string, string> {
  const base = callVariables(ctx, o.objective, env as NodeJS.ProcessEnv);
  // Only variables the Sarvam app defines: a cohort row naming a variable the app does not have is rejected. Our own reference travels as the row's user_identifier, not as a variable.
  return { ...base, user_name: ctx.lead.name, call_mode: base.call_mode ?? 'outbound' };
}

/** UNVERIFIED: the row of a streamed cohort. */
export function cohortRow(lead: Lead, attemptRef: string, variables: Record<string, string>): Record<string, unknown> {
  return { user_phone_number: lead.phone, user_identifier: attemptRef, app_variables: variables };
}

export function createVoiceDelivery(d: VoiceDeliveryDeps) {
  const store = new VoiceProfiles(d.db, d.env().SETTINGS_ENCRYPTION_KEY);
  const env = () => d.env();

  const keyOf = async (ws: string) => (await d.db.query<{ webhook_key: string | null }>(`SELECT webhook_key FROM workspaces WHERE id=$1`, [ws]))[0]?.webhook_key ?? null;
  const maxWaitMs = (agent: AgentRow) => Math.max(0.1, agent.stopRules.voice?.maxWaitHours ?? d.maxWaitHours ?? 24) * 3_600_000;

  /** The profile an agent's call steps use: the one it names, else the workspace default. Null when there is none (nothing here applies then). */
  async function profileFor(ws: string, agent: AgentRow): Promise<VoiceProfile | null> {
    return store.resolve(ws, agent.stopRules.voice?.profile);
  }

  async function cfgFor(ws: string, p: VoiceProfile): Promise<{ ok: true; cfg: SarvamConfig } | { ok: false; problem: string }> {
    const r = await profileConfig(store, ws, p, env(), await keyOf(ws), d.fetch);
    if (!r.ok) return r;
    if (!r.cfg.webhookUrl) return { ok: false, problem: 'the voice webhook is not configured (PUBLIC_URL or SARVAM_WEBHOOK_SECRET): call outcomes would be lost' };
    return r;
  }

  // -------------------------------------------------------------------------------------------------------------- campaigns

  interface CampRow { id: string; sarvam_campaign_id: string; status: string; dry_run: boolean; profile_name: string }

  /** The campaign of this agent + profile for today (agent timezone), created at Sarvam on first use. */
  async function ensureCampaign(engine: Engine, agent: AgentRow, p: VoiceProfile, cfg: SarvamConfig | null, now: Date): Promise<{ ok: true; row: CampRow } | { ok: false; error: string }> {
    const sdb = engine.sdb;
    const tz = agent.schedule.tz;
    const [y, m, dd] = localYmd(now, tz);
    const ymd = `${y}-${pad(m)}-${pad(dd)}`;
    const rows = await sdb.query<CampRow>(`SELECT * FROM voice_campaigns WHERE workspace_id=$WS AND agent_id=$1 AND profile_name=$2 AND (day_key=$3 OR day_key LIKE $4) ORDER BY created_at DESC, id DESC`, [agent.id, p.name, ymd, `${ymd}#%`]);
    const live = rows.find((r) => r.status === 'active' || r.status === 'paused');
    if (live) return { ok: true, row: live };
    const from = minutesOf(agent.schedule.from);
    const to0 = minutesOf(agent.schedule.to);
    const dayStart = startOfLocalDay(y, m, dd, tz);
    const scheduleEnd = dayStart.getTime() + (to0 > from ? to0 : from + 60) * 60_000;
    const end = new Date(Math.max(scheduleEnd, now.getTime() + 10 * 60_000) + maxWaitMs(agent)); // outlive schedule window + outcome wait so Sarvam does not end the campaign mid-run
    const rate = Math.min(500, Math.max(0.1, (agent.stopRules.voice?.callsPerMinute ?? 6) / 60));
    let sarvamId: string;
    if (d.dryRun || !cfg) sarvamId = `dry_${randomBytes(6).toString('hex')}`;
    else {
      const payload = buildCampaignPayload(
        { name: cohortName(`${agent.name} ${ymd}`, 0, 1), description: `GTM agent ${agent.id}`, start: new Date(now.getTime() + 3 * 60_000).toISOString(), end: end.toISOString(), rate, schedule: scheduleOfAgent(agent.schedule), retries: 0, metadata: { workspace_id: engine.workspaceId, agent_id: agent.id } },
        env(), cfg);
      const r = await sarvamRequest(cfg, 'scheduling', 'campaigns', 'POST', payload);
      if (!r.ok) return { ok: false, error: r.error };
      sarvamId = str(r.body.campaign_id);
      if (!sarvamId) return { ok: false, error: 'sarvam response missing campaign_id' };
    }
    const id = `vc_${randomBytes(8).toString('hex')}`;
    const dayKey = rows.length ? `${ymd}#${rows.length + 1}` : ymd;
    await sdb.query(
      `INSERT INTO voice_campaigns (workspace_id, id, agent_id, profile_name, day_key, sarvam_campaign_id, status, rate_per_second, window_start, window_end, dry_run, created_at, updated_at)
       VALUES ($WS,$1,$2,$3,$4,$5,'active',$6,$7::timestamptz,$8::timestamptz,$9,$7::timestamptz,$7::timestamptz)`,
      [id, agent.id, p.name, dayKey, sarvamId, rate, now.toISOString(), end.toISOString(), d.dryRun]);
    return { ok: true, row: { id, sarvam_campaign_id: sarvamId, status: 'active', dry_run: d.dryRun, profile_name: p.name } };
  }

  // -------------------------------------------------------------------------------------------------------------- queueing

  /**
   * Put the due voice steps of ONE agent into today's campaign as one cohort (chunks of 1000). Returns one result per person; never throws for a
   * per-person or Sarvam problem. Nothing here writes the enrollment except marking the step as awaiting its outcome.
   */
  async function queue(engine: Engine, agent: AgentRow, p: VoiceProfile, items: DueCall[], wsEnv: Env): Promise<QueueResult[]> {
    const ws = engine.workspaceId;
    const sdb = engine.sdb;
    const now = engine.now();
    const out = new Map<string, QueueResult>();
    const stepOf = new Map(items.map((i) => [i.leadId, i.step]));
    const leadOf = new Map(items.map((i) => [i.leadId, i.lead]));
    const deferAll = (reason: string) => items.map((i): QueueResult => ({ leadId: i.leadId, kind: 'defer', reason }));

    let cfg: SarvamConfig | null = null;
    if (!d.dryRun) {
      const ready = profileReadiness(p, env());
      if (!ready.ready) return deferAll(`voice setup is not finished (${ready.problems[0]})`);
      const c = await cfgFor(ws, p);
      if (!c.ok) return deferAll(c.problem);
      cfg = c.cfg;
    }

    // who can be called, with warnings instead of blocks (free mode)
    const sel = await selectCohort(sdb, env(), { ids: items.map((i) => i.leadId), now, free: true });
    for (const e of sel.excluded) {
      out.set(e.lead.id, e.reason === 'duplicate phone in batch' ? { leadId: e.lead.id, kind: 'defer', reason: 'the same number is already in this batch' } : { leadId: e.lead.id, kind: 'skip', reason: e.reason });
    }
    const people = sel.included;
    if (!people.length) return items.map((i) => out.get(i.leadId)!);

    const camp = await ensureCampaign(engine, agent, p, cfg, now);
    if (!camp.ok) {
      for (const l of people) out.set(l.id, { leadId: l.id, kind: 'failed', error: camp.error });
      await engine.log(people[0]!.id, 'error', 'voice', 'out', { where: 'voice_campaign', error: camp.error, agentId: agent.id, agentName: agent.name });
      return items.map((i) => out.get(i.leadId)!);
    }
    let campaign = camp.row;
    const maxWait = maxWaitMs(agent);
    let warningCount = 0;
    let queuedCount = 0;
    let retriedEnded = false;

    for (let i = 0; i < people.length; i += CHUNK) {
      const chunk = people.slice(i, i + CHUNK);
      const refs = new Map(chunk.map((l) => [l.id, newAttemptRef()]));
      for (const l of chunk) {
        const step = stepOf.get(l.id)!;
        await sdb.query(
          `INSERT INTO voice_attempts (workspace_id, attempt_ref, kind, campaign_id, agent_id, lead_id, step_position, step_id, profile_name, status, warnings, created_at)
           VALUES ($WS,$1,'campaign',$2,$3,$4,$5,$6,$7,'staged',$8::jsonb,$9::timestamptz)`,
          [refs.get(l.id), campaign.id, agent.id, l.id, step.position, step.stepId, p.name, JSON.stringify(sel.warnings?.get(l.id) ?? []), now.toISOString()]);
      }
      const rows: Record<string, unknown>[] = [];
      for (const l of chunk) {
        const step = stepOf.get(l.id)!;
        const ctx = await engine.buildContext(leadOf.get(l.id)!);
        const objective = renderTemplate(step.body, l);
        rows.push(cohortRow(l, refs.get(l.id)!, pickVariables(cohortVariables(ctx, { objective, stepText: objective, agentName: agent.name, attemptRef: refs.get(l.id)! }, wsEnv), cfg?.inputVariables)));
      }
      let cohortId: string | null = null;
      let rejected = new Set<string>();
      if (!d.dryRun && cfg) {
        const streamBody = { name: cohortName(`${agent.name}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`, 0, 1), users: rows };
        let r = await sarvamRequest(cfg, 'scheduling', `campaigns/${encodeURIComponent(campaign.sarvam_campaign_id)}/cohorts/stream`, 'POST', streamBody);
        if (!r.ok && (isEndedCampaignError(r.error) || campaign.status === 'ended') && !retriedEnded) {
          retriedEnded = true;
          await sdb.query(`UPDATE voice_campaigns SET status='ended', updated_at=$2::timestamptz WHERE workspace_id=$WS AND id=$1`, [campaign.id, now.toISOString()]);
          const nextCamp = await ensureCampaign(engine, agent, p, cfg, now);
          if (nextCamp.ok) {
            campaign = nextCamp.row;
            await sdb.query(
              `UPDATE voice_attempts SET campaign_id=$2 WHERE workspace_id=$WS AND attempt_ref = ANY($1::text[]) AND status='staged'`,
              [[...refs.values()], campaign.id],
            );
            r = await sarvamRequest(cfg, 'scheduling', `campaigns/${encodeURIComponent(campaign.sarvam_campaign_id)}/cohorts/stream`, 'POST', streamBody);
          } else {
            r = { ok: false, error: nextCamp.error };
          }
        }
        if (!r.ok) {
          await sdb.query(`DELETE FROM voice_attempts WHERE workspace_id=$WS AND attempt_ref = ANY($1::text[]) AND status='staged'`, [[...refs.values()]]);
          for (const l of chunk) {
            out.set(l.id, { leadId: l.id, kind: 'failed', error: r.error });
            await engine.log(l.id, 'error', 'voice', 'out', { where: 'voice_campaign', error: r.error, agentId: agent.id, agentName: agent.name });
          }
          continue;
        }
        ({ cohortId, rejected } = parseCohortResponse(r.body));
      }
      const accepted = chunk.filter((l) => !rejected.has(refs.get(l.id)!));
      if (accepted.length) {
        await sdb.query(`UPDATE voice_attempts SET status='queued', queued_at=$2::timestamptz WHERE workspace_id=$WS AND attempt_ref = ANY($1::text[]) AND status='staged'`, [accepted.map((l) => refs.get(l.id)!), now.toISOString()]);
      }
      for (const l of chunk) {
        const ref = refs.get(l.id)!;
        if (rejected.has(ref)) {
          await sdb.query(`UPDATE voice_attempts SET status='done', outcome='rejected', ended_at=$2::timestamptz WHERE workspace_id=$WS AND attempt_ref=$1`, [ref, now.toISOString()]);
          out.set(l.id, { leadId: l.id, kind: 'skip', reason: 'Sarvam did not accept this number' });
          continue;
        }
        const step = stepOf.get(l.id)!;
        const warns = sel.warnings?.get(l.id) ?? [];
        const until = new Date(now.getTime() + maxWait);
        await engine.log(l.id, 'call_queued', 'voice', 'out', {
          objective: step.body, campaignId: campaign.id, sarvamCampaignId: campaign.sarvam_campaign_id, ...(cohortId ? { cohortId } : {}), attemptRef: ref,
          agentId: agent.id, agentName: agent.name, step: step.position, stepId: step.stepId, profile: p.name, tag: `agent:${agent.id}`, ...(warns.length ? { warnings: warns } : {}), ...(d.dryRun ? { dryRun: true } : {}),
        });
        if (warns.length) await engine.log(l.id, 'note', 'voice', 'system', { text: `Heads-up: ${warns.join('; ')}. The call was queued anyway.`, warning: true, agentId: agent.id, agentName: agent.name });
        await sdb.query(
          `UPDATE agent_enrollments SET awaiting_attempt=$3, awaiting_until=$4::timestamptz, next_run_at=NULL, updated_at=$5::timestamptz WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2 AND state='active'`,
          [agent.id, l.id, ref, until.toISOString(), now.toISOString()]);
        warningCount += warns.length;
        queuedCount++;
        out.set(l.id, { leadId: l.id, kind: 'queued', attemptRef: ref, campaignId: campaign.id, awaitingUntil: until, warnings: warns });
      }
    }
    if (queuedCount) await sdb.query(`UPDATE voice_campaigns SET people=people+$2, warnings=warnings+$3, updated_at=$4::timestamptz WHERE workspace_id=$WS AND id=$1`, [campaign.id, queuedCount, warningCount, now.toISOString()]);
    return items.map((i) => out.get(i.leadId) ?? { leadId: i.leadId, kind: 'failed', error: 'not processed' });
  }

  // -------------------------------------------------------------------------------------------------------------- pause / resume / cancel

  async function setStatus(engine: Engine, row: { id: string; sarvam_campaign_id: string; profile_name: string; dry_run: boolean }, action: 'pause' | 'resume' | 'cancel'): Promise<boolean> {
    const status = action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'cancelled';
    if (!d.dryRun && !row.dry_run) {
      const p = await store.get(engine.workspaceId, row.profile_name);
      if (p) {
        const c = await cfgFor(engine.workspaceId, p);
        if (!c.ok) return false; // cannot reach Sarvam now: leave the status as it is so the next pass tries again
        const r = await sarvamRequest(c.cfg, 'scheduling', `campaigns/${encodeURIComponent(row.sarvam_campaign_id)}/status`, 'PUT', { action });
        if (!r.ok) return false;
      }
    }
    await engine.sdb.query(`UPDATE voice_campaigns SET status=$2, updated_at=$3::timestamptz WHERE workspace_id=$WS AND id=$1`, [row.id, status, engine.now().toISOString()]);
    return true;
  }

  /**
   * Keeps Sarvam in step with the agents: an agent that is not running (paused) has its active campaigns paused; a running agent's paused campaign
   * is resumed; a campaign whose agent no longer exists (archived or deleted) is cancelled; one whose window is long over is marked ended.
   * Pass `workspacePaused: true` to pause everything (a paused workspace). Called every scheduler pass; safe to repeat.
   */
  async function reconcile(engine: Engine, o: { workspacePaused?: boolean } = {}): Promise<{ paused: number; resumed: number; cancelled: number; ended: number }> {
    const res = { paused: 0, resumed: 0, cancelled: 0, ended: 0 };
    const now = engine.now();
    const rows = await engine.sdb.query<CampRow & { agent_id: string; window_end: string | null }>(`SELECT * FROM voice_campaigns WHERE workspace_id=$WS AND status IN ('active','paused')`);
    for (const r of rows) {
      const agent = await getAgent(engine.sdb, r.agent_id);
      const over = r.window_end ? new Date(r.window_end).getTime() < now.getTime() - 3_600_000 : false;
      if (!agent) { if (await setStatus(engine, r, 'cancel')) res.cancelled++; continue; }
      if (over) { await engine.sdb.query(`UPDATE voice_campaigns SET status='ended', updated_at=$2::timestamptz WHERE workspace_id=$WS AND id=$1`, [r.id, now.toISOString()]); res.ended++; continue; }
      const shouldRun = agent.status === 'running' && !o.workspacePaused;
      if (!shouldRun && r.status === 'active') { if (await setStatus(engine, r, 'pause')) res.paused++; }
      else if (shouldRun && r.status === 'paused') { if (await setStatus(engine, r, 'resume')) res.resumed++; }
    }
    return res;
  }

  /** Cancel every live campaign of an agent (an agent deleted or archived through a path that does not wait for the next pass). */
  async function cancelAgent(engine: Engine, agentId: string): Promise<number> {
    const rows = await engine.sdb.query<CampRow>(`SELECT * FROM voice_campaigns WHERE workspace_id=$WS AND agent_id=$1 AND status IN ('active','paused')`, [agentId]);
    let n = 0;
    for (const r of rows) if (await setStatus(engine, r, 'cancel')) n++;
    return n;
  }

  // -------------------------------------------------------------------------------------------------------------- webhook

  /**
   * One Sarvam call outcome for ONE workspace (the one the webhook key selected). The attempt is looked up inside that workspace only, so a payload
   * for another workspace's call is "unknown" here and touches nothing. Idempotent across restarts: the attempt row is claimed with an atomic
   * status change, so a redelivered webhook is a no-op. A non-final status (ringing, queued) is ignored.
   */
  async function handleWebhook(engine: Engine, raw: string): Promise<WebhookResult> {
    const ev = parseSarvamEvent(raw);
    if (!ev) return { status: 'ignored', reason: 'unparseable' };
    if (!ev.final) return { status: 'ignored', reason: `not final (${ev.rawStatus || 'no status'})` };
    const sdb = engine.sdb;
    let row: any;
    if (ev.attemptRef) row = (await sdb.query(`SELECT * FROM voice_attempts WHERE workspace_id=$WS AND attempt_ref=$1`, [ev.attemptRef]))[0];
    if (!row && ev.sarvamAttemptId) row = (await sdb.query(`SELECT * FROM voice_attempts WHERE workspace_id=$WS AND sarvam_attempt_id=$1`, [ev.sarvamAttemptId]))[0];
    if (!row && ev.campaignId && ev.userPhone) {
      // Sarvam does not echo our reference (it hashes user_identifier): match this workspace's still-open attempt by campaign and dialled number.
      row = (await sdb.query(
        `SELECT a.* FROM voice_attempts a JOIN voice_campaigns c ON c.workspace_id=a.workspace_id AND c.id=a.campaign_id JOIN leads l ON l.workspace_id=a.workspace_id AND l.id=a.lead_id
         WHERE a.workspace_id=$WS AND c.sarvam_campaign_id=$1 AND l.phone=$2 AND a.status IN ('queued','staged') ORDER BY a.created_at DESC LIMIT 1`, [ev.campaignId, ev.userPhone]))[0];
    }
    if (!row) return { status: 'ignored', reason: 'unknown attempt' };
    if (row.status === 'done') return { status: 'duplicate', leadId: row.lead_id };
    const now = engine.now();
    // claim: only one delivery can flip the row to done
    const claimed = await sdb.query(
      `UPDATE voice_attempts SET status='done', outcome=$2, ended_at=$3::timestamptz, sarvam_attempt_id=coalesce(sarvam_attempt_id,$4), duration_sec=coalesce($5, duration_sec), answered=coalesce($6, answered), transcript=coalesce($7, transcript) WHERE workspace_id=$WS AND attempt_ref=$1 AND status<>'done' RETURNING attempt_ref`,
      [row.attempt_ref, ev.outcome, now.toISOString(), ev.sarvamAttemptId ?? null, ev.durationSec === undefined ? null : Math.round(ev.durationSec), ev.answered ?? null, ev.transcript ?? null]);
    if (!claimed.length) return { status: 'duplicate', leadId: row.lead_id };
    try {
      const campaign = row.campaign_id ? (await sdb.query<{ sarvam_campaign_id: string }>(`SELECT sarvam_campaign_id FROM voice_campaigns WHERE workspace_id=$WS AND id=$1`, [row.campaign_id]))[0] : undefined;
      await engine.handleCallEnded({
        leadId: row.lead_id, transcript: ev.transcript, answered: ev.answered, dncRequested: ev.dncRequested, bookedAt: ev.bookedAt, durationSec: ev.durationSec, qualification: ev.qualification,
        meta: {
          outcome: ev.outcome, attemptRef: row.attempt_ref, ...(row.campaign_id ? { campaignId: row.campaign_id } : {}), ...(campaign ? { sarvamCampaignId: campaign.sarvam_campaign_id } : {}),
          ...(ev.sarvamAttemptId ? { sarvamAttemptId: ev.sarvamAttemptId } : {}), ...(row.agent_id ? { agentId: row.agent_id, step: row.step_position, stepId: row.step_id } : {}),
          profile: row.profile_name, variables: ev.variables,
        },
      });
      if (row.agent_id && row.step_position !== null) {
        await completeVoiceStep(engine, { attemptRef: row.attempt_ref, agentId: row.agent_id, leadId: row.lead_id, stepPosition: Number(row.step_position) }, { outcome: ev.outcome, answered: ev.answered, spoke: ev.spoke });
      }
    } catch (e) {
      // give the delivery back, so Sarvam's retry is processed instead of lost
      await sdb.query(`UPDATE voice_attempts SET status='queued', outcome=NULL, ended_at=NULL WHERE workspace_id=$WS AND attempt_ref=$1 AND status='done'`, [row.attempt_ref]);
      throw e;
    }
    return { status: 'processed', outcome: ev.outcome, leadId: row.lead_id };
  }

  /** Record an instant (one-off) call so its webhook maps back to this workspace and lead. */
  async function recordInstant(ws: string, lead: Lead, attemptRef: string, sarvamAttemptId: string, profileName: string, now: Date): Promise<void> {
    await scoped(d.db, ws).query(
      `INSERT INTO voice_attempts (workspace_id, attempt_ref, kind, sarvam_attempt_id, lead_id, profile_name, status, queued_at, created_at) VALUES ($WS,$1,'instant',$2,$3,$4,'queued',$5::timestamptz,$5::timestamptz)
       ON CONFLICT DO NOTHING`, [attemptRef, sarvamAttemptId, lead.id, profileName, now.toISOString()]);
  }

  return { store, profileFor, queue, reconcile, cancelAgent, handleWebhook, recordInstant, dryRun: d.dryRun, maxWaitMs };
}
export type VoiceDelivery = ReturnType<typeof createVoiceDelivery>;
/** What the step runner needs per pass: the delivery service and the workspace's own settings (for the call variables). */
export interface VoiceRunCtx { delivery: VoiceDelivery; wsEnv: Env }
