import { randomUUID } from 'node:crypto';
import { withCredits } from './credits/context.js';
import { callUsage, sendUsage } from './credits/hooks.js';
import { meterSoon } from './credits/service.js';
import type { Db } from './db.js';
import { DEFAULT_WORKSPACE, scoped, type ScopedDb } from './tenancy/scope.js';
import { checkAction, defaultPolicy, isSuppressed, usableChannels, type PlanPacing, type PolicyConfig, type PolicyWarning, type SendingMode } from './policy.js';
import { readSending } from './sending.js';
import { baselineStrategist } from './baseline.js';
import { WHATSAPP_RULES } from './whatsapp-rules.js';
import { researchEligibility } from './research/eligibility.js';
import { FIRST_TOUCH_TAGS, exactWindowStart, firstTouchComplete, isInbound, localMidnight, makeInboundStrategist, replyAckText, withStop, type InboundOpts } from './inbound.js';
import { qualificationText } from './qualification.js';
import { awaitingReply, isInboundSignal } from './conversation.js';
import { getResolvedFacts, readEnrichmentSettings } from './enrichment/index.js';
import { sendOnce } from './messaging/outbox.js';
import { enqueueReply, replyHold } from './replies/queue.js';
import { isExplicitStopRequest } from './replies/strangers.js';
import type { LLM } from './llm/types.js';
import { isSocial } from './types.js';
import type {
  Action, Channel, ChannelAdapter, Decision, Handoff, HandoffResolution, Lead, LeadContext, LeadContextEnrichmentFact, LeadEvent, EventKind,
  Qualification, ResearchBrief, Researcher, SendResult, Strategist, Triage, TriageResult, Writer,
} from './types.js';

export type ApprovalMode = 'all' | 'calls_only' | 'off';

export interface EngineDeps {
  db: Db; // raw or scoped; the engine scopes every query to `workspaceId`
  workspaceId?: string; // default: 'default' (or the workspace a ScopedDb is bound to)
  adapters: Partial<Record<Channel, ChannelAdapter>>;
  ownerAnsweredEmail?: (email: string, since: Date) => Promise<boolean>;
  strategist?: Strategist; // default: baseline cadence
  triage?: Triage; // default: keyword-only
  writer?: Writer; // default: uses action.body, else intent text
  replyModel?: LLM; // writes replies to people who message in (unit 11.2); without it they go to the owner
  researcher?: Researcher; // optional: company research once per lead before the first decision
  researchTimeoutMs?: number; // default 45000
  researchCacheDays?: number; // default 30
  policy?: PolicyConfig;
  /** Force the sending mode (tests, tools). Unset: the workspace's saved choice, else free for every workspace except `default`, which is always guarded. */
  sendingMode?: SendingMode;
  paceBursts?: boolean;
  honorOptOuts?: boolean;
  approval?: ApprovalMode; // 'all' during shadow mode
  playbook?: string | (() => string); // a function is read on every decision (live playbook)
  now?: () => Date;
  notify?: (text: string) => Promise<void> | void; // Telegram/Slack
  inbound?: InboundOpts; // inbound speed-to-lead: business/founder names for templates, INBOUND_AUTO_FIRST_TOUCH
  strategistDeadlineMs?: number; // overall deadline for one strategist call (env STRATEGIST_DEADLINE_MS, default 40000)
}

export const DEFAULT_STRATEGIST_DEADLINE_MS = 40_000;
// A deferred acknowledgement is retried (blocked again by policy) at most this many times, or for this long, then given up.
const DEFERRED_MAX_ATTEMPTS = 6;
const DEFERRED_MAX_AGE_MS = 48 * 3600 * 1000;

type SendAction = Extract<Action, { type: 'send_message' | 'place_call' }>;
type Verdict = { reason: string; retryAt?: string };

// Hard fail-safe: runs before any LLM. Errs towards stopping.
const STOP_RE =
  /\b(stop|unsubscribe|remove me|do not (call|contact|message|email|disturb)|don'?t (call|contact|message|email|text)|never (call|contact|message)|leave me alone|opt[- ]?out|not interested,? (stop|remove))\b|मत (करो|करें)|परेशान मत|नहीं चाहिए.*(कॉल|मैसेज)/i;

export function looksLikeStop(text: string): boolean {
  return STOP_RE.test(text);
}

const DAY = 24 * 3600 * 1000;

// Drop the AI's own lines ("assistant: ...") so its wording can't trigger a false DNC.
export function callerLines(transcript: string): string {
  return transcript
    .split('\n')
    .filter((l) => !/^\s*(assistant|agent|bot|ai)\s*:/i.test(l))
    .join('\n');
}

export class Engine {
  /** The raw handle (tests, platform code). Never query tenant tables through it; use `sdb`. */
  readonly db: Db;
  /** The workspace-scoped handle: every tenant query goes through this one. */
  readonly sdb: ScopedDb;
  readonly workspaceId: string;
  private d: EngineDeps;
  private cfg: PolicyConfig;
  private inboundStrategist;
  private bg = new Set<Promise<unknown>>();
  private researching = new Set<string>();
  constructor(deps: EngineDeps) {
    this.d = deps;
    const bound = (deps.db as Partial<ScopedDb>).workspaceId;
    this.workspaceId = deps.workspaceId ?? bound ?? DEFAULT_WORKSPACE;
    this.sdb = scoped(deps.db, this.workspaceId);
    this.db = this.sdb.raw;
    this.cfg = deps.policy ?? defaultPolicy;
    this.inboundStrategist = makeInboundStrategist(this.cfg, deps.inbound);
  }

  // ----- live reconfiguration (settings). Swapped under the send lock, so no send ever sees a half-applied state. -----
  /** Replace several parts at once, between sends. `fn` runs synchronously inside the lock (it may mutate shared records). */
  applyRuntime(fn: () => void): Promise<void> {
    return this.withSendLock(async () => { fn(); });
  }
  setAdapters(a: Partial<Record<Channel, ChannelAdapter>>) { this.d.adapters = a; }
  setApproval(m: ApprovalMode) { this.d.approval = m; }
  /** The sending rules this engine applies (read only). */
  get policy(): PolicyConfig { return this.cfg; }
  // ----- sending mode (owner principle: inform, never obstruct). `default` is always guarded and the legacy strategist path never reads this. -----
  private sendingCache: { at: number; mode: SendingMode; pace: boolean; honor: boolean } | null = null;
  invalidateSending() { this.sendingCache = null; }
  private async sendingState(): Promise<{ mode: SendingMode; pace: boolean; honor: boolean }> {
    if (this.workspaceId === DEFAULT_WORKSPACE) return { mode: 'guarded', pace: true, honor: true };
    if (this.d.sendingMode && this.d.paceBursts !== undefined && this.d.honorOptOuts !== undefined) return { mode: this.d.sendingMode, pace: this.d.paceBursts, honor: this.d.honorOptOuts };
    const c = this.sendingCache;
    if (c && Date.now() - c.at < 3000) return c;
    const s = await readSending(this.sdb, this.workspaceId);
    const v = { at: Date.now(), mode: this.d.sendingMode ?? s.mode, pace: this.d.paceBursts ?? s.paceBursts, honor: this.d.honorOptOuts ?? s.honorOptOuts };
    this.sendingCache = v;
    return v;
  }
  /** The mode this workspace sends in. Always `guarded` for the legacy `default` workspace. */
  async sendingMode(): Promise<SendingMode> { return (await this.sendingState()).mode; }
  /** Free mode's 'Pace bursts (recommended)' setting: WhatsApp sends in a burst a few seconds apart, with jitter. */
  async paceBursts(): Promise<boolean> { return (await this.sendingState()).pace; }
  /** Whether a person's own opt-out blocks a send. Always true for `default` and in guarded mode. */
  async honorOptOuts(): Promise<boolean> { const s = await this.sendingState(); return s.mode === 'guarded' || s.honor; }

  /**
   * Tell the owner about a warning once per (agent, rule) per day: the first message raises one `policy_warning` event with the real
   * numbers, every further message in the same 24 hours only raises its `count`. Never blocks and never throws into a send.
   */
  async noteWarnings(lead: Lead, channel: Channel, warnings: PolicyWarning[] | undefined, who: { key: string; agentId?: string; agentName?: string }) {
    if (!warnings?.length) return;
    const since = new Date(this.now().getTime() - DAY).toISOString();
    for (const w of warnings) {
      try {
        const hit = await this.sdb.query<{ id: string }>(
          `SELECT id FROM events WHERE workspace_id=$WS AND kind='policy_warning' AND payload->>'code'=$1 AND payload->>'agentKey'=$2 AND ts >= $3::timestamptz ORDER BY id DESC LIMIT 1`, [w.code, who.key, since]);
        if (hit[0]) {
          await this.sdb.query(`UPDATE events SET payload = jsonb_set(payload, '{count}', to_jsonb(coalesce((payload->>'count')::int, 1) + 1)) WHERE workspace_id=$WS AND id=$1`, [hit[0].id]);
        } else {
          await this.log(lead.id, 'policy_warning', channel, 'system', { code: w.code, message: w.message, advice: w.advice, agentKey: who.key, ...(who.agentId ? { agentId: who.agentId } : {}), ...(who.agentName ? { agentName: who.agentName } : {}), count: 1 });
        }
      } catch (e) { console.error('[engine] could not record a warning:', String(e)); }
    }
  }
  private async whoSent(plan?: PlanPacing, tag?: string): Promise<{ key: string; agentId?: string; agentName?: string }> {
    const id = plan?.agentId ?? (tag?.startsWith('agent:') ? tag.slice(6) : undefined);
    if (!id) return { key: 'human' };
    let name: string | undefined;
    try { name = (await this.sdb.query<{ name: string }>(`SELECT name FROM agents WHERE workspace_id=$WS AND id=$1`, [id]))[0]?.name; } catch { /* the name is only a label */ }
    return { key: `agent:${id}`, agentId: id, ...(name ? { agentName: name } : {}) };
  }

  get replyModel(): LLM | undefined { return this.d.replyModel; }
  /** Whether anything is plugged in to send on this channel. */
  canSend(channel: Channel): boolean { return !!this.d.adapters[channel]; }
  /** Run model calls so their usage is recorded against this workspace. */
  metered<T>(fn: () => T): T { return this.ai(fn); }
  async notifyOwner(text: string): Promise<void> { await this.d.notify?.(text); }
  setPolicy(p: PolicyConfig) { this.cfg = p; this.inboundStrategist = makeInboundStrategist(p, this.d.inbound); }
  setInbound(o: InboundOpts) { this.d.inbound = o; this.inboundStrategist = makeInboundStrategist(this.cfg, o); }
  setPlaybook(p: string | (() => string)) { this.d.playbook = p; }
  playbookText(): string { const p = this.d.playbook; return typeof p === 'function' ? p() : p ?? ''; }

  /** Resolves when background work (inbound research) has finished. */
  async idle() {
    while (this.bg.size) await Promise.all([...this.bg]);
  }

  private lockTail: Promise<unknown> = Promise.resolve();
  private withSendLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lockTail.then(fn, fn);
    this.lockTail = run.catch(() => undefined);
    return run;
  }

  now(): Date {
    return this.d.now ? this.d.now() : new Date();
  }

  // ---------- leads ----------
  async createLead(input: {
    name: string; company?: string; email?: string; phone?: string;
    consent?: Lead['consent']; attrs?: Record<string, unknown>; id?: string;
    wakeAt?: Date | null; // first wake-up (default: now); null = schedule none (caller does)
  }): Promise<Lead> {
    const id = input.id ?? randomUUID();
    const email = input.email ? input.email.trim().toLowerCase() : null;
    // test_contact lifts the sending-rule spacing and caps for a person, so only a human decision may set it (src/ops/test-contact.ts):
    // never from CSV columns, a webhook payload or model text, which all arrive here as `attrs`.
    const { test_contact: _ignored, ...safeAttrs } = input.attrs ?? {};
    await this.sdb.query(
      `INSERT INTO leads (id, name, company, email, phone, status, consent, attrs, created_at, workspace_id, tenant_id)
       VALUES ($1,$2,$3,$4,$5,'NEW',$6,$7::jsonb,$8::timestamptz,$WS,$WS)`,
      [id, input.name, input.company ?? null, email, input.phone ?? null, input.consent ?? 'cold',
       JSON.stringify(safeAttrs), this.now().toISOString()],
    );
    await this.log(id, 'lead_created', null, 'system', {});
    // A lead whose identifier is already suppressed is dead on arrival.
    const lead = (await this.getLead(id))!;
    const mode = await this.sendingMode();
    const reachable = (await usableChannels(this.sdb, lead, this.cfg, mode)).length > 0 || (mode === 'free' && !(await this.honorOptOuts()) && !!(lead.email || lead.phone));
    if (!reachable && lead.status !== 'DNC') {
      await this.log(id, 'policy_block', null, 'system', { reason: 'no usable channel at import (suppressed, DND, or missing contact)' });
      await this.sdb.query(`UPDATE leads SET status='COMPLETED' WHERE workspace_id=$WS AND id=$1`, [id]);
      return (await this.getLead(id))!;
    }
    if (input.wakeAt !== null) await this.scheduleWake(id, input.wakeAt ?? this.now(), 'new lead');
    return lead;
  }

  async getLead(id: string): Promise<Lead | null> {
    const r = await this.sdb.query('SELECT * FROM leads WHERE workspace_id=$WS AND id=$1', [id]);
    return r[0] ? rowToLead(r[0]) : null;
  }

  async findLead(by: { email?: string; phone?: string }): Promise<Lead | null> {
    if (by.email) {
      const r = await this.sdb.query('SELECT * FROM leads WHERE workspace_id=$WS AND lower(email)=lower($1) ORDER BY created_at DESC LIMIT 1', [by.email]);
      if (r[0]) return rowToLead(r[0]);
    }
    if (by.phone) {
      const r = await this.sdb.query('SELECT * FROM leads WHERE workspace_id=$WS AND phone=$1 ORDER BY created_at DESC LIMIT 1', [by.phone]);
      if (r[0]) return rowToLead(r[0]);
    }
    return null;
  }

  // ---------- wakeups ----------
  async scheduleWake(leadId: string, at: Date, reason: string, replace = false) {
    // While a human handoff is open the lead's automation is paused: no wake-ups are created for it.
    if (await this.hasOpenHandoff(leadId)) return;
    if (replace) {
      // Keep the earliest pending wake: a policy retry must not be pushed back by a later "wake me in 2 days".
      await this.sdb.query(`UPDATE wakeups SET status='cancelled' WHERE workspace_id=$WS AND lead_id=$1 AND status='pending' AND run_at > $2::timestamptz`, [leadId, at.toISOString()]);
      const earlier = await this.sdb.query(`SELECT 1 FROM wakeups WHERE workspace_id=$WS AND lead_id=$1 AND status='pending' LIMIT 1`, [leadId]);
      if (earlier.length) return;
    }
    await this.sdb.query(`INSERT INTO wakeups (workspace_id, lead_id, run_at, reason) VALUES ($WS,$1,$2::timestamptz,$3)`, [leadId, at.toISOString(), reason]);
  }

  async cancelWakeups(leadId: string) {
    await this.sdb.query(`UPDATE wakeups SET status='cancelled' WHERE workspace_id=$WS AND lead_id=$1 AND status='pending'`, [leadId]);
  }

  // Called by the server's timer. Returns how many leads were processed.
  // `paused` (the server's pause switch, if a caller passes it) makes this a no-op: nothing is sent while paused.
  // Due deferred acknowledgements are handled first, so the same timer drives them.
  async runDueWakeups(opts: { paused?: boolean } = {}): Promise<number> {
    if (opts.paused) return 0;
    try {
      await this.runDueDeferredSends();
    } catch (e) {
      console.error('[deferred_sends] failed:', String(e));
    }
    return this.runClaimed(await this.claimDue());
  }

  // Run one lead's due wake-ups right now (inbound first touch). Claims rows exactly like the timer, so the two never double-run.
  async runWakeupsFor(leadId: string): Promise<number> {
    return this.runClaimed(await this.claimDue(leadId));
  }

  private async claimDue(onlyLead?: string) {
    const nowIso = this.now().toISOString();
    // A wake claimed by a process that died mid-way goes back to pending after 10 minutes.
    await this.sdb.query(
      `UPDATE wakeups SET status='pending', claimed_at=NULL WHERE workspace_id=$WS AND status='running' AND claimed_at < $1::timestamptz - interval '10 minutes'`,
      [nowIso],
    );
    const due = await this.sdb.query<{ id: string; lead_id: string; reason: string }>(
      `UPDATE wakeups SET status='running', claimed_at=$1::timestamptz WHERE workspace_id=$WS AND status='pending' AND run_at <= $1::timestamptz ${onlyLead ? 'AND lead_id=$2' : ''} RETURNING id, lead_id, reason`,
      onlyLead ? [nowIso, onlyLead] : [nowIso],
    );
    return due;
  }

  private async runClaimed(due: { id: string; lead_id: string; reason: string }[]): Promise<number> {
    const leads = [...new Set(due.map((w) => w.lead_id))];
    // A few leads at a time: model calls are slow (seconds each), and different leads don't interact.
    // WhatsApp spacing and daily caps still hold because every send re-checks policy against the DB.
    const CONCURRENCY = 4;
    for (let i = 0; i < leads.length; i += CONCURRENCY) {
      await Promise.all(
        leads.slice(i, i + CONCURRENCY).map(async (id) => {
          try {
            await this.processLead(id, due.find((w) => w.lead_id === id)?.reason ?? 'wake');
          } catch (e) {
            await this.log(id, 'error', null, 'system', { where: 'processLead', error: String(e) });
          }
          // Only now is the wake finished; a crash before this point leaves it 'running' and it is retried.
          await this.sdb.query(`UPDATE wakeups SET status='done' WHERE workspace_id=$WS AND status='running' AND id = ANY($1::bigint[])`, [due.filter((w) => w.lead_id === id).map((w) => w.id)]);
        }),
      );
    }
    return leads.length;
  }

  // ---------- the loop ----------
  async buildContext(lead: Lead): Promise<LeadContext> {
    const rows = await this.sdb.query(
      `SELECT * FROM (SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 ORDER BY ts DESC, id DESC LIMIT 60) t ORDER BY ts ASC, id ASC`,
      [lead.id],
    );
    const timeline = rows.map(rowToEvent);
    const count = async (ch: Channel) =>
      Number((await this.sdb.query(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND lead_id=$1 AND channel=$2 AND kind IN ('message_sent','call_placed')`, [lead.id, ch]))[0].n);
    const channelsAvailable = await usableChannels(this.sdb, lead, this.cfg);
    const channelsAvailableHasWa = channelsAvailable.includes('whatsapp');
    const rs = await this.sdb.query(`SELECT payload FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='research' ORDER BY id DESC LIMIT 1`, [lead.id]);
    const research = (rs[0]?.payload as { brief?: ResearchBrief | null } | undefined)?.brief ?? undefined;
    const tagRows = await this.sdb.query(
      `SELECT DISTINCT coalesce(payload->>'tag', payload->'action'->>'tag') AS tag FROM events
       WHERE workspace_id=$WS AND lead_id=$1 AND kind IN ('call_placed','message_sent','approval_pending')`,
      [lead.id],
    );
    const touchTags = tagRows.map((r) => r.tag as string | null).filter((t): t is string => !!t);
    let enrichment: LeadContextEnrichmentFact[] | undefined;
    try {
      const enrichSettings = await readEnrichmentSettings(this.sdb, this.workspaceId);
      const resolved = await getResolvedFacts(this.sdb, lead.id, {
        now: this.now(),
        minConfidence: enrichSettings.confidenceThreshold,
      });
      if (resolved.length) {
        enrichment = resolved.slice(0, 12).map((r) => ({
          field: r.field,
          value: r.primary.value,
          confidence: r.primary.confidence,
          sourceUrl: r.primary.sourceUrl,
          method: r.primary.method,
        }));
      }
    } catch {
      /* enrichment never blocks context building */
    }
    return {
      lead, timeline, now: this.now().toISOString(), touchTags,
      ...(research ? { research } : {}),
      ...(enrichment?.length ? { enrichment } : {}),
      stepsDone: { email: await count('email'), whatsapp: await count('whatsapp'), voice: await count('voice') },
      channelsAvailable,
      playbook: [this.playbookText(), channelsAvailableHasWa ? WHATSAPP_RULES : ''].filter(Boolean).join('\n\n'),
    };
  }

  async processLead(leadId: string, trigger: string) {
    let lead = await this.getLead(leadId);
    if (!lead || ['DNC', 'BOOKED', 'COMPLETED'].includes(lead.status)) return;
    if (await this.hasOpenHandoff(leadId)) return; // waiting on a human: automation is paused
    if (await replyHold(this, leadId)) return; // a reply agent is holding this conversation
    if (lead.attrs?.agent_id && (await this.agentManaged(leadId))) return; // an agent's step runner owns this lead's cadence
    if (lead.status === 'NEW') {
      await this.sdb.query(`UPDATE leads SET status='ACTIVE' WHERE workspace_id=$WS AND id=$1`, [leadId]);
      lead = (await this.getLead(leadId))!;
    }
    await this.log(leadId, 'wake', null, 'system', { trigger });
    const inbound = isInbound(lead);
    // Inbound leads: nothing slow (research, LLM) sits in front of the first touch; research runs in the background afterwards.
    if (!inbound) await this.maybeResearch(lead);
    const ctx = await this.buildContext(lead);

    // Inbound: the deterministic cadence owns the first touch (call + acknowledgements); afterwards the normal strategist
    // (if an LLM is configured) takes over, otherwise the deterministic inbound cadence continues.
    const useInbound = inbound && (!this.d.strategist || !firstTouchComplete(ctx));
    const fallbackStrategist = inbound ? this.inboundStrategist : baselineStrategist;
    let decision: Decision;
    try {
      const strat = useInbound ? this.inboundStrategist : this.d.strategist ?? baselineStrategist;
      // One overall deadline, so a stalled model call can never leave the lead un-handled. A late result is ignored.
      decision = await this.withDeadline(this.ai(() => strat(ctx)), this.d.strategistDeadlineMs ?? DEFAULT_STRATEGIST_DEADLINE_MS, 'strategist');
      if (!decision?.actions?.length && (await this.warmUnanswered(leadId))) throw new Error('strategist returned no valid actions');
    } catch (e) {
      await this.log(leadId, 'error', null, 'system', { where: 'strategist', error: String(e) });
      const waiting = await this.warmUnanswered(leadId);
      // A lead who replied and has not been answered gets a deterministic acknowledgement + a human, never "wait for the next step".
      decision = waiting ? await this.replyFallback(lead, ctx, waiting, e) : await fallbackStrategist(ctx);
    }
    await this.log(leadId, 'decision', null, 'system', { rationale: decision.rationale, actions: decision.actions });

    let hasWake = false;
    const escalating = decision.actions.some((a) => a.type === 'escalate');
    // A handoff request always runs LAST in a decision, so any acknowledgement in the same decision goes out before automation pauses.
    const ordered = [...decision.actions.filter((a) => a.type !== 'escalate'), ...decision.actions.filter((a) => a.type === 'escalate')];
    for (const action of ordered) {
      if (action.type === 'schedule_wake') hasWake = true;
      await this.execute(lead, action, ctx, { escalating });
      lead = (await this.getLead(leadId))!;
      if (['DNC', 'BOOKED', 'COMPLETED'].includes(lead.status)) return;
    }
    if (inbound) this.researchInBackground(lead);
    // Never leave an active lead without a future wake-up (except while it waits on a human).
    if (!hasWake && !(await this.hasPendingWake(leadId)) && !(await this.hasOpenHandoff(leadId))) {
      await this.scheduleWake(leadId, new Date(this.now().getTime() + DAY / 2), 'safety wake');
    }
  }

  /** Race a promise against a deadline. The loser is ignored (a late rejection is swallowed, a late result is dropped). */
  private async withDeadline<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
    p.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error(`${what} timed out after ${ms}ms`)), ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The model could not decide (stalled, failed, or returned nothing valid) and the lead is waiting for an answer:
   * a short templated acknowledgement on the channel they used, in their script, then a handoff. Still goes through policy.
   */
  private async replyFallback(lead: Lead, ctx: LeadContext, aw: { channel: Channel | null; text: string; intent: string }, err: unknown): Promise<Decision> {
    const av = ctx.channelsAvailable;
    const own = aw.channel === 'email' || aw.channel === 'whatsapp' ? aw.channel : undefined;
    const use = own && av.includes(own) ? own : av.includes('email') ? 'email' : av.includes('whatsapp') ? 'whatsapp' : undefined;
    const why = /timed out/i.test(String(err)) ? 'the AI model did not answer in time' : 'the AI model failed or returned nothing usable';
    const { script, body } = replyAckText({ name: lead.name, business: this.d.inbound?.business, text: aw.text });
    const first = lead.name.split(/\s+/)[0] || 'the lead';
    const acts: Action[] = [];
    if (use === 'whatsapp') acts.push({ type: 'send_message', channel: 'whatsapp', intent: 'acknowledge the reply (templated fallback), a person will follow up', body: withStop(body), tag: 'reply_ack' });
    else if (use === 'email') acts.push({ type: 'send_message', channel: 'email', intent: 'acknowledge the reply (templated fallback), a person will follow up', subject: 'Re: your enquiry', body, tag: 'reply_ack' });
    acts.push({
      type: 'escalate',
      note: `${first}${lead.company ? ` (${lead.company})` : ''} replied (${aw.intent}) on ${aw.channel ?? 'a call'}: "${aw.text.replace(/\s+/g, ' ').trim().slice(0, 300)}". The AI could not draft a tailored reply (${why}), so ${use ? `a short generic acknowledgement (${{ english: 'English', hinglish: 'Hinglish', devanagari: 'Hindi' }[script]}) saying a person will reply was sent, or queued if it is outside contact hours` : 'no acknowledgement could be sent on any channel'}. They need a real answer from you.`,
    });
    await this.log(lead.id, 'note', null, 'system', {
      text: `The AI could not draft a tailored reply (${why}). ${use ? `Sent a short generic acknowledgement on ${use} instead` : 'No channel was available for an acknowledgement'} and asked a person to take over.`,
    });
    return { actions: acts, rationale: `fallback: strategist unavailable (${why}); templated acknowledgement + handoff` };
  }

  // Once per lead, before the first strategist decision. Never blocks outreach: any failure is logged and skipped.
  // Runs outside the send lock, so slow research on one lead never delays sends for others.
  private async maybeResearch(lead: Lead) {
    const researcher = this.d.researcher;
    if (!researcher) return;
    try {
      const done = await this.sdb.query(`SELECT 1 FROM events WHERE workspace_id=$WS AND lead_id=$1 AND (kind='research' OR (kind='error' AND payload->>'where'='research')) LIMIT 1`, [lead.id]);
      if (done.length) return;
      const el = researchEligibility(lead);
      if (!el.ok) {
        await this.log(lead.id, 'research', null, 'system', { brief: null, skipped: el.reason });
        return;
      }
      const days = this.d.researchCacheDays ?? 30;
      if (el.domain) {
        const hit = await this.sdb.query(
          `SELECT brief FROM research_cache WHERE workspace_id=$WS AND domain=$1 AND fetched_at > $2::timestamptz - ($3::int * interval '1 day')`,
          [el.domain, this.now().toISOString(), days],
        );
        if (hit[0]?.brief) {
          await this.log(lead.id, 'research', null, 'system', { brief: hit[0].brief, cached: true, domain: el.domain });
          return;
        }
      }
      const ms = this.d.researchTimeoutMs ?? 45_000;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const brief = await Promise.race([
        researcher(lead),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`research timed out after ${ms}ms`)), ms); }),
      ]).finally(() => clearTimeout(timer));
      await this.log(lead.id, 'research', null, 'system', { brief, domain: el.domain });
      if (brief && el.domain) {
        await this.sdb.query(
          `INSERT INTO research_cache (workspace_id, domain, brief, fetched_at) VALUES ($WS,$1,$2::jsonb,$3::timestamptz)
           ON CONFLICT (workspace_id, domain) DO UPDATE SET brief=EXCLUDED.brief, fetched_at=EXCLUDED.fetched_at`,
          [el.domain, JSON.stringify(brief), this.now().toISOString()],
        );
      }
    } catch (e) {
      // Logged as an error (which also marks research as attempted: it is not retried); outreach continues without research.
      await this.log(lead.id, 'error', null, 'system', { where: 'research', error: String(e) }).catch(() => undefined);
    }
  }

  private researchInBackground(lead: Lead) {
    if (!this.d.researcher || this.researching.has(lead.id)) return;
    this.researching.add(lead.id);
    const p: Promise<unknown> = this.maybeResearch(lead).catch(() => undefined).finally(() => { this.researching.delete(lead.id); this.bg.delete(p); });
    this.bg.add(p);
  }

  // Inbound SLA timestamps live on lead.attrs; each is written once.
  private async noteMilestone(leadId: string, key: 'first_touch_attempt_at' | 'first_connected_at') {
    await this.sdb.query(
      `UPDATE leads SET attrs = attrs || jsonb_build_object($2::text, $3::text)
       WHERE workspace_id=$WS AND id=$1 AND attrs->>'inbound'='true' AND NOT jsonb_exists(attrs, $2::text)`,
      [leadId, key, this.now().toISOString()],
    );
  }

  private autoFirstTouch(lead: Lead, action: Action): boolean {
    if (!this.d.inbound?.autoFirstTouch || !isInbound(lead) || lead.consent !== 'inbound') return false;
    if (action.type !== 'place_call' && action.type !== 'send_message') return false;
    if (!action.tag || !(FIRST_TOUCH_TAGS as readonly string[]).includes(action.tag)) return false;
    return action.type === 'place_call' || !!action.body; // deterministic template only, never an LLM draft
  }

  private async hasPendingWake(leadId: string) {
    return (await this.sdb.query(`SELECT 1 FROM wakeups WHERE workspace_id=$WS AND lead_id=$1 AND status='pending' LIMIT 1`, [leadId])).length > 0;
  }

  async execute(lead: Lead, action: Action, ctx: LeadContext, opts: { skipApproval?: boolean; escalating?: boolean; draft?: { subject?: string; body: string }; sendKey?: string } = {}) {
    switch (action.type) {
      case 'schedule_wake':
        await this.scheduleWake(lead.id, new Date(action.at), action.reason, true);
        return;
      case 'mark_dnc':
        await this.markDnc(lead.id, action.reason);
        return;
      case 'complete': {
        // Never close a warm lead: a positive reply that nobody has answered becomes a human handoff instead.
        const warm = await this.warmUnanswered(lead.id);
        if (warm) {
          await this.log(lead.id, 'note', null, 'system', { text: `Not closing this lead: they replied (${warm.intent}) and nobody has answered yet. Handed to a human instead. The automation wanted to close it because: ${action.reason}` });
          await this.openHandoff(lead.id, 'warm reply, not closing', `${action.reason}. The automation wanted to close this lead but they replied and have not been answered.`);
          return;
        }
        await this.sdb.query(`UPDATE leads SET status='COMPLETED' WHERE workspace_id=$WS AND id=$1`, [lead.id]);
        await this.cancelWakeups(lead.id);
        await this.log(lead.id, 'decision', null, 'system', { completed: action.reason });
        return;
      }
      case 'escalate':
        await this.openHandoff(lead.id, 'needs a human', action.note);
        return;
    }

    // send_message | place_call
    const channel: Channel = action.type === 'place_call' ? 'voice' : action.channel;
    const plan = await this.planForAction(action); // an owner-approved agent message keeps the plan's pacing; everything else is None
    const mode: SendingMode = plan ? await this.sendingMode() : 'guarded'; // the legacy strategist path never reads the mode; an owner-approved agent message does
    const verdict = await checkAction(this.sdb, lead, action, this.now(), this.cfg, { plan, mode, honorOptOuts: await this.honorOptOuts() });
    if (!verdict.ok) {
      await this.blocked(lead, action, channel, verdict, ctx, opts);
      return;
    }

    let draft = opts.draft;
    if (action.type === 'send_message' && !draft) draft = await this.makeDraft(ctx, action);

    const out = await this.deliver(lead, action, channel, ctx, draft, { skipApproval: opts.skipApproval, plan, mode, sendKey: opts.sendKey });
    if (out.result === 'blocked') await this.blocked(lead, action, channel, out.verdict!, ctx, opts);
    else if (out.result === 'failed' && out.retry) await this.scheduleWake(lead.id, new Date(this.now().getTime() + 30 * 60 * 1000), 'retry after send failure', true);
  }

  /** True when a saved agent has ever enrolled this lead: its step runner (src/agents/runner.ts) owns the cadence, not the strategist. */
  async agentManaged(leadId: string): Promise<boolean> {
    return (await this.sdb.query(`SELECT 1 FROM agent_enrollments WHERE workspace_id=$WS AND lead_id=$1 LIMIT 1`, [leadId])).length > 0;
  }

  /**
   * The plan pacing for an agent's own message (action.tag `agent:<id>`) in a NON-default workspace; undefined for everything else (the
   * strategist, the legacy default workspace, a person's reply), which keeps the global per-person rules exactly as before.
   */
  async planForAction(action: Action): Promise<PlanPacing | undefined> {
    const tag = (action as { tag?: string }).tag;
    if (this.workspaceId === DEFAULT_WORKSPACE || !tag || !tag.startsWith('agent:')) return undefined;
    const { getAgent, getSteps } = await import('./agents/store.js');
    const { planPacingOf } = await import('./agents/pacing.js');
    const agent = await getAgent(this.sdb, tag.slice('agent:'.length));
    return agent ? planPacingOf(agent, await getSteps(this.sdb, agent.id)) : undefined;
  }

  /** Whether an LLM writer is configured (the step runner then lets it write message bodies; otherwise the step text is the template). */
  hasWriter(): boolean { return !!this.d.writer; }

  /**
   * One outbound step of a saved agent, through the same gate as everything else: policy check first (nothing is written or sent when
   * it blocks), then an optional narrow writer call, then check-then-send under the send lock. `forceApproval` (the agent "asks first")
   * queues an approval instead of sending; otherwise the message goes out (dry-run adapters in test mode). Never schedules wake-ups:
   * the caller (the step runner) owns timing.
   */
  async agentSend(
    lead: Lead, action: Extract<Action, { type: 'send_message' | 'place_call' }>,
    o: { forceApproval: boolean; useWriter: boolean; extra: Record<string, unknown>; plan?: PlanPacing; sendKey?: string },
  ): Promise<{ result: 'sent' | 'approval' | 'blocked' | 'failed' | 'unknown'; verdict?: Verdict; retry?: boolean; approvalId?: number; warnings?: PolicyWarning[] }> {
    const channel: Channel = action.type === 'place_call' ? 'voice' : action.channel;
    const mode = await this.sendingMode();
    const verdict = await checkAction(this.sdb, lead, action, this.now(), this.cfg, { plan: o.plan, mode, honorOptOuts: await this.honorOptOuts() });
    if (!verdict.ok) {
      await this.log(lead.id, 'policy_block', channel, 'system', { reason: verdict.reason, action, ...o.extra });
      return { result: 'blocked', verdict };
    }
    const ctx = await this.buildContext(lead);
    let draft: { subject?: string; body: string } | undefined;
    if (action.type === 'send_message') {
      draft = { subject: action.subject, body: action.body ?? action.intent, ...(action.pills?.length ? { pills: action.pills } : {}) };
      if (o.useWriter && this.d.writer) {
        try { draft = await this.withDeadline(this.ai(() => this.d.writer!(ctx, { ...action, body: undefined })), 30_000, 'writer'); }
        catch (e) { await this.log(lead.id, 'error', channel, 'system', { where: 'writer', error: String(e), ...o.extra }); }
      }
    }
    const out = await this.deliver(lead, action, channel, ctx, draft, { forceApproval: o.forceApproval, skipApproval: !o.forceApproval, extra: o.extra, plan: o.plan, mode, sendKey: o.sendKey });
    if (out.result === 'blocked') await this.log(lead.id, 'policy_block', channel, 'system', { reason: out.verdict!.reason, action, ...o.extra });
    return out;
  }

  /**
   * What one step would say to this person, for a dry-run preview: the writer's wording when an LLM writer is configured (and answers in
   * time), otherwise the step text as written. Reads only: nothing is logged, queued or sent.
   */
  async previewDraft(lead: Lead, action: Extract<Action, { type: 'send_message' }>): Promise<{ subject?: string; body: string; writer: boolean }> {
    const plain = { ...(action.subject ? { subject: action.subject } : {}), body: action.body ?? action.intent };
    if (!this.d.writer) return { ...plain, writer: false };
    try {
      const context = await this.buildContext(lead);
      const d = await this.withDeadline(this.ai(() => this.d.writer!(context, { ...action, body: undefined }), { free: true }), 15_000, 'writer'); // previews are free
      return { ...(d.subject ? { subject: d.subject } : {}), body: d.body, writer: true };
    } catch { return { ...plain, writer: false }; }
  }

  private async makeDraft(ctx: LeadContext, action: Extract<Action, { type: 'send_message' }>): Promise<{ subject?: string; body: string }> {
    return action.body
      ? { subject: action.subject, body: action.body }
      : this.d.writer
        ? await this.ai(() => this.d.writer!(ctx, action))
        : { subject: action.subject, body: action.intent };
  }

  /**
   * Check-then-send (atomic across leads: cap and spacing counts come from the DB; the slow model calls stay concurrent).
   * Re-checks policy under the lock, queues an approval when required, otherwise sends and logs. Never blocks silently:
   * the caller decides what a policy block ('blocked') or a failed send means.
   */
  private async deliver(
    lead: Lead, action: SendAction, channel: Channel, ctx: LeadContext, draft: { subject?: string; body: string } | undefined,
    o: { skipApproval?: boolean; forceApproval?: boolean; extra?: Record<string, unknown>; plan?: PlanPacing; mode?: SendingMode; sendKey?: string } = {},
  ): Promise<{ result: 'sent' | 'approval' | 'blocked' | 'failed' | 'unknown'; verdict?: Verdict; retry?: boolean; approvalId?: number; warnings?: PolicyWarning[] }> {
    let becameUnknownLeadId: string | null = null;
    const out = await this.withSendLock(async () => {
      const again = await checkAction(this.sdb, lead, action, this.now(), this.cfg, { plan: o.plan, mode: o.mode ?? 'guarded', honorOptOuts: o.mode === 'free' ? await this.honorOptOuts() : true });
      if (!again.ok) return { result: 'blocked' as const, verdict: again };
      const conversational = again.conversational === true;
      const warnings = again.warnings;
      const who = warnings?.length ? await this.whoSent(o.plan, action.tag) : { key: 'human' };
      const needsApproval =
        o.forceApproval === true || (!o.skipApproval && !this.autoFirstTouch(lead, action) && ((this.d.approval ?? 'off') === 'all' || ((this.d.approval ?? 'off') === 'calls_only' && action.type === 'place_call')));
      if (needsApproval) {
        const r = await this.sdb.query(
          `INSERT INTO approvals (workspace_id, lead_id, action, draft) VALUES ($WS,$1,$2::jsonb,$3::jsonb) RETURNING id`,
          [lead.id, JSON.stringify(action), JSON.stringify(draft ?? null)],
        );
        await this.log(lead.id, 'approval_pending', channel, 'system', { ...(action.tag ? { tag: action.tag } : {}), approvalId: r[0].id, action, draft, ...(o.extra ?? {}) });
        await this.d.notify?.(`Approval #${r[0].id} needed for ${lead.name}: ${action.type} ${channel}\n${draft?.body ?? (action as any).objective ?? ''}`);
        await this.noteWarnings(lead, channel, warnings, who);
        return { result: 'approval' as const, approvalId: Number(r[0].id), ...(warnings ? { warnings } : {}) };
      }

      const adapter = this.d.adapters[channel];
      if (!adapter) {
        await this.log(lead.id, 'error', channel, 'system', { error: `no adapter for ${channel}` });
        return { result: 'failed' as const, retry: false };
      }

      let res: SendResult;
      let replayed = false;
      if (o.sendKey) {
        const s = await sendOnce(this.sdb, {
          key: o.sendKey,
          lead,
          channel: channel as 'email' | 'whatsapp' | 'voice',
          draft: action.type === 'place_call' ? { body: action.objective } : draft!,
          adapter,
          now: this.now(),
          ...(action.type === 'place_call' ? { perform: () => adapter.placeCall!(lead, action.objective, ctx) } : {}),
        });
        if (s.kind === 'unknown') {
          await this.log(lead.id, 'error', channel, 'out', { error: 'unconfirmed send result', action, outboxKey: o.sendKey });
          if (s.becameUnknown) becameUnknownLeadId = lead.id;
          return { result: 'unknown' as const };
        }
        if (s.kind === 'busy') {
          return { result: 'failed' as const, retry: true };
        }
        if (s.kind === 'failed') {
          res = s.result;
        } else {
          res = { ok: true, externalId: s.externalId, ...(s.pillsDropped ? { pillsDropped: true } : {}) };
          replayed = s.replayed;
        }
      } else if (action.type === 'place_call') {
        res = await adapter.placeCall!(lead, action.objective, ctx);
      } else {
        res = await adapter.send(lead, draft!);
      }

      if (!res.ok) {
        await this.log(lead.id, 'error', channel, 'out', { error: res.error, action });
        if (res.recipientRefused && channel === 'email' && lead.email) {
          // The provider refused this very address: never retry it.
          await this.suppress(lead.email, 'email', `email provider refused this recipient: ${String(res.error ?? '').slice(0, 200)}`);
          return { result: 'failed' as const, retry: false };
        }
        // Instagram's or Facebook's refusal (the person blocked us, the reply window closed) will not change by asking again.
        return { result: 'failed' as const, retry: !(res.recipientRefused && isSocial(channel)) };
      }
      if (action.type === 'place_call') {
        const logged = replayed && o.sendKey
          ? (await this.sdb.query(`SELECT 1 FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='call_placed' AND payload->>'outboxKey'=$2 LIMIT 1`, [lead.id, o.sendKey])).length > 0
          : false;
        if (!logged) await this.log(lead.id, 'call_placed', 'voice', 'out', { objective: action.objective, externalId: res.externalId, ...(o.sendKey ? { outboxKey: o.sendKey } : {}), ...(adapter.dryRun ? { dryRun: true } : {}), ...(action.tag ? { tag: action.tag } : {}), ...(o.extra ?? {}) });
      } else {
        let alreadyLogged = false;
        if (replayed && o.sendKey) {
          const hit = await this.sdb.query(
            `SELECT 1 FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_sent' AND payload->>'outboxKey'=$2 LIMIT 1`,
            [lead.id, o.sendKey],
          );
          alreadyLogged = hit.length > 0;
        }
        if (!alreadyLogged) {
          const sentId = await this.log(lead.id, 'message_sent', channel, 'out', {
            ...draft,
            ...(res.pillsDropped ? { pills: undefined } : {}),
            intent: action.intent,
            externalId: res.externalId,
            ...(o.sendKey ? { outboxKey: o.sendKey } : {}),
            ...(adapter.dryRun ? { dryRun: true } : {}),
            ...(adapter.meterSku && !adapter.dryRun ? { meterSku: adapter.meterSku } : {}),
            ...(action.tag ? { tag: action.tag } : {}),
            ...(conversational ? { conversational: true } : {}),
            ...(o.extra ?? {}),
          });
          this.meterSend(sentId, channel, adapter, lead.id, o.extra?.agentId);
        }
      }
      await this.noteMilestone(lead.id, 'first_touch_attempt_at');
      await this.noteWarnings(lead, channel, warnings, who);
      return { result: 'sent' as const, ...(warnings ? { warnings } : {}) };
    });
    if (becameUnknownLeadId) {
      await this.openHandoff(
        becameUnknownLeadId,
        'unconfirmed send',
        channel === 'voice' ? 'We are not sure this call was placed. We have not called again. Please check, and call them yourself if needed.'
          : 'We are not sure this message was sent. We have not sent it again. Please check, and send it yourself if needed.',
      );
    }
    return out;
  }

  // A policy block. A WhatsApp send that carries an email fallback (inbound cadence) degrades to that email instead of stalling.
  private async blocked(lead: Lead, action: Action, channel: Channel, verdict: Verdict, ctx: LeadContext, opts: { skipApproval?: boolean; escalating?: boolean }) {
    await this.log(lead.id, 'policy_block', channel, 'system', { reason: verdict.reason, action });
    if (action.type === 'send_message' && action.channel === 'whatsapp' && action.fallback && /whatsapp/i.test(verdict.reason)) {
      const fb = action.fallback;
      await this.log(lead.id, 'note', null, 'system', { text: `WhatsApp blocked (${verdict.reason}); sending the email version instead.` });
      await this.execute(lead, { type: 'send_message', channel: 'email', intent: fb.intent, subject: fb.subject, body: fb.body, ...(action.tag ? { tag: action.tag } : {}) }, ctx, { skipApproval: opts.skipApproval });
      return;
    }
    // A reply the policy only delays (e.g. 23:40, outside contact hours) must not be lost when a handoff cancels the wake-ups:
    // keep it as a durable deferred acknowledgement instead of relying on a wake-up.
    if (action.type === 'send_message' && verdict.retryAt && (opts.escalating || (await this.hasOpenHandoff(lead.id)) || (await this.warmUnanswered(lead.id)))) {
      await this.deferSend(lead, action, verdict, ctx);
      return;
    }
    if (verdict.retryAt) await this.scheduleWake(lead.id, new Date(verdict.retryAt), `retry after policy block: ${verdict.reason}`, true);
  }

  // ---------- deferred acknowledgements ----------
  private fmtLocal(d: Date): string {
    const tz = this.cfg.tz;
    const t = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true }).format(d).toLowerCase().replace(/\s+/g, ' ');
    const days = Math.round((localMidnight(d, tz).getTime() - localMidnight(this.now(), tz).getTime()) / DAY);
    if (days <= 1) return t;
    return `${new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' }).format(d)}, ${t}`;
  }

  private async deferSend(lead: Lead, action: Extract<Action, { type: 'send_message' }>, verdict: Verdict, ctx: LeadContext) {
    const channel = action.channel;
    const open = await this.sdb.query(`SELECT 1 FROM deferred_sends WHERE workspace_id=$WS AND lead_id=$1 AND channel=$2 AND status IN ('pending','running') LIMIT 1`, [lead.id, channel]);
    if (open.length) return; // already queued: never queue a second acknowledgement for the same person and channel
    // The text is written now (so it is ready and reviewable), not at send time.
    let draft: { subject?: string; body: string };
    try {
      draft = await this.makeDraft(ctx, action);
    } catch (e) {
      await this.log(lead.id, 'error', channel, 'system', { where: 'writer', error: String(e) });
      const aw = await this.warmUnanswered(lead.id);
      draft = aw
        ? { ...(channel === 'email' ? { subject: 'Re: your enquiry' } : {}), body: ((b) => (channel === 'whatsapp' ? withStop(b) : b))(replyAckText({ name: lead.name, business: this.d.inbound?.business, text: aw.text }).body) }
        : { subject: action.subject, body: action.intent };
    }
    // Outside contact hours: exactly the first minute of the window (09:00), not the policy's 15-minute probe (09:11).
    const runAt = /contact window/i.test(verdict.reason) ? exactWindowStart(this.now(), this.cfg) : new Date(verdict.retryAt!);
    await this.sdb.query(
      `INSERT INTO deferred_sends (workspace_id, lead_id, channel, action, draft, run_at, reason, last_event_id, created_at)
       VALUES ($WS,$1,$2,$3::jsonb,$4::jsonb,$5::timestamptz,$6,(SELECT coalesce(max(id),0) FROM events WHERE workspace_id=$WS),$7::timestamptz)`,
      [lead.id, channel, JSON.stringify(action), JSON.stringify(draft), runAt.toISOString(), verdict.reason, this.now().toISOString()],
    );
    const why = /contact window/i.test(verdict.reason) ? 'it is outside contact hours' : `a safety rule delays it (${verdict.reason})`;
    await this.log(lead.id, 'note', channel, 'system', { text: `Acknowledgement queued for ${this.fmtLocal(runAt)} because ${why}.`, deferred: true, runAt: runAt.toISOString() });
  }

  /** The queued (not yet sent) acknowledgement for a lead, if any. */
  async getDeferredAck(leadId: string): Promise<{ channel: Channel; runAt: string; reason: string } | null> {
    const r = await this.sdb.query(`SELECT channel, run_at, reason FROM deferred_sends WHERE workspace_id=$WS AND lead_id=$1 AND status IN ('pending','running') ORDER BY run_at, id LIMIT 1`, [leadId]);
    return r[0] ? { channel: r[0].channel, runAt: iso(r[0].run_at), reason: r[0].reason ?? '' } : null;
  }

  /** Cancel a lead's queued acknowledgements (someone else dealt with it). */
  private async skipDeferred(leadId: string, reason: string) {
    const r = await this.sdb.query(
      `UPDATE deferred_sends SET status='skipped', reason=$2, done_at=$3::timestamptz WHERE workspace_id=$WS AND lead_id=$1 AND status IN ('pending','running') RETURNING id`,
      [leadId, reason, this.now().toISOString()],
    );
    if (r.length) await this.log(leadId, 'note', null, 'system', { text: `Queued acknowledgement not sent: ${reason}.`, deferred: true });
  }

  /**
   * Sends the acknowledgements whose time has come. Called at the start of runDueWakeups (the server's timer). Rows are claimed
   * like wake-ups (status 'running' + claimed_at; a claim older than 10 minutes goes back to pending), so two runners or a
   * restart never send twice. Re-checks every safety rule at send time; honours APPROVAL_MODE.
   */
  async runDueDeferredSends(opts: { paused?: boolean } = {}): Promise<number> {
    if (opts.paused) return 0;
    const nowIso = this.now().toISOString();
    await this.sdb.query(
      `UPDATE deferred_sends SET status='pending', claimed_at=NULL WHERE workspace_id=$WS AND status='running' AND claimed_at < $1::timestamptz - interval '10 minutes'`, [nowIso]);
    const due = await this.sdb.query(
      `UPDATE deferred_sends SET status='running', claimed_at=$1::timestamptz WHERE workspace_id=$WS AND status='pending' AND run_at <= $1::timestamptz RETURNING *`, [nowIso]);
    for (const row of due.sort((a, b) => Number(a.id) - Number(b.id))) {
      try {
        await this.processDeferred(row);
      } catch (e) {
        // Back to pending for the next tick; the attempt counter bounds how long this can go on.
        await this.log(row.lead_id, 'error', row.channel, 'system', { where: 'deferred_send', error: String(e) }).catch(() => undefined);
        await this.finishDeferred(row, 'retry', 'unexpected error', new Date(this.now().getTime() + 5 * 60 * 1000));
      }
    }
    return due.length;
  }

  private async finishDeferred(row: any, status: 'sent' | 'skipped' | 'gave_up' | 'retry', reason: string, retryAt?: Date) {
    const now = this.now();
    if (status === 'retry') {
      const attempts = Number(row.attempts) + 1;
      const age = now.getTime() - new Date(row.created_at).getTime();
      if (attempts >= DEFERRED_MAX_ATTEMPTS || age >= DEFERRED_MAX_AGE_MS || (retryAt && retryAt.getTime() - new Date(row.created_at).getTime() > DEFERRED_MAX_AGE_MS)) {
        await this.finishDeferred({ ...row, attempts }, 'gave_up', `${reason} (gave up after ${attempts} attempt${attempts === 1 ? '' : 's'})`);
        return;
      }
      const at = new Date(Math.max(retryAt?.getTime() ?? 0, now.getTime() + 60 * 1000));
      await this.sdb.query(
        `UPDATE deferred_sends SET status='pending', claimed_at=NULL, attempts=$2, run_at=$3::timestamptz, reason=$4 WHERE workspace_id=$WS AND id=$1`,
        [row.id, attempts, at.toISOString(), reason],
      );
      return;
    }
    await this.sdb.query(
      `UPDATE deferred_sends SET status=$2, reason=$3, attempts=$4, claimed_at=NULL, done_at=$5::timestamptz WHERE workspace_id=$WS AND id=$1`,
      [row.id, status, reason, Number(row.attempts), now.toISOString()],
    );
    if (status === 'skipped') await this.log(row.lead_id, 'note', row.channel, 'system', { text: `Queued acknowledgement not sent: ${reason}.`, deferred: true });
    if (status === 'gave_up') await this.log(row.lead_id, 'note', row.channel, 'system', { text: `The queued acknowledgement could not be sent and was dropped: ${reason}. A person should reply to this lead.`, deferred: true });
  }

  private async processDeferred(row: any) {
    const lead = await this.getLead(row.lead_id);
    const channel = row.channel as Channel;
    if (!lead) return this.finishDeferred(row, 'skipped', 'the lead no longer exists');
    if (['DNC', 'BOOKED', 'COMPLETED'].includes(lead.status)) return this.finishDeferred(row, 'skipped', `the lead is ${lead.status === 'DNC' ? 'marked do-not-contact' : lead.status.toLowerCase()}`);
    if (await isSuppressed(this.sdb, lead)) return this.finishDeferred(row, 'skipped', 'the contact is on the suppression list');
    // The person was already answered since this was queued (a human reply on any channel, or any message on this channel).
    const since = await this.sdb.query(
      `SELECT payload->>'by' AS by FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_sent' AND id > $2 AND (channel=$3 OR payload->>'by'='human') ORDER BY id LIMIT 1`,
      [lead.id, Number(row.last_event_id), channel],
    );
    if (since[0]) return this.finishDeferred(row, 'skipped', since[0].by === 'human' ? 'a person already replied' : `a message already went out on ${channel}`);

    const action = row.action as Extract<Action, { type: 'send_message' }>;
    const verdict = await checkAction(this.sdb, lead, action, this.now(), this.cfg);
    if (!verdict.ok) {
      if (verdict.retryAt) return this.finishDeferred(row, 'retry', verdict.reason, new Date(verdict.retryAt));
      return this.finishDeferred(row, 'skipped', verdict.reason);
    }
    const ctx = await this.buildContext(lead);
    const out = await this.deliver(lead, action, channel, ctx, row.draft ?? undefined, { extra: { deferred: true }, sendKey: `deferred:${row.id}` });
    switch (out.result) {
      case 'sent':
        await this.finishDeferred(row, 'sent', 'sent');
        await this.log(lead.id, 'note', channel, 'system', { text: `Queued acknowledgement sent by ${channel} at ${this.fmtLocal(this.now())}.`, deferred: true });
        return;
      case 'approval':
        await this.finishDeferred(row, 'sent', `waiting in the approval queue (#${out.approvalId})`);
        await this.log(lead.id, 'note', channel, 'system', { text: `Queued acknowledgement is ready and waiting for approval (#${out.approvalId}).`, deferred: true });
        return;
      case 'blocked':
        return this.finishDeferred(row, 'retry', out.verdict!.reason, out.verdict!.retryAt ? new Date(out.verdict!.retryAt) : undefined);
      case 'unknown':
        return this.finishDeferred(row, 'gave_up', 'not sure whether this message was sent');
      default:
        if (out.retry) return this.finishDeferred(row, 'retry', 'the channel failed to send', new Date(this.now().getTime() + 30 * 60 * 1000));
        return this.finishDeferred(row, 'skipped', 'the channel could not send it');
    }
  }

  async hasOwnerAnsweredEmail(email: string, since: Date): Promise<boolean> {
    if (!this.d.ownerAnsweredEmail) return false;
    try { return await this.d.ownerAnsweredEmail(email, since); } catch { return false; }
  }

  // ---------- approvals ----------
  async approve(approvalId: number, edited?: { subject?: string; body: string }) {
    const r = await this.sdb.query(`UPDATE approvals SET status='approved', decided_at=now() WHERE workspace_id=$WS AND id=$1 AND status='pending' RETURNING *`, [approvalId]);
    if (!r[0]) return false;
    const lead = (await this.getLead(r[0].lead_id))!;
    const draft = edited ?? r[0].draft ?? undefined;
    const reply = (await this.sdb.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='approval_pending' AND payload->>'approvalId'=$2 AND jsonb_exists(payload,'replyRunId') LIMIT 1`, [lead.id, String(approvalId)]))[0]?.payload;
    if (reply) {
      if (r[0].action?.channel === 'email' && lead.email) {
        const lastIn = (await this.sdb.query<{ ts: string }>(`SELECT ts FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received' AND channel='email' ORDER BY id DESC LIMIT 1`, [lead.id]))[0]?.ts;
        const since = lastIn ? new Date(lastIn) : new Date(r[0].created_at);
        if (await this.hasOwnerAnsweredEmail(lead.email, since)) {
          await this.log(lead.id, 'note', 'email', 'system', { text: 'Skipped reply: you already answered from your mailbox.' });
          return true;
        }
      }
      // a reply keeps the agent that wrote it, and goes out under the same rules as one sent without asking
      // buttons were written for the drafted words: if the owner rewrote them, the buttons are left off
      const pills: string[] | undefined = !edited?.body || edited.body === r[0].draft?.body ? r[0].action.pills : undefined;
      const out = await this.agentSend(lead, { ...r[0].action, ...(draft?.body ? { body: draft.body } : {}), ...(draft?.subject ? { subject: draft.subject } : {}), pills }, {
        forceApproval: false, useWriter: false, sendKey: `approval:${approvalId}`,
        extra: { replyRunId: reply.replyRunId, ...(reply.agentId ? { agentId: reply.agentId } : {}), ...(reply.agentName ? { agentName: reply.agentName } : {}) },
      });
      const at = out.result === 'blocked' ? out.verdict?.retryAt : undefined;
      // a rule that only delays (spacing, contact hours) puts the approved text back in the reply queue
      const { requeueApproved } = await import('./replies/run.js'); // loaded on use, like the agent modules, so the two do not import each other
      if (at && (await requeueApproved(this, Number(reply.replyRunId), { body: draft?.body ?? '', ...(draft?.subject ? { subject: draft.subject } : {}), ...(pills ? { pills } : {}) }, new Date(at)))) return true;
      if (out.result === 'blocked' || out.result === 'failed') await this.openHandoff(lead.id, 'A reply could not be sent', `${out.verdict?.reason ?? 'The send failed'}. The draft was: ${draft?.body ?? ''}`);
      return true;
    }
    const ctx = await this.buildContext(lead);
    await this.execute(lead, r[0].action, ctx, { skipApproval: true, draft, sendKey: `approval:${approvalId}` });
    return true;
  }

  async reject(approvalId: number) {
    const r = await this.sdb.query(`UPDATE approvals SET status='rejected', decided_at=now() WHERE workspace_id=$WS AND id=$1 AND status='pending' RETURNING lead_id, action`, [approvalId]);
    if (!r[0]) return false;
    await this.log(r[0].lead_id, 'decision', null, 'system', { rejectedByHuman: r[0].action });
    await this.scheduleWake(r[0].lead_id, new Date(this.now().getTime() + 60 * 1000), 'human rejected action', true);
    return true;
  }

  // ---------- inbound ----------
  // `meta` (optional) is stored on the message_received event next to the text, e.g. the email provider's messageId/threadId
  // so a later email can be sent as a threaded reply.
  async handleInbound(msg: { leadId?: string; email?: string; phone?: string; channel: Channel; text: string; meta?: Record<string, unknown> }) {
    const lead = msg.leadId ? await this.getLead(msg.leadId) : await this.findLead(msg);
    if (!lead) {
      // Unknown sender asking to stop: still suppress them (stricter check for mailbox unknown senders).
      const stop = msg.meta?.fromMailbox === true ? isExplicitStopRequest(msg.text) : looksLikeStop(msg.text);
      if (stop) await this.suppress(msg.email ?? msg.phone, msg.email ? 'email' : 'phone', 'inbound stop from unknown sender');
      return { handled: false as const };
    }
    const intakeKey = typeof msg.meta?.intakeKey === 'string' ? msg.meta.intakeKey : null;
    let evId: number | null = null;
    if (intakeKey) {
      const existing = await this.sdb.query<{ id: number }>(
        `SELECT id FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received' AND payload->>'intakeKey'=$2 ORDER BY id LIMIT 1`,
        [lead.id, intakeKey],
      );
      if (existing[0]) evId = Number(existing[0].id);
    }
    if (evId === null) {
      evId = await this.log(lead.id, 'message_received', msg.channel, 'in', { ...(msg.meta ?? {}), text: msg.text });
    }
    await this.noteMilestone(lead.id, 'first_connected_at');
    const t = await this.classify(lead, msg.text, msg.channel, msg.meta?.fromMailbox === true && msg.meta?.newlyAdmittedStranger === true);
    await this.tagIntent(evId, t); // persisted so the "never close a warm lead" rule and analytics can use it
    return { handled: true as const, leadId: lead.id, ...t, ...(await this.applyIntent(lead, t, msg.channel, evId, msg.meta)) };
  }

  // Voice calls end with a transcript + outcome flags from the voice provider.
  async handleCallEnded(call: { leadId: string; transcript: string; answered: boolean; dncRequested?: boolean; bookedAt?: string; durationSec?: number; qualification?: Qualification; /** The provider's id for this call, when it sends one: a redelivered result is charged once. */ callId?: string; /** Extra fields for the call_ended event (campaign voice: outcome, ids, extracted variables). */ meta?: Record<string, unknown> }) {
    const lead = await this.getLead(call.leadId);
    if (!lead) return { handled: false as const };
    const qual = call.qualification && call.answered ? { ...call.qualification, capturedAt: call.qualification.capturedAt ?? this.now().toISOString() } : undefined;
    const callEv = await this.log(lead.id, 'call_ended', 'voice', 'in', { transcript: call.transcript, answered: call.answered, durationSec: call.durationSec, ...(call.callId ? { callId: call.callId } : {}), ...(qual ? { qualification: qual } : {}), ...(call.meta ?? {}) });
    const usage = call.meta?.dryRun ? null : callUsage({ eventId: callEv, answered: call.answered, durationSec: call.durationSec, meta: { ...(call.callId ? { callId: call.callId } : {}), ...(call.meta ?? {}) }, leadId: lead.id, at: this.now() });
    if (usage) meterSoon(this.db, this.workspaceId, usage);
    if (call.answered) await this.noteMilestone(lead.id, 'first_connected_at');
    if (qual) {
      await this.sdb.query(`UPDATE leads SET attrs = attrs || jsonb_build_object('qualification', $2::jsonb) WHERE workspace_id=$WS AND id=$1`, [lead.id, JSON.stringify(qual)]);
      // Booked mid-call by the voice tool: the alert went out before the answers were extracted, so send them now.
      if (lead.status === 'BOOKED') await this.d.notify?.(`Qualification for ${lead.name} (${lead.company ?? ''}): ${qualificationText(qual)}`);
    }
    if (call.dncRequested || looksLikeStop(callerLines(call.transcript))) {
      await this.markDnc(lead.id, 'asked to stop on call');
      return { handled: true as const, intent: 'dnc' as const };
    }
    if (call.bookedAt) {
      await this.markBooked(lead.id, call.bookedAt, 'voice');
      return { handled: true as const, intent: 'booked' as const };
    }
    if (!call.answered || !call.transcript.trim()) {
      await this.scheduleWake(lead.id, new Date(this.now().getTime() + 60 * 1000), 'call unanswered', true);
      return { handled: true as const, intent: 'unclear' as const };
    }
    const t = await this.classify(lead, call.transcript, 'voice');
    await this.tagIntent(callEv, t);
    return { handled: true as const, ...t, ...(await this.applyIntent(lead, t, 'voice')) };
  }

  private async classify(lead: Lead, text: string, channel: Channel, strictUnknownStop = false): Promise<TriageResult> {
    if (strictUnknownStop ? isExplicitStopRequest(text) : looksLikeStop(text)) return { intent: 'dnc', note: 'matched stop keywords' };
    if (!this.d.triage) return { intent: 'unclear', note: 'no triage agent configured' };
    try {
      const context = await this.buildContext(lead);
      const t = await this.ai(() => this.d.triage!(text, channel, context));
      return t;
    } catch (e) {
      await this.log(lead.id, 'error', channel, 'system', { where: 'triage', error: String(e) });
      return { intent: 'unclear', note: 'triage failed' };
    }
  }

  private async applyIntent(lead: Lead, t: TriageResult, channel: Channel, messageEventId: number | null = null, meta?: Record<string, unknown>) {
    if (t.intent === 'dnc') {
      await this.markDnc(lead.id, `asked to stop on ${channel}: ${t.note}`);
    } else if (t.intent === 'booked') {
      await this.markBooked(lead.id, null, channel);
    } else if (await this.hasOpenHandoff(lead.id)) {
      // Waiting on a human: log and surface the new message, but do not restart automation.
      await this.noteHandoffInbound(lead, channel);
    } else if (messageEventId !== null && meta?.ownerAnswered !== true && (channel === 'email' || channel === 'whatsapp' || isSocial(channel)) && (await enqueueReply(this, { leadId: lead.id, channel, triggerEventId: messageEventId }))) {
      // A reply agent answers: no strategist wake-up. Someone who was closed and writes again is open again.
      await this.sdb.query(`UPDATE leads SET status='ACTIVE' WHERE workspace_id=$WS AND id=$1 AND status='COMPLETED'`, [lead.id]);
      await this.cancelWakeups(lead.id);
    } else if (messageEventId !== null && lead.attrs?.source === 'wrote_in' && !(await this.agentManaged(lead.id))) {
      // Connected mailbox with no responder: saved and visible in Inbox, no Needs you item and no notification.
      if (meta?.fromMailbox !== true && meta?.ownerAnswered !== true) {
        await this.openHandoff(lead.id, 'Someone who wrote in is waiting for an answer.');
      }
    } else if (meta?.ownerAnswered !== true) {
      // Wake the strategist soon so it can respond to the reply.
      await this.scheduleWake(lead.id, new Date(this.now().getTime() + 30 * 1000), `inbound ${t.intent}`, true);
    }
    return {};
  }

  // ---------- human handoffs ("Needs you") ----------
  // At most one open handoff per lead (partial unique index). While it is open: no wake-ups, no cadence steps, no strategist
  // sends or calls, no auto-complete. A new inbound message is logged and surfaced but does not restart automation; the
  // stop / DNC path still works instantly (markDnc resolves the handoff as 'dnc').
  async hasOpenHandoff(leadId: string): Promise<boolean> {
    return (await this.sdb.query(`SELECT 1 FROM handoffs WHERE workspace_id=$WS AND lead_id=$1 AND status='open' LIMIT 1`, [leadId])).length > 0;
  }

  async getOpenHandoff(leadId: string): Promise<Handoff | null> {
    const r = await this.sdb.query(`SELECT * FROM handoffs WHERE workspace_id=$WS AND lead_id=$1 AND status='open' ORDER BY id DESC LIMIT 1`, [leadId]);
    return r[0] ? rowToHandoff(r[0]) : null;
  }

  private async lastInbound(leadId: string): Promise<{ channel: Channel | null; ts: string; text: string } | null> {
    const rows = await this.sdb.query(
      `SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind IN ('message_received','call_ended') ORDER BY ts DESC, id DESC LIMIT 10`, [leadId]);
    for (const r of rows) {
      const e = rowToEvent(r);
      if (!isInboundSignal(e)) continue;
      const p = e.payload as Record<string, unknown>;
      return { channel: e.channel, ts: e.ts, text: String(typeof p.text === 'string' ? p.text : p.transcript ?? '') };
    }
    return null;
  }

  // One notification per call, except inbound refreshes which are de-duplicated within 10 minutes.
  private async handoffNotifiedRecently(leadId: string): Promise<boolean> {
    const r = await this.sdb.query(
      `SELECT ts FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='handoff' AND payload->>'notified'='true' ORDER BY ts DESC, id DESC LIMIT 1`, [leadId]);
    return !!r[0] && this.now().getTime() - new Date(r[0].ts).getTime() < 10 * 60 * 1000;
  }

  /** Request a human. A no-op (no event, no notification) when this lead already has an open handoff. */
  async openHandoff(leadId: string, reason: string, summary?: string): Promise<{ opened: boolean; id: number | null }> {
    const lead = await this.getLead(leadId);
    if (!lead || ['DNC', 'BOOKED', 'COMPLETED'].includes(lead.status)) return { opened: false, id: null };
    const existing = await this.getOpenHandoff(leadId);
    if (existing) return { opened: false, id: existing.id };
    const one = (t: string, n: number) => t.replace(/\s+/g, ' ').trim().slice(0, n);
    let id: number;
    try {
      const r = await this.sdb.query(
        `INSERT INTO handoffs (workspace_id, lead_id, reason, summary, created_at) VALUES ($WS,$1,$2,$3,$4::timestamptz) RETURNING id`,
        [leadId, one(reason, 300), one(summary ?? '', 1500), this.now().toISOString()],
      );
      id = Number(r[0].id);
    } catch (e) {
      const again = await this.getOpenHandoff(leadId); // lost a race with another opener: the unique index says one open handoff
      if (again) return { opened: false, id: again.id };
      throw e;
    }
    await this.cancelWakeups(leadId);
    const last = await this.lastInbound(leadId);
    await this.log(leadId, 'handoff', null, 'system', {
      action: 'opened', handoffId: id, reason: one(reason, 300), summary: one(summary ?? '', 1500), notified: true,
      text: `Waiting on you: ${one(reason, 300)}. ${one(summary ?? '', 600)}`.trim(),
    });
    const contact = [lead.phone, lead.email].filter(Boolean).join(', ');
    const queued = await this.getDeferredAck(leadId);
    const queuedLine = queued ? `\nAn acknowledgement is queued and will go out on ${queued.channel} at ${this.fmtLocal(new Date(queued.runAt))} (${/contact window/i.test(queued.reason) ? 'outside contact hours now' : 'a safety rule delays it now'}).` : '';
    await this.d.notify?.(
      `Needs you: ${lead.name}${lead.company ? ` (${lead.company})` : ''}${contact ? `, ${contact}` : ''}.\nWhy: ${one(reason, 300)}.${summary ? `\nSummary: ${one(summary, 800)}` : ''}` +
      `${last ? `\nTheir last message${last.channel ? ` (${last.channel})` : ''}: "${one(last.text, 400)}"` : ''}${queuedLine}\nOpen the "Needs you" page to reply or decide.`,
    );
    return { opened: true, id };
  }

  // The lead wrote again while a human is deciding: log it, add it to the summary, refresh the notification (once per 10 minutes).
  private async noteHandoffInbound(lead: Lead, channel: Channel) {
    const h = await this.getOpenHandoff(lead.id);
    const last = await this.lastInbound(lead.id);
    if (!h || !last) return;
    const line = `Reply ${last.ts.slice(0, 16).replace('T', ' ')} UTC (${channel}): ${last.text.replace(/\s+/g, ' ').trim().slice(0, 300)}`;
    const lines = [h.summary, line].join('\n').split('\n');
    const kept = lines.length > 12 ? [lines[0]!, ...lines.slice(-10)] : lines;
    await this.sdb.query(`UPDATE handoffs SET summary=$2 WHERE workspace_id=$WS AND id=$1`, [h.id, kept.join('\n').slice(0, 4000)]);
    const notify = !(await this.handoffNotifiedRecently(lead.id));
    await this.log(lead.id, 'handoff', channel, 'system', {
      action: 'inbound', handoffId: h.id, notified: notify, text: `They wrote again while waiting on you: ${last.text.replace(/\s+/g, ' ').trim().slice(0, 300)}`,
    });
    if (notify) {
      await this.d.notify?.(`Needs you (new message): ${lead.name}${lead.company ? ` (${lead.company})` : ''} wrote again on ${channel}: "${last.text.replace(/\s+/g, ' ').trim().slice(0, 400)}"`);
    }
  }

  // Positive inbound (interested / objection / not_now / unclear, unknown counts as unclear) that nobody answered since,
  // and no human resolved a handoff after it. Used by the "never close a warm lead" rule.
  private async warmUnanswered(leadId: string) {
    const rows = await this.sdb.query(
      `SELECT * FROM (SELECT * FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind IN ('message_received','call_ended','message_sent') ORDER BY ts DESC, id DESC LIMIT 200) t ORDER BY ts ASC, id ASC`, [leadId]);
    const aw = awaitingReply(rows.map(rowToEvent));
    if (!aw) return null;
    const resolved = await this.sdb.query(`SELECT 1 FROM handoffs WHERE workspace_id=$WS AND lead_id=$1 AND status='resolved' AND resolved_at >= $2::timestamptz LIMIT 1`, [leadId, aw.ts]);
    return resolved.length ? null : aw;
  }

  private async closeHandoff(leadId: string, resolution: HandoffResolution, note?: string) {
    const r = await this.sdb.query(
      `UPDATE handoffs SET status='resolved', resolution=$2, resolved_at=$3::timestamptz WHERE workspace_id=$WS AND lead_id=$1 AND status='open' RETURNING id`,
      [leadId, resolution, this.now().toISOString()],
    );
    if (!r[0]) return false;
    await this.skipDeferred(leadId, { resume: 'the team took this lead back', booked: 'a meeting was booked', closed: 'the team closed this lead', dnc: 'the lead is marked do-not-contact' }[resolution]);
    const n = (note ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000);
    const label = { resume: 'The team handed this back to the automation', booked: 'The team marked the meeting as booked', closed: 'The team closed this lead as not interested', dnc: 'Marked do-not-contact' }[resolution];
    await this.log(leadId, 'handoff', null, 'system', {
      action: 'resolved', handoffId: Number(r[0].id), resolution, ...(n ? { note: n } : {}),
      text: `${label}.${n ? ` Note from the team: ${n}` : ''}`,
    });
    return true;
  }

  /**
   * A human has dealt with the handoff. resume: automation restarts (strategist wakes in 1 minute and sees the note);
   * booked: markBooked; closed: lead COMPLETED; dnc: markDnc.
   */
  async resolveHandoff(leadId: string, resolution: HandoffResolution, note?: string, opts: { startsAt?: string | null } = {}): Promise<{ ok: boolean; error?: string }> {
    if (!(await this.getOpenHandoff(leadId))) return { ok: false, error: 'no open handoff for this lead' };
    switch (resolution) {
      case 'resume':
        await this.closeHandoff(leadId, 'resume', note);
        const last = await this.lastInbound(leadId);
        const replying = (last?.channel === 'email' || last?.channel === 'whatsapp')
          && (await enqueueReply(this, { leadId, channel: last.channel, triggerEventId: null, dueAt: this.now(), ownerNote: note?.trim().slice(0, 1000) || undefined }));
        if (!replying) await this.scheduleWake(leadId, new Date(this.now().getTime() + 60 * 1000), 'handoff resolved: resume');
        return { ok: true };
      case 'booked':
        await this.closeHandoff(leadId, 'booked', note);
        await this.markBooked(leadId, opts.startsAt ?? null, 'human');
        return { ok: true };
      case 'closed':
        await this.closeHandoff(leadId, 'closed', note);
        await this.sdb.query(`UPDATE leads SET status='COMPLETED' WHERE workspace_id=$WS AND id=$1`, [leadId]);
        await this.cancelWakeups(leadId);
        await this.sdb.query(`UPDATE approvals SET status='rejected', decided_at=now() WHERE workspace_id=$WS AND lead_id=$1 AND status='pending'`, [leadId]);
        await this.log(leadId, 'decision', null, 'system', { completed: `closed by a human${note ? `: ${note}` : ''}` });
        return { ok: true };
      case 'dnc':
        await this.closeHandoff(leadId, 'dnc', note);
        await this.markDnc(leadId, `marked do-not-contact by a human${note ? `: ${note}` : ''}`);
        return { ok: true };
      default:
        return { ok: false, error: 'unknown resolution' };
    }
  }

  /**
   * A message written by a person (operator action). Bypasses the approval queue but NOT the safety rules: suppressed / DNC leads,
   * contact window, caps and the WhatsApp throttle still apply, and it can use the conversational fast-lane. The server refuses
   * this while outreach is paused. Logged as message_sent with by: 'human'.
   */
  async humanReply(leadId: string, channel: Channel, msg: { subject?: string; body: string }): Promise<
    { ok: true; dryRun: boolean; conversational: boolean; warnings?: PolicyWarning[] } | { ok: false; error: string; retryAt?: string }
  > {
    if (channel !== 'email' && channel !== 'whatsapp' && !isSocial(channel)) return { ok: false, error: 'a reply can only go by email, WhatsApp, Instagram or Facebook' };
    const body = (msg.body ?? '').trim();
    if (!body) return { ok: false, error: 'the message is empty' };
    if (body.length > 5000) return { ok: false, error: 'the message is too long' };
    const lead = await this.getLead(leadId);
    if (!lead) return { ok: false, error: 'lead not found' };
    const adapter = this.d.adapters[channel];
    if (!adapter) return { ok: false, error: `no ${channel} adapter is configured` };
    const subject = channel === 'email' ? (msg.subject?.replace(/\s+/g, ' ').trim().slice(0, 200) || 'Re: your enquiry') : undefined;
    const draft = { ...(subject ? { subject } : {}), body };
    const action: Action = { type: 'send_message', channel, intent: 'human reply', ...(subject ? { subject } : {}), body };
    const mode = await this.sendingMode(); // free mode: the owner's own sends get warnings, not holds, exactly like an agent's
    return this.withSendLock(async () => {
      const verdict = await checkAction(this.sdb, lead, action, this.now(), this.cfg, { mode, honorOptOuts: await this.honorOptOuts() });
      if (!verdict.ok) {
        await this.log(lead.id, 'policy_block', channel, 'system', { reason: verdict.reason, action, by: 'human' });
        return { ok: false as const, error: verdict.reason, ...(verdict.retryAt ? { retryAt: verdict.retryAt } : {}) };
      }
      const res = await adapter.send(lead, draft);
      if (!res.ok) {
        await this.log(lead.id, 'error', channel, 'out', { error: res.error, action, by: 'human' });
        return { ok: false as const, error: `sending failed: ${res.error ?? 'unknown error'}` };
      }
      const conversational = verdict.conversational === true;
      const sentId = await this.log(lead.id, 'message_sent', channel, 'out', {
        ...draft, intent: 'human reply', by: 'human', externalId: res.externalId,
        ...(adapter.dryRun ? { dryRun: true } : {}), ...(adapter.meterSku && !adapter.dryRun ? { meterSku: adapter.meterSku } : {}), ...(conversational ? { conversational: true } : {}),
      });
      this.meterSend(sentId, channel, adapter, lead.id);
      await this.skipDeferred(leadId, 'a person already replied');
      await this.noteWarnings(lead, channel, verdict.warnings, { key: 'human' });
      return { ok: true as const, dryRun: !!adapter.dryRun, conversational, ...(verdict.warnings ? { warnings: verdict.warnings } : {}) };
    });
  }

  // ---------- terminal states ----------
  async suppress(identifier: string | null | undefined, kind: 'email' | 'phone', reason: string) {
    if (!identifier) return;
    const id = kind === 'email' ? identifier.toLowerCase() : identifier;
    await this.sdb.query(`INSERT INTO suppression (workspace_id, identifier, kind, reason) VALUES ($WS,$1,$2,$3) ON CONFLICT (workspace_id, identifier) DO NOTHING`, [id, kind, reason]);
  }

  async markDnc(leadId: string, reason: string) {
    const lead = await this.getLead(leadId);
    if (!lead) return;
    await this.sdb.query(`UPDATE leads SET status='DNC' WHERE workspace_id=$WS AND id=$1`, [leadId]);
    await this.suppress(lead.email, 'email', reason);
    await this.suppress(lead.phone, 'phone', reason);
    await this.cancelWakeups(leadId);
    await this.sdb.query(`UPDATE approvals SET status='rejected', decided_at=now() WHERE workspace_id=$WS AND lead_id=$1 AND status='pending'`, [leadId]);
    await this.log(leadId, 'dnc', null, 'system', { reason });
    await this.skipDeferred(leadId, 'the lead is marked do-not-contact');
    await this.closeHandoff(leadId, 'dnc', reason);
  }

  async markBooked(leadId: string, startsAt: string | null, source: string, raw?: unknown) {
    const lead = await this.getLead(leadId);
    if (!lead) return;
    await this.sdb.query(`UPDATE leads SET status='BOOKED' WHERE workspace_id=$WS AND id=$1`, [leadId]);
    await this.cancelWakeups(leadId);
    await this.sdb.query(`INSERT INTO bookings (workspace_id, lead_id, starts_at, source, raw) VALUES ($WS,$1,$2::timestamptz,$3,$4::jsonb)`, [leadId, startsAt, source, JSON.stringify(raw ?? null)]);
    await this.log(leadId, 'booked', null, 'system', { startsAt, source });
    await this.skipDeferred(leadId, 'a meeting was booked');
    await this.closeHandoff(leadId, 'booked', `meeting booked via ${source}`);
    const q = qualificationText(lead.attrs?.qualification as Qualification | undefined);
    await this.d.notify?.(`BOOKED: ${lead.name} (${lead.company ?? ''}) ${startsAt ? 'at ' + startsAt : ''} via ${source}${q ? `\nQualification: ${q}` : ''}`);
  }

  // ---------- events ----------
  /** Credit metering for a message the provider accepted. Runs in the background and never affects the send. */
  private meterSend(eventId: number, channel: Channel, adapter: ChannelAdapter, leadId: string, agentId?: unknown): void {
    if (adapter.dryRun || (channel !== 'email' && channel !== 'whatsapp')) return;
    meterSoon(this.db, this.workspaceId, sendUsage({ eventId, channel, sku: adapter.meterSku, leadId, agentId: typeof agentId === 'string' ? agentId : null, at: this.now() }));
  }

  /** AI calls made by `fn` are metered against this workspace. */
  private ai<T>(fn: () => T, o: { free?: boolean } = {}): T {
    return withCredits(this.db, this.workspaceId, fn, o.free ? { payer: 'internal' } : {});
  }

  async log(leadId: string, kind: EventKind, channel: Channel | null, direction: 'in' | 'out' | 'system', payload: Record<string, unknown>): Promise<number> {
    const r = await this.sdb.query(
      `INSERT INTO events (workspace_id, lead_id, ts, kind, channel, direction, payload) VALUES ($WS,$1,$2::timestamptz,$3,$4,$5,$6::jsonb) RETURNING id`,
      [leadId, this.now().toISOString(), kind, channel, direction, JSON.stringify(payload)],
    );
    return Number(r[0].id);
  }

  private async tagIntent(eventId: number, t: TriageResult) {
    await this.sdb.query(`UPDATE events SET payload = payload || $2::jsonb WHERE workspace_id=$WS AND id=$1`, [eventId, JSON.stringify({ intent: t.intent, note: t.note })]);
  }
}

function iso(v: any): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

export function rowToLead(r: any): Lead {
  return {
    id: r.id, name: r.name, company: r.company, email: r.email, phone: r.phone,
    status: r.status, attrs: r.attrs ?? {}, consent: r.consent, createdAt: iso(r.created_at),
  };
}

export function rowToHandoff(r: any): Handoff {
  return {
    id: Number(r.id), leadId: r.lead_id, reason: r.reason ?? '', summary: r.summary ?? '', status: r.status,
    resolution: r.resolution ?? null, createdAt: iso(r.created_at), resolvedAt: r.resolved_at ? iso(r.resolved_at) : null,
  };
}

export function rowToEvent(r: any): LeadEvent {
  return { id: Number(r.id), leadId: r.lead_id, ts: iso(r.ts), kind: r.kind, channel: r.channel, direction: r.direction, payload: r.payload ?? {} };
}
