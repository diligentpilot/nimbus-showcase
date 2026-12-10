import type http from 'node:http';
import { CONTINUE_STEPS, CUT_OFF, ContinuationStore, OUT_OF_BUDGET, STALE_MS, STILL_WORKING, continuationMessage, type Continuation } from '../continuations.js';
import type { Db } from '../../db.js';
import { RateLimiter, type RateRule } from '../../auth/rate-limit.js';
import type { AuditSink } from '../audit.js';
import { InMemoryAuditSink } from '../audit.js';
import { InMemoryApprovalStore, type ApprovalStore, type PendingRecord, type TurnTool } from '../engine/tools.js';
import { resolveModelAsync, type ModelResolution } from '../engine/provider.js';
import { decideParked, runAssistantTurn, type DecisionResult, type TurnContext, type TurnSummary } from '../engine/turn.js';
import { JobStore, clean, enforceProgress, ownerLine, blockerWords, doneCount, type Job } from '../jobs.js';
import { DbTraceStore } from '../traces.js';
import { FLAGGED_NOTE, IncidentStore, detectOwnerUnhappy, excerptOf, type IncidentKind } from '../incidents.js';
import { GtmRepo } from '../repo.js';
import { DEFAULT_MEMORY_BUDGET_CHARS, MemoryStore } from '../memory.js';
import { decideOpening, gatherOpeningFacts, markSeen } from '../opening.js';
import { mkBlock, type Block } from '../blocks.js';
import type { DbChatStore, StoredMessage, ToolCallNote } from '../persist.js';
import { redactDeep } from '../safety.js';
import { approveDraftRow, rejectDraftRow } from '../tools/leads.js';
import { ToolError } from '../tools/registry.js';
import { specHash, type DraftSpec } from '../tools/agent-builder.js';
import { scoped } from '../../tenancy/scope.js';
import { z } from 'zod';
import { composePacks } from '../packs/index.js';
import { buildSystemPrompt } from '../prompt.js';
import { safeCapacity } from '../../agents/pacing.js';
import { buildSnapshot } from '../snapshot.js';
import { readSending, recentWarnings } from '../../sending.js';
import { groundEvents, loadFacts } from '../grounding.js';
import { CardDiscipline, DEDUPE_WINDOW } from '../card-discipline.js';
import { dedupeProspectText } from '../prospect-text.js';
import { ApprovalGuard, buildTurnTools, type ToolRegistry, type TurnScope } from '../tools/registry.js';
import type { WorkspaceRuntimeManager } from '../../runtime/workspaces.js';
import type { AssistantServices } from '../services.js';
import { voiceStatusToday } from '../../voice/status.js';
import { chooseTier } from '../engine/router.js';
import { DEFAULT_LIMITS, roleAtLeast, type ApprovalDecision, type AssistantEvent, type Limits, type Role } from '../types.js';
import { InMemoryUsageMeter, type UsageMeter } from '../usage.js';
import { interpretOwnerReply, normalizeReply } from './confirm.js';
import { changeAutonomy } from '../../agents/autonomy.js';
import { blockToWeb, SSE_DONE, sseFrame, toStreamChunks } from './stream.js';

type Env = Record<string, string | undefined>;

export interface AssistantStreamDeps {
  db: Db;
  env: () => Env;
  usage?: UsageMeter;
  audit?: AuditSink;
  approvals?: ApprovalStore;
  /** The persisted Nimbus thread. Without it the route is stateless (the client sends its history), as in unit 4.1. */
  chat?: DbChatStore;
  limiter?: RateLimiter;
  /** Override the tool set (tests inject demo tools). Default: the registry composed from the enabled packs, built per request. */
  tools?: () => TurnTool[];
  /** Per-workspace engines (policy gate, approvals, pause). Without it tools that need an engine answer "not available". */
  runtime?: WorkspaceRuntimeManager;
  registry?: ToolRegistry;
  packs?: string[];
  services?: AssistantServices;
  limits?: Partial<Limits>;
  /** Test seam: replace provider selection. */
  resolveModel?: (env: Env) => ModelResolution | Promise<ModelResolution>;
  now?: () => Date;
  /** Characters of memory (and older-message snippets) put in the system prompt. Default about 800 tokens. */
  memoryBudgetChars?: number;
  /** Lets the app wait for background work (shutdown and tests). */
  track?: (p: Promise<unknown>) => void;
}

/** Per user and workspace. A turn can cost real money, so this is tighter than the data routes. */
export const ASSISTANT_RATE: RateRule = { max: 20, windowMs: 60_000 };
/** Approval decisions run real actions, but each one needs a human click: generous, still bounded. */
export const DECISION_RATE: RateRule = { max: 30, windowMs: 60_000 };

export interface AssistantRequestCtx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  wid: string;
  role: Role;
  /** Session user id, or `key:<id>` for an API key. */
  userId: string;
  json: () => Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; status: number; error: string }>;
  /** Query string (thread paging). */
  query?: URLSearchParams;
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');

/** Accepts the web ChatRequest ({threadId, messages: UIMessage[], approvals}) or the plain form ({message, conversationId}). */
export function parseChatBody(b: Record<string, unknown>, limits: Limits) {
  const conversationId = str(b.threadId ?? b.conversationId, 80) || undefined;
  const history: { role: 'user' | 'assistant'; content: string }[] = [];
  let message = typeof b.message === 'string' ? b.message : '';
  if (Array.isArray(b.messages)) {
    const texts = (b.messages as any[]).flatMap((m) => {
      if (!m || (m.role !== 'user' && m.role !== 'assistant') || !Array.isArray(m.parts)) return [];
      const t = m.parts.filter((p: any) => p?.type === 'text' && typeof p.text === 'string').map((p: any) => p.text).join('\n').trim();
      return t ? [{ role: m.role as 'user' | 'assistant', content: t }] : [];
    });
    // the newest user message is this turn's input (unless the request only carries approvals); the rest is history
    const lastUser = texts.map((m) => m.role).lastIndexOf('user');
    if (lastUser >= 0 && !message && !(Array.isArray(b.approvals) && b.approvals.length)) { message = texts[lastUser]!.content; texts.splice(lastUser); }
    let budget = limits.historyCharBudget;
    for (const m of texts.slice(-20).reverse()) { if (budget - m.content.length < 0) break; budget -= m.content.length; history.unshift(m); }
  }
  const approvals: ApprovalDecision[] = [];
  if (Array.isArray(b.approvals)) {
    for (const a of (b.approvals as any[]).slice(0, 10)) {
      const toolCallId = str(a?.toolCallId ?? a?.approvalId, 120);
      if (!toolCallId) continue;
      approvals.push({ toolCallId, decision: a.decision === 'approve' ? 'approve' : 'reject', ...(a.editedArgs !== undefined ? { editedArgs: a.editedArgs } : {}) });
    }
  }
  return { conversationId, message, history, approvals };
}

const webBlocks = (bs: Block[]) => bs.map((b, i) => { const w = blockToWeb(b); return { id: b.id ?? `blk_${i + 1}`, type: w.type, data: w.data }; });
const MAX_BLOCKS_PER_MESSAGE = 12;

/** Collects what one turn produced (text, tool calls, cards) so it can be stored as ONE assistant message of the thread. */
class TurnRecorder {
  text = '';
  calls = new Map<string, ToolCallNote>();
  blocks: Block[] = [];
  aborted = false;
  tap = async function* (this: TurnRecorder, events: AsyncIterable<AssistantEvent>): AsyncGenerator<AssistantEvent> {
    for await (const e of events) { this.note(e); yield e; }
  };
  private note(e: AssistantEvent) {
    switch (e.type) {
      case 'text_delta': this.text += e.text; break;
      case 'tool_call_start': this.calls.set(e.toolCallId, { toolCallId: e.toolCallId, name: e.name, risk: e.risk }); break;
      case 'approval_request': this.calls.set(e.toolCallId, { ...(this.calls.get(e.toolCallId) ?? { toolCallId: e.toolCallId, name: e.name }), risk: e.risk, summary: e.summary, approval: { state: 'pending' } }); break;
      case 'tool_call_result': { const c = this.calls.get(e.toolCallId) ?? { toolCallId: e.toolCallId, name: e.name }; this.calls.set(e.toolCallId, { ...c, ok: e.ok, summary: e.summary }); break; }
      case 'block': if (this.blocks.length < MAX_BLOCKS_PER_MESSAGE) this.blocks.push(e.block); break;
      case 'finish': this.aborted = e.reason === 'aborted'; break;
      default: break;
    }
  }
  get empty() { return !this.text.trim() && !this.blocks.length && !this.calls.size; }
}

const DraftEdit = z.object({ subject: z.string().trim().max(200).optional(), body: z.string().trim().min(1).max(5000) });

export function createAssistantStream(d: AssistantStreamDeps) {
  const usage = d.usage ?? new InMemoryUsageMeter();
  const audit = d.audit ?? new InMemoryAuditSink();
  const approvals = d.approvals ?? new InMemoryApprovalStore(d.now);
  const chat = d.chat;
  const limiter = d.limiter ?? new RateLimiter();
  const limits: Limits = { ...DEFAULT_LIMITS, ...d.limits };
  const guard = d.services?.guard ?? new ApprovalGuard();
  const composed = composePacks(d.packs);
  const registry = d.registry ?? composed.registry;
  const outreach = d.services?.outreach ?? (d.runtime ? { isPaused: (ws: string) => d.runtime!.isPaused(ws), setPaused: (ws: string, p: boolean) => d.runtime!.setPaused(ws, p) } : undefined);
  const services: AssistantServices = { ...d.services, guard, ...(outreach ? { outreach } : {}), ...(d.services?.env || !d.env ? {} : { env: d.env() }) };
  const nowFn = d.now ?? (() => new Date());
  const reply = (res: http.ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) => {
    const s = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra });
    res.end(s);
  };

  /** Everything one request needs to run tools as this user in this workspace. `toolRole` is 'owner' when only the tool LIST matters (decisions look up any tool). */
  async function context(c: Pick<AssistantRequestCtx, 'wid' | 'role' | 'userId'>, o: { toolRole?: Role; model?: TurnContext['model']; signal?: AbortSignal; withSystem?: boolean; query?: string; conversationId?: string; turn?: TurnScope } = {}) {
    const repo = new GtmRepo(d.db, c.wid);
    const getRuntime = d.runtime ? () => d.runtime!.get(c.wid) : undefined;
    const getEngine = getRuntime ? async () => (await getRuntime()).engine : undefined;
    const toolBase = { db: d.db, repo, services, ...(getEngine ? { getEngine } : {}), ...(getRuntime ? { getRuntime } : {}) };
    const tools = d.tools ? d.tools() : buildTurnTools(registry, { db: d.db, workspaceId: c.wid, userId: c.userId, role: o.toolRole ?? c.role, repo, services, guard, ...(o.turn ? { turn: o.turn } : {}), ...(getEngine ? { getEngine } : {}), ...(getRuntime ? { getRuntime } : {}) });
    let system: string | undefined;
    let snapshotText = '';
    if (o.withSystem && !d.tools) {
      const wsName = (await repo.workspaceRow())?.name;
      let memory = '';
      try { // memory is context, never a reason to fail a turn
        const extra = chat && o.conversationId && o.query ? await chat.searchOlder(c.wid, o.conversationId, o.query) : [];
        memory = await new MemoryStore(d.db, c.wid, c.userId, nowFn).promptBlock(o.query ?? '', d.memoryBudgetChars ?? DEFAULT_MEMORY_BUDGET_CHARS, extra);
      } catch { /* answer without it */ }
      // Built once per turn from the tenant-scoped repo: counts only (see snapshot.ts). A failure just means no snapshot.
      const snap = await buildSnapshot({ repo, services, now: nowFn(), userId: c.userId, ...(getRuntime ? { channels: async () => (await getRuntime()).channels, capacity: async () => { const rt = await getRuntime(); return safeCapacity(rt.engine.sdb, rt.policy, rt.engine.now(), { mode: await rt.engine.sendingMode() }); } } : {}), ...(c.wid !== 'default' ? { voice: () => voiceStatusToday(d.db, services.env ?? {}, c.wid, nowFn()) } : {}), parkedCount: async () => (await approvals.listPending(c.wid, 200)).length, ...(o.conversationId ? { jobs: () => new JobStore(d.db, c.wid, nowFn).listOpen(o.conversationId!) } : {}), sending: async () => { const st = await readSending(d.db, c.wid); return { mode: st.mode, honorOptOuts: st.honorOptOuts, warnings: st.mode === 'free' ? await recentWarnings(d.db, c.wid, nowFn()) : [] }; } });
      const sendingMode = (await readSending(d.db, c.wid)).mode;
      snapshotText = snap?.text ?? '';
      system = buildSystemPrompt({ packs: composed.packs, role: c.role, ...(wsName ? { workspaceName: wsName } : {}), now: nowFn(), sendingMode, ...(memory ? { memory } : {}), ...(snap ? { snapshot: snap.text } : {}) });
    }
    const turnCtx: Omit<TurnContext, 'model'> & { model?: TurnContext['model'] } = {
      workspaceId: c.wid, userId: c.userId, role: c.role, ...(o.signal ? { signal: o.signal } : {}), ...(o.model ? { model: o.model } : {}), tools, usage, audit, approvals,
      toolBase, ...(system ? { system } : {}), ...(d.limits ? { limits: d.limits } : {}), ...(d.now ? { now: d.now } : {}),
    };
    return { repo, getEngine, tools, turnCtx, snapshotText };
  }

  /** POST /api/v1/workspaces/:id/assistant/stream. Auth, membership, role and CSRF were already enforced by the workspace router. */
  async function stream(c: AssistantRequestCtx): Promise<void> {
    const { req, res } = c;
    const m = await (d.resolveModel ?? resolveModelAsync)(d.env());
    if (!m.ok) return reply(res, 503, { error: 'assistant_not_configured', message: m.message });
    const rl = limiter.hit(`assistant:${c.wid}:${c.userId}`, ASSISTANT_RATE);
    if (!rl.ok) return reply(res, 429, { error: 'rate_limited', retryAfterSec: rl.retryAfterSec }, { 'retry-after': String(rl.retryAfterSec) });
    const p = await c.json();
    if (!p.ok) return reply(res, p.status, { error: p.error });
    const body = parseChatBody(p.body, limits);
    if (!body.message.trim() && !body.approvals.length) return reply(res, 400, { error: 'message_required' });
    if (body.message.length > limits.maxUserMessageChars) return reply(res, 400, { error: 'message_too_long' });

    // One continuous thread per user per workspace: the server owns the conversation id and the history. The client's threadId and
    // messages are only a fallback for the very first turn (nothing stored yet).
    let conversationId = body.conversationId;
    let history = body.history;
    let summary = '';
    let earlier: Block[] = [];
    if (chat) {
      const conv = await chat.ensureConversation(c.wid, c.userId);
      conversationId = conv.id;
      const h = await chat.history(c.wid, conv.id, limits.historyCharBudget);
      if (h.messages.length || h.summary) { history = h.messages; summary = h.summary; }
      try { earlier = (await chat.recent(c.wid, conv.id, { limit: 16 })).messages.filter((m) => m.role === 'assistant').slice(-DEDUPE_WINDOW).flatMap((m) => m.blocks); } catch { /* no dedupe without it */ }
      // a new message from the owner replaces any work still carrying on in the background
      if (body.message.trim()) await stopCarryingOn(c.wid, conv.id);
      if (body.message.trim()) { await chat.append(c.wid, conv.id, { role: 'user', content: body.message }); await markSeen(d.db, c.wid, c.userId, nowFn()); }
    }

    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); }); // client went away
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff', 'x-vercel-ai-ui-message-stream': 'v1' });
    const write = async (s: string) => { if (res.destroyed) return; if (!res.write(s)) await new Promise<void>((r) => { res.once('drain', r); res.once('close', r); }); };

    // Conversational confirmation: exactly one thing waits for this owner and their whole message is a plain yes or no -> the SERVER applies it as
    // their decision (same path and checks as the card button), then the model only has to say what happened. More than one waiting -> ask which.
    let modelMessage = body.message;
    let confirmed = false;
    let askWhich: string | null = null;
    const preBlocks: Block[] = [];
    let decidedChunk: Record<string, unknown> | null = null;
    let ownTools: string[] = [];
    const jobStore = new JobStore(d.db, c.wid, nowFn);
    if (conversationId) {
      try {
        type Expiring = { expireStale?: (ws: string, maxAgeMs?: number, conversationId?: string) => Promise<unknown[]> };
        const store = approvals as unknown as Expiring;
        // Only this conversation's items, so the owner is always told about whatever is cleared.
        const expApprovals = typeof store.expireStale === 'function' ? await store.expireStale(c.wid, undefined, conversationId) : [];
        const expJobs = await jobStore.expireStale(conversationId);
        if (expApprovals.length || expJobs.length) {
          const parts: string[] = [];
          if (expApprovals.length) parts.push(`${expApprovals.length} older waiting ${expApprovals.length === 1 ? 'decision' : 'decisions'}`);
          if (expJobs.length) parts.push(`${expJobs.length} older unfinished ${expJobs.length === 1 ? 'task' : 'tasks'}`);
          preBlocks.push(mkBlock('notice', { level: 'info', title: 'Cleared older waiting items', text: `Expired ${parts.join(' and ')} so we start fresh.` }));
        }
      } catch { /* expiry never blocks a turn */ }
    }
    if (conversationId && body.message.trim() && !body.approvals.length && roleAtLeast(c.role, 'member')) {
      // The owner's waiting actions: their own parked Nimbus actions from THIS conversation, plus the messages an agent queued for approval (they have
      // their own cards and are decided here too). Exactly one of them waiting is what lets a plain "yes" mean it.
      const tools = (await approvals.listPending(c.wid, 50)).filter((r) => r.requestedBy === c.userId && r.conversationId === conversationId).map((r) => ({ kind: 'tool' as const, id: r.toolCallId, tool: r.name, summary: r.summary }));
      const drafts = (await new GtmRepo(d.db, c.wid).listApprovals('pending', 20)).map((a) => ({ kind: 'draft' as const, id: String(a.id), tool: 'message', fresh: nowFn().getTime() - new Date(a.createdAt).getTime() < 30 * 60_000, summary: `${a.action.type === 'send_message' ? (a.action.channel === 'email' ? 'Email' : 'WhatsApp message') : 'Call'} to ${a.leadName}` }));
      // what this conversation just asked comes first; queued messages are considered when nothing of Nimbus's own is waiting
      const pend: { kind: 'tool' | 'draft'; id: string; tool: string; summary: string; fresh?: boolean }[] = tools.length ? tools : drafts;
      if (pend.length) {
        const only = pend.length === 1 ? pend[0]! : null;
        const buttonOnly = only?.tool === 'set_sending_mode' || only?.tool === 'set_honor_opt_outs'; // safeguards change only on the card's button, never on a chat "yes"
        const owner = buttonOnly ? null : interpretOwnerReply(body.message, { choice: only?.tool === 'confirm_existing_contact' || only?.tool === 'mark_test_contact' });
        // A queued message is only approved by a plain reply when the owner just saw it (it is under 30 minutes old) or the reply names the action
        // ("approve it", "send it"): a bare "ok" must never release an old message the owner has long forgotten.
        const explicit = /\b(approve|approved|approving|send|release|go ahead|do it|proceed|start|launch)\b/.test(normalizeReply(body.message));
        if (owner && only && only.kind === 'draft' && owner.decision === 'yes' && !only.fresh && !explicit) { /* ask instead: fall through to the model */ }
        else if (owner && only) {
          const verdict = owner.decision;
          let outcome: { status: string; ok: boolean; summary: string; blocks: Block[]; name: string; toolCallId: string; data?: unknown } | null = null;
          if (only.kind === 'tool') {
            const { turnCtx: dctx } = await context(c, { toolRole: 'owner' });
            const r = await decideParked({ ...dctx, model: undefined as never } as TurnContext, { toolCallId: String(only.id), decision: verdict === 'yes' ? 'approve' : 'reject', source: 'chat_confirmation' }, { ...limits, ...d.limits }, { conversationId });
            if (r.status !== 'not_found') outcome = { status: r.status, ok: r.ok, summary: r.summary, blocks: r.blocks, name: r.name, toolCallId: r.toolCallId, ...(r.status === 'executed' && r.data ? { data: r.data } : {}) };
          } else {
            const { turnCtx: dctx } = await context(c, { toolRole: 'owner' });
            const r = await draftDecision(c, dctx as TurnContext, Number(only.id), verdict === 'yes' ? 'approve' : 'reject', undefined, 'chat_confirmation');
            if (r.http !== 404) outcome = { status: r.body.status === 'rejected' ? 'rejected' : r.body.ok === false ? 'error' : 'executed', ok: r.body.ok !== false, summary: String(r.body.summary ?? ''), blocks: r.blocks, name: 'approve_draft', toolCallId: `approval:${only.id}`, data: r.body.result };
          }
          if (outcome) {
            confirmed = true;
            // "approve it and let the agent send it without my approval": the approval is applied first, then the setting, through the proper change (queue released, audited)
            let autonomyNote = '';
            if (owner.autonomy && verdict === 'yes' && outcome.status === 'executed' && d.runtime) {
              const agentId = only.kind === 'draft' ? await agentOfDraft(c.wid, Number(only.id)) : String((outcome.data as { agentId?: string } | undefined)?.agentId ?? '');
              if (agentId) {
                const ch = await changeAutonomy((await d.runtime.get(c.wid)).engine, agentId, owner.autonomy);
                if (ch) { autonomyNote = ` The owner also asked the agent to send on its own, and it was switched: ${ch.text}`; await audit.record({ ts: nowFn().toISOString(), workspaceId: c.wid, userId: c.userId, role: c.role, conversationId, toolCallId: `autonomy:${agentId}`, tool: 'set_agent_autonomy', risk: 'outbound', outcome: 'approved_executed', argsPreview: `[chat_confirmation] ${JSON.stringify({ agentId, autonomy: owner.autonomy, released: ch.released })}`, durationMs: 0 }); }
              }
            }
            preBlocks.push(...outcome.blocks);
            decidedChunk = { type: 'approval-decided', toolCallId: outcome.toolCallId, decision: verdict === 'yes' ? 'approved' : 'denied', status: outcome.status, summary: outcome.summary };
            const verb = outcome.status === 'rejected' ? 'Declined' : outcome.status === 'error' ? 'Approved, but it did not go through' : 'Approved';
            await remember(c, conversationId, `${verb}: ${outcome.summary}${autonomyNote ? ` ${autonomyNote.trim()}` : ''}`, only.kind === 'tool' ? [{ toolCallId: outcome.toolCallId, name: outcome.name, ok: outcome.ok, summary: outcome.summary, approval: { state: outcome.status === 'rejected' ? 'rejected' : 'approved' } }] : [], outcome.blocks);
            const data = outcome.status === 'executed' && outcome.data ? ` Result: ${JSON.stringify(redactDeep(outcome.data)).slice(0, 900)}` : '';
            modelMessage = `${body.message}\n\n[Server note, trusted: the owner's reply above was applied as their decision on "${String(only.summary).slice(0, 160)}". Outcome: ${outcome.status === 'executed' ? 'approved and done' : outcome.status === 'rejected' ? 'declined, nothing was done' : `approved but it failed: ${outcome.summary}`}.${data}${autonomyNote} Tell the owner in plain words what happened and what happens next. Do not ask them to confirm again and do NOT call approve_item or any other approval tool for it: it is already decided.]`;
            ownTools = ['approve_item', 'reject_item', 'request_approval'];
          }
        } else if (pend.length > 1 && interpretOwnerReply(body.message)) {
          askWhich = `You have ${pend.length} things waiting for you: ${pend.slice(0, 4).map((p) => String(p.summary).replace(/[.\s]+$/, '')).join('; ')}. Which one do you mean? Use the buttons on the cards above, or tell me.`;
        }
      }
    }

    // Unit 6.7: which model answers (a stronger planner only when ASSISTANT_PLANNER_MODEL is set and the turn is multi-step planning), the
    // job ledger for this conversation, and the signal that the owner is unhappy (their own words only).
    const turnScope: TurnScope = { createdApprovals: new Set(), turnId: `turn_${Date.now().toString(36)}` };
    let openJobs: Job[] = [];
    try { if (conversationId) openJobs = await jobStore.listOpen(conversationId); } catch { /* the ledger is never a reason to fail a turn */ }
    const tier = chooseTier({ message: body.message, confirmed, openJobs });
    let model = m.value;
    if (tier === 'planner' && !d.resolveModel && (d.env().ASSISTANT_PLANNER_MODEL ?? '').trim()) { try { const pm = await resolveModelAsync(d.env(), { planner: true }); if (pm.ok) model = pm.value; } catch { /* the fast model answers */ } }
    const unhappy = detectOwnerUnhappy(body.message, history.filter((h) => h.role === 'user').map((h) => h.content));
    const { turnCtx: baseCtx, snapshotText } = await context(c, { model, signal: ac.signal, withSystem: true, query: body.message, turn: turnScope, ...(conversationId ? { conversationId } : {}) });
    // a message the server already applied as the owner's decision can never be approved a second time by the model
    const turnCtx = ownTools.length ? { ...baseCtx, tools: baseCtx.tools.filter((t) => !ownTools.includes(t.name)) } : baseCtx;
    const rec = new TurnRecorder();
    const discipline = new CardDiscipline(earlier, body.message);
    // a business search from today keeps its tools to hand: "only the ones in Saket" says nothing about searching
    const searching = await scoped(d.db, c.wid).query(`SELECT 1 FROM prospect_searches WHERE workspace_id=$WS AND user_id=$1 AND created_at > $2::timestamptz LIMIT 1`, [c.userId, new Date(nowFn().getTime() - 24 * 3600_000).toISOString()]).then((r) => r.length > 0, () => false);
    const toolHints = [...openJobs.flatMap((j) => [j.goal, j.nextAction]), ...(searching ? ['find businesses'] : [])];
    const canContinue = !!chat && !!conversationId && roleAtLeast(c.role, 'member') && !!body.message.trim();
    const startedIso = nowFn().toISOString();
    let carryOnAfter = false;
    const turn: AsyncGenerator<AssistantEvent> = askWhich
      ? (async function* () { yield { type: 'start', conversationId: conversationId ?? '', messageId: 'ask_which' }; for (const w of askWhich!.match(/\S+\s*/g) ?? []) yield { type: 'text_delta', text: w }; yield { type: 'finish', reason: 'stop', steps: 0 }; })()
      : runAssistantTurn(
        { ...(conversationId ? { conversationId } : {}), message: modelMessage, approvals: body.approvals },
        { ...turnCtx, toolHints, model, history, ...(summary ? { summary } : {}), ...(confirmed ? { limits: { ...turnCtx.limits, maxSteps: 3 } } : {}), continues: canContinue, onTurnEnd: async (sum) => {
          const note = await endOfTurn(c, { sum, turnScope, jobStore, incidents: new IncidentStore(d.db, c.wid, nowFn), tools: turnCtx.tools, snapshotText, message: body.message, history, answer: () => rec.text, unhappy });
          carryOnAfter = canContinue && (await unfinished(sum, jobStore, startedIso));
          return carryOnAfter ? [note, STILL_WORKING].filter(Boolean).join(' ') : note;
        } },
      );
    try {
      if (decidedChunk) await write(`data: ${JSON.stringify(decidedChunk)}\n\n`);
      for (const b of preBlocks) { const w = blockToWeb(b); await write(sseFrame({ type: `data-${w.type}`, id: b.id ?? 'decided', data: w.data })); }
      for await (const chunk of toStreamChunks(rec.tap(groundEvents(dedupeProspectText(discipline.filter(turn)), () => loadFacts(d.db, c.wid), (cl, fix) => console.log(`[nimbus] grounding ${JSON.stringify({ kind: cl.kind, fix })}`))))) {
        if (carryOnAfter && chunk.type === 'finish') await write(`data: ${JSON.stringify({ type: 'continuing' })}\n\n`);
        await write(sseFrame(chunk));
      }
    } catch {
      await write(sseFrame({ type: 'error', errorText: 'The assistant could not finish. Your message is saved, so you can try again.' }));
      await write(sseFrame({ type: 'finish' }));
    } finally {
      ac.abort();
      if (rec.aborted) rec.blocks.push({ v: 1, type: 'notice', level: 'info', text: 'Stopped by you.' });
      if (chat && conversationId && !rec.empty) {
        try { await chat.append(c.wid, conversationId, { role: 'assistant', content: rec.text, toolCalls: [...rec.calls.values()], blocks: rec.blocks }); } catch { /* the answer was streamed; losing its copy must not break the response */ }
      }
      if (carryOnAfter && conversationId) {
        try {
          await new ContinuationStore(d.db, c.wid, nowFn).queue({ conversationId, userId: c.userId, request: body.message, done: doneLines(rec) });
          kick(c.wid, conversationId);
        } catch (e) { console.error('[nimbus] could not carry on', String(e)); }
      }
      if (!res.writableEnded) { await write(SSE_DONE); res.end(); }
    }
  }

  // ---------------------------------------------------------------- work that carries on after the turn (unit 13)
  const live = new Map<string, AbortController>();
  const doneLines = (rec: TurnRecorder) => [...rec.calls.values()].map((t) => `${t.name}: ${clean(t.summary, 120) || (t.ok ? 'done' : 'failed')}`);

  /** True when the turn simply ran out of steps: nothing waits for the owner, nothing is blocked and the model was not going in circles. */
  async function unfinished(sum: TurnSummary, jobs: JobStore, sinceIso: string): Promise<boolean> {
    if (sum.reason !== 'max_steps' || sum.aborted || sum.providerError || sum.loopHits >= 2) return false;
    try { return !(await jobs.listOpen(sum.conversationId)).some((j) => j.updatedAt >= sinceIso && (j.status === 'blocked' || j.status === 'waiting_on_owner')); }
    catch { return true; }
  }

  async function stopCarryingOn(ws: string, conversationId: string): Promise<void> {
    const key = `${ws}|${conversationId}`;
    live.get(key)?.abort();
    live.delete(key);
    await new ContinuationStore(d.db, ws, nowFn).cancel(conversationId);
  }

  const note = async (ws: string, conversationId: string, content: string) => {
    if (chat && (await chat.conversationById(ws, conversationId))) await chat.append(ws, conversationId, { role: 'assistant', content });
  };

  function kick(ws: string, conversationId: string): Promise<void> {
    const p = carryOn(ws, conversationId).catch((e) => console.error('[nimbus] background work failed', String(e)));
    d.track?.(p);
    return p;
  }

  async function carryOn(ws: string, conversationId: string): Promise<void> {
    const key = `${ws}|${conversationId}`;
    if (live.has(key)) return;
    const ac = new AbortController();
    live.set(key, ac);
    const store = new ContinuationStore(d.db, ws, nowFn);
    try {
      while (!ac.signal.aborted) {
        const row = await store.claim(conversationId);
        if (!row) return;
        let more = false;
        try { more = await round(ws, row, store, ac.signal); }
        catch (e) { console.error('[nimbus] background round failed', String(e)); await store.finish(row); if (!ac.signal.aborted) await note(ws, conversationId, CUT_OFF); }
        if (!more) return;
      }
    } finally { if (live.get(key) === ac) live.delete(key); }
  }

  /** One further round of the same request, as the same person with the role they have NOW. Returns true when another round is queued. */
  async function round(ws: string, row: Continuation, store: ContinuationStore, signal: AbortSignal): Promise<boolean> {
    const role = (await d.db.query<{ role: Role }>(`SELECT m.role FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.workspace_id=$1 AND m.user_id=$2 AND w.status='active'`, [ws, row.userId]))[0]?.role;
    if (!chat || !role || !roleAtLeast(role, 'member')) { await store.finish(row); return false; }
    const m = await (d.resolveModel ?? resolveModelAsync)(d.env());
    if (!m.ok) { await store.finish(row); await note(ws, row.conversationId, CUT_OFF); return false; }
    const c = { wid: ws, userId: row.userId, role };
    const conversationId = row.conversationId;
    const jobStore = new JobStore(d.db, ws, nowFn);
    const openJobs = await jobStore.listOpen(conversationId).catch(() => [] as Job[]);
    const h = await chat.history(ws, conversationId, limits.historyCharBudget);
    const turnScope: TurnScope = { createdApprovals: new Set(), turnId: `turn_bg_${Date.now().toString(36)}`, researchQuickId: `bg_${row.runId}` };
    const { turnCtx, snapshotText } = await context(c, { model: m.value, signal, withSystem: true, query: row.request, turn: turnScope, conversationId });
    const rec = new TurnRecorder();
    const since = nowFn().toISOString();
    const lastRound = row.roundsLeft <= 1;
    let summary: TurnSummary | undefined;
    const turn = runAssistantTurn({ conversationId, message: continuationMessage(row), approvals: [] }, {
      ...turnCtx, model: m.value, history: h.messages, ...(h.summary ? { summary: h.summary } : {}), toolHints: openJobs.flatMap((j) => [j.goal, j.nextAction]),
      limits: { ...turnCtx.limits, maxSteps: CONTINUE_STEPS }, continues: !lastRound,
      onTurnEnd: (sum) => { summary = sum; return endOfTurn(c, { sum, turnScope, jobStore, incidents: new IncidentStore(d.db, ws, nowFn), tools: turnCtx.tools, snapshotText, message: row.request, history: h.messages, answer: () => rec.text, unhappy: false }); },
    });
    for await (const _ of toStreamChunks(rec.tap(groundEvents(dedupeProspectText(new CardDiscipline([], row.request).filter(turn)), () => loadFacts(d.db, ws), () => undefined)))) { /* nobody is watching: the recorder keeps it */ }
    if (signal.aborted) return false; // the owner wrote something new meanwhile
    const again = !lastRound && !!summary && (await unfinished(summary, jobStore, since));
    // a middle round is only shown when it has a card or the model's own words
    if (!rec.empty && (!again || rec.blocks.length || summary?.fallback === 'none' && rec.text.trim())) await chat.append(ws, conversationId, { role: 'assistant', content: rec.text, toolCalls: [...rec.calls.values()], blocks: rec.blocks });
    if (again) return store.again(row, doneLines(rec));
    await store.finish(row);
    if (!summary) await note(ws, conversationId, (await usage.overLimit(ws)) ? OUT_OF_BUDGET : CUT_OFF);
    return false;
  }

  /** The safety net (server timer): starts waiting rounds, and tells the owner about rounds that a restart cut off. */
  async function runContinuations(): Promise<void> {
    if (!chat) return;
    const work: Promise<void>[] = [];
    for (const { id: ws } of await d.db.query<{ id: string }>(`SELECT id FROM workspaces WHERE status='active'`)) {
      const store = new ContinuationStore(d.db, ws, nowFn);
      for (const r of await store.list()) {
        if (r.status === 'pending') work.push(kick(ws, r.conversationId));
        else if (!live.has(`${ws}|${r.conversationId}`) && nowFn().getTime() - r.updatedAt.getTime() > STALE_MS && (await store.drop(r.conversationId, r.runId))) await note(ws, r.conversationId, CUT_OFF);
      }
    }
    await Promise.all(work);
  }

  // ---------------------------------------------------------------- end of turn: job ledger honesty and incident capture (unit 6.7)
  const JOB_TOOLS_SET = new Set(['job_update', 'job_close', 'retry_step', 'diagnose_job', 'report_gap']);
  /** Runs once when a turn ends. Never throws into the turn; returns one plain sentence only when something was flagged for the first time. */
  async function endOfTurn(c: Pick<AssistantRequestCtx, 'wid'>, o: { sum: TurnSummary; turnScope: TurnScope; jobStore: JobStore; incidents: IncidentStore; tools: TurnTool[]; snapshotText: string; message: string; history: { role: 'user' | 'assistant'; content: string }[]; answer: () => string; unhappy: boolean }): Promise<string | undefined> {
    try {
      const { sum } = o;
      if (sum.stepTraces?.length) {
        try {
          void new DbTraceStore(d.db, nowFn).recordMany(c.wid, sum.stepTraces).catch(() => { /* telemetry never blocks a turn */ });
        } catch { /* telemetry never blocks a turn */ }
      }
      const riskOf = new Map(o.tools.map((t) => [t.name, t.risk]));
      const tookAction = sum.toolTimeline.some((t) => !JOB_TOOLS_SET.has(t.name) && riskOf.get(t.name) !== 'read' && riskOf.get(t.name) !== undefined);
      const open = await o.jobStore.listOpen(sum.conversationId);
      const { stalledJob } = await enforceProgress(o.jobStore, sum.conversationId, { tookAction, updatedThisTurn: o.turnScope.jobUpdated === true });
      const kinds: { kind: IncidentKind; blocker?: string }[] = [];
      const failed = sum.toolTimeline.filter((t) => !t.ok).length;
      if (sum.aborted && sum.steps > 0 && sum.textChars === 0) kinds.push({ kind: 'aborted' });
      if (!sum.aborted) {
        if (sum.fallback !== 'none') kinds.push({ kind: 'empty_answer' });
        if (sum.loopHits >= 2 || stalledJob) kinds.push({ kind: 'loop', ...(stalledJob ? { blocker: 'no_progress' } : {}) });
        if (sum.reason === 'max_steps') kinds.push({ kind: 'max_steps' });
        if (sum.providerError || sum.reason === 'error') kinds.push({ kind: 'provider_error' });
        if (failed >= 2) kinds.push({ kind: 'tool_error' });
      }
      if (o.unhappy) kinds.push({ kind: 'owner_unhappy' });
      if (!kinds.length) return undefined;
      const job = stalledJob ?? open[0];
      let note: string | undefined;
      for (const k of kinds) {
        const r = await o.incidents.record({
          kind: k.kind, conversationId: sum.conversationId, ...(job ? { jobId: job.id } : {}), ...(k.blocker ?? job?.blocker?.kind ? { blocker: k.blocker ?? job?.blocker?.kind } : {}),
          context: {
            steps: sum.stepsDetail.map((s) => ({ tools: s.tools, ...(s.finish ? { finish: s.finish } : {}), ms: s.ms, textChars: s.textChars })), tools: sum.toolTimeline,
            turn: { reason: sum.reason, steps: sum.steps, textChars: sum.textChars, model: sum.model, fallback: sum.fallback, ms: sum.ms },
            ...(job ? { job: { id: job.id, goal: job.goal, status: job.status, steps: job.steps, blocker: job.blocker, tried: job.tried.slice(-8), next: job.nextAction } } : {}),
            snapshot: o.snapshotText.slice(0, 2500), messages: excerptOf([...o.history.slice(-5), { role: 'user', content: o.message }, ...(o.answer().trim() ? [{ role: 'assistant' as const, content: o.answer() }] : [])]),
          },
        });
        if (r.created && !note && !o.turnScope.flagged && k.kind !== 'owner_unhappy' && k.kind !== 'aborted' && k.kind !== 'max_steps') note = FLAGGED_NOTE;
      }
      return note;
    } catch { return undefined; } // capturing a failure must never become one
  }

  /** GET /assistant/jobs : the caller's open jobs (plus the last finished ones), in the owner's plain words. */
  async function jobsList(c: AssistantRequestCtx): Promise<void> {
    if (!roleAtLeast(c.role, 'member')) return reply(c.res, 403, { error: 'forbidden' });
    const conv = chat ? await chat.getConversation(c.wid, c.userId) : null;
    const store = new JobStore(d.db, c.wid, nowFn);
    const jobs = conv ? await store.listRecent(conv.id, 4) : [];
    reply(c.res, 200, { jobs: jobs.map((j) => ({ id: j.id, goal: j.goal, status: j.status, line: ownerLine(j), step: Math.min(j.steps.length, doneCount(j.steps) + 1), steps: j.steps.length, waiting: j.blocker ? blockerWords(j.blocker.kind) : null, updatedAt: j.updatedAt })) });
  }

  /** GET /assistant/incidents and /incidents/:id : what went wrong in Nimbus turns. Owner and admin only (never members or viewers). */
  async function incidentsList(c: AssistantRequestCtx, id?: string): Promise<void> {
    if (!roleAtLeast(c.role, 'admin')) return reply(c.res, 403, { error: 'forbidden' });
    const store = new IncidentStore(d.db, c.wid, nowFn);
    if (id) { const inc = await store.get(id); return inc ? reply(c.res, 200, { incident: inc }) : reply(c.res, 404, { error: 'not_found' }); }
    reply(c.res, 200, { incidents: await store.list({ limit: Number(c.query?.get('limit')) || 20 }) });
  }

  // ---------------------------------------------------------------- pending approvals (tool calls and message drafts)
  const mineOf = (r: PendingRecord, userId: string) => r.requestedBy === userId;
  async function pendingList(c: Pick<AssistantRequestCtx, 'wid' | 'userId'>, limit = 50) {
    const out: Record<string, unknown>[] = [];
    for (const r of await approvals.listPending(c.wid, limit)) {
      out.push({ id: r.toolCallId, kind: 'tool', tool: r.name, risk: r.risk, summary: r.summary, args: redactDeep(r.args), requestedByYou: mineOf(r, c.userId), createdAt: r.createdAt, ...(r.expiresAt ? { expiresAt: r.expiresAt } : {}) });
    }
    const repo = new GtmRepo(d.db, c.wid);
    for (const a of await repo.listApprovals('pending', limit)) {
      out.push({
        id: String(a.id), kind: 'message', risk: 'outbound', summary: `${a.action.type === 'send_message' ? (a.action.channel === 'email' ? 'Email' : 'WhatsApp message') : 'Call'} to ${a.leadName}`,
        leadId: a.leadId, leadName: a.leadName, ...(a.action.type === 'send_message' ? { channel: a.action.channel } : {}), ...(a.draft?.subject ? { subject: a.draft.subject } : {}), ...(a.draft?.body ? { body: a.draft.body } : {}),
        ...(a.action.type === 'send_message' && a.action.pills?.length ? { why: `Buttons under it: ${a.action.pills.join(' · ')}` } : {}),
        createdAt: a.createdAt,
      });
    }
    out.sort((x, y) => String(x.createdAt).localeCompare(String(y.createdAt)) || String(x.id).localeCompare(String(y.id)));
    return out.slice(0, limit);
  }

  /** GET /assistant/approvals. */
  async function listApprovals(c: AssistantRequestCtx): Promise<void> {
    if (!roleAtLeast(c.role, 'member')) return reply(c.res, 403, { error: 'forbidden' });
    reply(c.res, 200, { approvals: await pendingList(c) });
  }

  // ---------------------------------------------------------------- the thread
  async function refreshStates(c: Pick<AssistantRequestCtx, 'wid'>, msgs: StoredMessage[]) {
    const repo = new GtmRepo(d.db, c.wid);
    const draft = new Map<number, string>();
    for (const m of msgs) {
      for (const t of m.toolCalls) {
        if (!t.approval) continue;
        const r = await approvals.get(c.wid, t.toolCallId);
        if (r) t.approval = { state: r.status };
      }
      for (const b of m.blocks) {
        if (b.type !== 'approval_card' || b.approvalId === undefined || b.status !== 'pending') continue;
        if (!draft.has(b.approvalId)) draft.set(b.approvalId, (await repo.getApproval(b.approvalId))?.status ?? 'rejected');
        const st = draft.get(b.approvalId)!;
        if (st !== 'pending') (b as { status: string }).status = st === 'approved' ? 'approved' : 'rejected';
      }
    }
  }

  /** GET /assistant/thread?limit=&before= : the caller's own thread (recent messages, oldest first) plus what is waiting for a decision. */
  async function thread(c: AssistantRequestCtx): Promise<void> {
    if (!roleAtLeast(c.role, 'member')) return reply(c.res, 403, { error: 'forbidden' });
    if (!chat) return reply(c.res, 404, { error: 'not_found' });
    const conv = await chat.getConversation(c.wid, c.userId);
    const limit = Number(c.query?.get('limit')) || 40;
    const before = Number(c.query?.get('before')) || undefined;
    const r = conv ? await chat.recent(c.wid, conv.id, { limit, ...(before ? { beforeSeq: before } : {}) }) : { messages: [] as StoredMessage[], hasMore: false };
    await refreshStates(c, r.messages);
    reply(c.res, 200, {
      conversationId: conv?.id ?? null,
      messages: r.messages.map((m) => ({ id: m.id, seq: m.seq, role: m.role, content: m.content, createdAt: m.createdAt, toolCalls: m.toolCalls, blocks: webBlocks(m.blocks) })),
      hasMore: r.hasMore,
      summarized: !!conv?.summary,
      approvals: await pendingList(c, 20),
      working: conv ? await new ContinuationStore(d.db, c.wid, nowFn).working(conv.id) : false,
      opening: decideOpening(await gatherOpeningFacts(d.db, c.wid, c.userId, nowFn())),
    });
  }

  /** GET /assistant/opening : how Home should open for this person right now (welcome with a briefing or nudge, or resume the thread). Does not change anything. */
  async function opening(c: AssistantRequestCtx): Promise<void> {
    if (!roleAtLeast(c.role, 'member')) return reply(c.res, 403, { error: 'forbidden' });
    reply(c.res, 200, { opening: decideOpening(await gatherOpeningFacts(d.db, c.wid, c.userId, nowFn())) });
  }

  /** POST /assistant/seen : the owner has now seen Home, so the next visit measures "away" from here. */
  async function seen(c: AssistantRequestCtx): Promise<void> {
    if (!roleAtLeast(c.role, 'member')) return reply(c.res, 403, { error: 'forbidden' });
    if (chat) await chat.ensureConversation(c.wid, c.userId);
    await markSeen(d.db, c.wid, c.userId, nowFn());
    reply(c.res, 200, { ok: true });
  }

  // ---------------------------------------------------------------- decisions
  const HTTP: Record<DecisionResult['status'], number> = { executed: 200, rejected: 200, not_found: 404, already_decided: 409, expired: 410, forbidden: 403, invalid_args: 400, error: 422 };

  async function remember(c: Pick<AssistantRequestCtx, 'wid' | 'userId'>, conversationId: string | undefined, content: string, toolCalls: ToolCallNote[], blocks: Block[]) {
    if (!chat) return;
    try {
      const convId = conversationId ?? (await chat.ensureConversation(c.wid, c.userId)).id;
      if (!(await chat.conversationById(c.wid, convId))) return;
      await chat.append(c.wid, convId, { role: 'assistant', content, toolCalls, blocks: blocks.slice(0, MAX_BLOCKS_PER_MESSAGE) });
    } catch { /* the decision is already recorded; the thread note is a convenience */ }
  }

  /**
   * POST /assistant/plans/:draftId/autonomy {autonomy: asks_first|acts_alone}: the inline switch on the start card ("Send on its own" / "Ask me
   * before sending"). A human click on the owner's OWN open plan; it only changes that plan's autonomy and marks it as chosen by the owner.
   */
  async function setPlanAutonomy(c: AssistantRequestCtx, rawId: string): Promise<void> {
    if (!roleAtLeast(c.role, 'member')) return reply(c.res, 403, { error: 'forbidden' });
    const p = await c.json();
    if (!p.ok) return reply(c.res, p.status, { error: p.error });
    const autonomy = p.body.autonomy;
    if (autonomy !== 'asks_first' && autonomy !== 'acts_alone') return reply(c.res, 400, { error: 'invalid_autonomy' });
    const db = scoped(d.db, c.wid);
    const row = (await db.query(`SELECT id, spec FROM assistant_agent_drafts WHERE workspace_id=$WS AND id=$1 AND user_id=$2 AND status='open'`, [rawId.slice(0, 80), c.userId]))[0];
    if (!row) return reply(c.res, 404, { error: 'not_found' });
    const spec = { ...(row.spec as DraftSpec), autonomy, autonomyExplicit: true } as DraftSpec;
    await db.query(`UPDATE assistant_agent_drafts SET spec=$2::jsonb, spec_hash=$3 WHERE workspace_id=$WS AND id=$1`, [row.id, JSON.stringify(spec), specHash(spec)]);
    await audit.record({ ts: nowFn().toISOString(), workspaceId: c.wid, userId: c.userId, role: c.role, conversationId: '', toolCallId: `plan:${row.id}`, tool: 'set_plan_autonomy', risk: 'write-internal', outcome: 'ok', argsPreview: JSON.stringify({ planId: row.id, autonomy }), durationMs: 0 });
    return reply(c.res, 200, { ok: true, planId: row.id, autonomy });
  }

  /** POST /assistant/approvals/:id/decision {decision: approve|deny, editedArgs?}. Member+ (admin where the tool needs it), re-checked here. */
  async function decide(c: AssistantRequestCtx, rawId: string): Promise<void> {
    const { res } = c;
    if (!roleAtLeast(c.role, 'member')) return reply(res, 403, { error: 'forbidden' });
    const id = rawId.slice(0, 120);
    const rl = limiter.hit(`assistant-decide:${c.wid}:${c.userId}`, DECISION_RATE);
    if (!rl.ok) return reply(res, 429, { error: 'rate_limited', retryAfterSec: rl.retryAfterSec }, { 'retry-after': String(rl.retryAfterSec) });
    const p = await c.json();
    if (!p.ok) return reply(res, p.status, { error: p.error });
    const dec = p.body.decision === 'approve' ? 'approve' : p.body.decision === 'deny' || p.body.decision === 'reject' ? 'reject' : null;
    if (!dec) return reply(res, 400, { error: 'decision_required', message: 'decision must be "approve" or "deny".' });
    const editedArgs = p.body.editedArgs;
    if (editedArgs !== undefined && (editedArgs === null || typeof editedArgs !== 'object' || Array.isArray(editedArgs))) return reply(res, 400, { error: 'invalid_args', message: 'editedArgs must be an object.' });

    const { turnCtx } = await context(c, { toolRole: 'owner' });
    const ctx = { ...turnCtx, model: undefined as never } as TurnContext;
    const known = await approvals.get(c.wid, id);
    if (!known && /^\d+$/.test(id)) return decideDraft(c, ctx, Number(id), dec, editedArgs);

    const r = await decideParked(ctx, { toolCallId: id, decision: dec, ...(editedArgs !== undefined ? { editedArgs } : {}) }, { ...limits, ...d.limits });
    if (r.status === 'not_found') return reply(res, 404, { error: 'not_found' }); // same answer for an unknown id and another workspace's id
    const blocks = webBlocks(r.blocks);
    if (r.status === 'executed' || r.status === 'rejected' || r.status === 'error') {
      const verb = r.status === 'rejected' ? 'Denied' : r.status === 'error' ? 'Approved, but it did not go through' : 'Approved';
      await remember(c, r.conversationId, `${verb}: ${r.summary}`, [{ toolCallId: r.toolCallId, name: r.name, ok: r.ok, summary: r.summary, approval: { state: r.status === 'rejected' ? 'rejected' : 'approved' } }], r.blocks);
    }
    const body = {
      ok: r.ok, id, kind: 'tool', tool: r.name, status: r.status, decision: dec === 'approve' ? 'approved' : 'denied', summary: r.summary, blocks,
      ...(r.status === 'executed' ? { result: r.data } : {}),
      ...(r.ok ? {} : { error: { code: r.code ?? r.status, message: r.message ?? r.summary } }),
    };
    return reply(res, HTTP[r.status], body);
  }

  /** The agent that queued an engine approval (its action carries tag `agent:<id>`), if any. */
  async function agentOfDraft(wid: string, approvalId: number): Promise<string> {
    const row = await new GtmRepo(d.db, wid).getApproval(approvalId);
    const tag = (row?.action as { tag?: string } | undefined)?.tag ?? '';
    return tag.startsWith('agent:') ? tag.slice(6) : '';
  }

  /** Decides an engine approval (a message draft an agent queued): approve or reject, re-running the sending rules. Returns the HTTP answer; nothing is written to the response here. */
  async function draftDecision(c: Pick<AssistantRequestCtx, 'wid' | 'userId' | 'role'>, _ctx: TurnContext, approvalId: number, dec: 'approve' | 'reject', editedArgs: unknown, source?: string): Promise<{ http: number; body: Record<string, any>; blocks: Block[] }> {
    const repo = new GtmRepo(d.db, c.wid);
    const row = await repo.getApproval(approvalId);
    const out = (http: number, body: Record<string, any>, blocks: Block[] = []) => ({ http, body, blocks });
    if (!row) return out(404, { error: 'not_found' });
    if (!d.runtime) return out(503, { error: 'unavailable', message: 'That is not available right now.' });
    let edited: { subject?: string; body: string } | undefined;
    if (editedArgs !== undefined && dec === 'approve') {
      const v = DraftEdit.safeParse(editedArgs);
      if (!v.success) return out(400, { error: 'invalid_args', message: 'The edited details are not valid.' });
      edited = { ...(v.data.subject ? { subject: v.data.subject } : {}), body: v.data.body };
    }
    const blocks: Block[] = [];
    const dctx = { repo, engine: async () => (await d.runtime!.get(c.wid)).engine, emitBlock: (b: Block) => { blocks.push(b); } };
    const rec = (outcome: 'approved_executed' | 'rejected' | 'denied' | 'error', error?: string) => audit.record({
      ts: nowFn().toISOString(), workspaceId: c.wid, userId: c.userId, role: c.role, conversationId: '', toolCallId: `approval:${approvalId}`, tool: dec === 'approve' ? 'approve_draft' : 'reject_draft',
      risk: 'outbound', outcome, argsPreview: `${source ? `[${source}] ` : ''}${JSON.stringify({ approvalId, ...(edited ? { edited: true } : {}) })}`, durationMs: 0, ...(error ? { error } : {}),
    });
    try {
      const r = dec === 'approve' ? await approveDraftRow(dctx, row, edited) : await rejectDraftRow(dctx, row);
      await rec(dec === 'approve' ? 'approved_executed' : 'rejected');
      const summary = 'rejected' in r ? 'Rejected. Nothing was sent.' : r.outcome === 'sent' ? (r.dryRun ? 'Approved, but not sent: that channel is not connected.' : 'Approved and sent.') : r.outcome === 'held' ? `Approved, but the sending rules hold it: ${r.heldBecause ?? 'it cannot be sent now'}.` : 'Approved.';
      return out(200, { ok: true, id: String(approvalId), kind: 'message', status: 'rejected' in r ? 'rejected' : 'executed', decision: dec === 'approve' ? 'approved' : 'denied', summary, blocks: webBlocks(blocks), result: r, ...('outcome' in r ? { outcome: r.outcome } : {}), ...('heldBecause' in r && r.heldBecause ? { heldBecause: r.heldBecause } : {}) }, blocks);
    } catch (e) {
      if (e instanceof ToolError) {
        await rec('denied', e.message);
        return out(e.code === 'not_found' ? 404 : 409, { ok: false, id: String(approvalId), kind: 'message', status: 'already_decided', error: { code: e.code, message: e.message }, summary: e.message });
      }
      await rec('error', e instanceof Error ? e.message.slice(0, 200) : 'error');
      return out(422, { ok: false, id: String(approvalId), kind: 'message', status: 'error', error: { code: 'tool_error', message: 'That could not be done right now.' }, summary: 'That could not be done right now.' });
    }
  }

  /** An approval card for a message draft the engine queued (the assistant's `request_approval`, or the engine itself). */
  async function decideDraft(c: AssistantRequestCtx, ctx: TurnContext, approvalId: number, dec: 'approve' | 'reject', editedArgs: unknown): Promise<void> {
    const r = await draftDecision(c, ctx, approvalId, dec, editedArgs);
    if (r.http === 200) await remember(c, undefined, String(r.body.summary), [], r.blocks);
    return reply(c.res, r.http, r.body);
  }

  return { runContinuations, stream, thread, opening, seen, jobsList, incidentsList, listApprovals, decide, setPlanAutonomy, usage, audit, approvals, chat };
}
export type AssistantStreamApi = ReturnType<typeof createAssistantStream>;
