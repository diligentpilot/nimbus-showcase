import { randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import { scoped } from '../tenancy/scope.js';
import type { AuditRecord, AuditSink } from './audit.js';
import type { Block } from './blocks.js';
import type { ApprovalStore, ClaimResult, PendingApproval, PendingRecord, ApprovalStatus } from './engine/tools.js';
import { tokens } from './memory.js';
import { redactSecrets, sanitizeUntrusted } from './safety.js';
import { extractiveSummary, foldCount, type FoldMsg } from './thread.js';
import type { ApprovalGuardLike } from './tools/registry.js';
import { costUsd, DEFAULT_PRICES, type UsageLimits, type UsageMeter, type UsageTotals } from './usage.js';

// Database-backed implementations of the stores the turn engine and the routes use (unit 4.3). Same interfaces as the in-memory versions
// (which stay for unit tests). Every statement goes through a ScopedDb ($WS), so nothing here can read or write another workspace.

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : '');
const json = (v: unknown) => JSON.stringify(v ?? null);
const DAY_MS = 24 * 3600_000;

// ------------------------------------------------------------------------------------------------------------------ approvals
export class DbApprovalStore implements ApprovalStore {
  constructor(private db: Db, private now: () => Date = () => new Date(), private ttlMs = DAY_MS) {}
  private s = (ws: string) => scoped(this.db, ws);

  async park(p: PendingApproval): Promise<void> {
    const created = new Date(p.createdAt);
    const expires = p.expiresAt ?? new Date(created.getTime() + this.ttlMs).toISOString();
    await this.s(p.workspaceId).query(
      `INSERT INTO assistant_pending (workspace_id, id, conversation_id, user_id, tool, args, summary, risk, status, created_at, expires_at)
       VALUES ($WS, $1, $2, $3, $4, $5::jsonb, $6, $7, 'pending', $8::timestamptz, $9::timestamptz)
       ON CONFLICT (workspace_id, id) DO UPDATE SET conversation_id = EXCLUDED.conversation_id, user_id = EXCLUDED.user_id, tool = EXCLUDED.tool, args = EXCLUDED.args,
         summary = EXCLUDED.summary, risk = EXCLUDED.risk, status = 'pending', created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at, decided_by = NULL, decided_at = NULL
         WHERE assistant_pending.status <> 'pending'`,
      [p.toolCallId, p.conversationId, p.requestedBy, p.name, json(p.args), p.summary, p.risk, p.createdAt, expires],
    );
  }

  private map(r: any): PendingRecord {
    return {
      workspaceId: r.workspace_id, conversationId: r.conversation_id, requestedBy: r.user_id, toolCallId: r.id, name: r.tool, risk: r.risk, args: r.args, summary: r.summary,
      createdAt: iso(r.created_at), expiresAt: iso(r.expires_at), status: r.status as ApprovalStatus,
      ...(r.decided_by ? { decidedBy: r.decided_by } : {}), ...(r.decided_at ? { decidedAt: iso(r.decided_at) } : {}),
    };
  }

  async claim(ws: string, id: string, o: { decision: 'approved' | 'rejected'; by: string; conversationId?: string }): Promise<ClaimResult> {
    const db = this.s(ws);
    const at = this.now().toISOString();
    const params: unknown[] = [o.decision, o.by, at, id];
    if (o.conversationId !== undefined) params.push(o.conversationId);
    const r = await db.query(
      `UPDATE assistant_pending SET status = $1, decided_by = $2, decided_at = $3::timestamptz
       WHERE workspace_id = $WS AND id = $4 AND status = 'pending' AND expires_at > $3::timestamptz${o.conversationId !== undefined ? ' AND conversation_id = $5' : ''} RETURNING *`,
      params,
    );
    if (r[0]) return { ok: true, pending: this.map(r[0]) };
    const row = (await db.query(`SELECT * FROM assistant_pending WHERE workspace_id = $WS AND id = $1`, [id]))[0];
    if (!row || (o.conversationId !== undefined && row.conversation_id !== o.conversationId)) return { ok: false, reason: 'not_found' };
    if (row.status === 'expired' || (row.status === 'pending' && new Date(row.expires_at).getTime() <= this.now().getTime())) {
      await db.query(`UPDATE assistant_pending SET status = 'expired' WHERE workspace_id = $WS AND id = $1 AND status = 'pending'`, [id]);
      return { ok: false, reason: 'expired' };
    }
    return { ok: false, reason: 'already_decided' };
  }

  async get(ws: string, id: string): Promise<PendingRecord | undefined> {
    const r = (await this.s(ws).query(`SELECT * FROM assistant_pending WHERE workspace_id = $WS AND id = $1`, [id]))[0];
    return r ? this.map(r) : undefined;
  }

  async listPending(ws: string, limit = 50): Promise<PendingRecord[]> {
    const rows = await this.s(ws).query(
      `SELECT * FROM assistant_pending WHERE workspace_id = $WS AND status = 'pending' AND expires_at > $1::timestamptz ORDER BY created_at, id LIMIT $2`,
      [this.now().toISOString(), Math.min(Math.max(limit, 1), 200)],
    );
    return rows.map((r) => this.map(r));
  }

  async list(ws: string, conversationId: string): Promise<PendingApproval[]> {
    return (await this.listPending(ws, 200)).filter((r) => r.conversationId === conversationId);
  }

  /** Expire pending approvals whose TTL passed or that are older than maxAgeMs (default 7 days). Returns newly expired records. */
  async expireStale(ws: string, maxAgeMs = 7 * DAY_MS, conversationId?: string): Promise<PendingRecord[]> {
    const now = this.now();
    const cutoff = new Date(now.getTime() - maxAgeMs).toISOString();
    const rows = await this.s(ws).query(
      `UPDATE assistant_pending SET status = 'expired'
       WHERE workspace_id = $WS AND status = 'pending' AND (expires_at <= $1::timestamptz OR created_at <= $2::timestamptz)
         AND ($3::text IS NULL OR conversation_id = $3)
       RETURNING *`,
      [now.toISOString(), cutoff, conversationId ?? null],
    );
    return rows.map((r) => this.map(r));
  }
}

// ------------------------------------------------------------------------------------------------------------------ audit
export class DbAuditSink implements AuditSink {
  constructor(private db: Db, private onError: (e: unknown) => void = (e) => console.error('assistant audit write failed', e instanceof Error ? e.message : 'unknown error')) {}

  async record(r: AuditRecord): Promise<void> {
    try {
      await scoped(this.db, r.workspaceId).query(
        `INSERT INTO assistant_audit (workspace_id, ts, user_id, role, conversation_id, tool_call_id, tool, risk, outcome, args_preview, duration_ms, error)
         VALUES ($WS, $1::timestamptz, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [r.ts, r.userId, r.role, r.conversationId, r.toolCallId, r.tool, r.risk, r.outcome, r.argsPreview, Math.round(r.durationMs), r.error ?? null],
      );
    } catch (e) { this.onError(e); } // a failing audit write must not break (or half-undo) a turn that already ran a tool
  }

  async list(ws: string, o: { limit?: number; toolCallId?: string } = {}): Promise<AuditRecord[]> {
    const rows = await scoped(this.db, ws).query(
      `SELECT * FROM assistant_audit WHERE workspace_id = $WS${o.toolCallId ? ' AND tool_call_id = $2' : ''} ORDER BY id LIMIT $1`,
      o.toolCallId ? [Math.min(o.limit ?? 200, 1000), o.toolCallId] : [Math.min(o.limit ?? 200, 1000)],
    );
    return rows.map((r) => ({ ts: iso(r.ts), workspaceId: r.workspace_id, userId: r.user_id, role: r.role, conversationId: r.conversation_id, toolCallId: r.tool_call_id, tool: r.tool, risk: r.risk, outcome: r.outcome, argsPreview: r.args_preview, durationMs: Number(r.duration_ms), ...(r.error ? { error: r.error } : {}) }));
  }
}

// ------------------------------------------------------------------------------------------------------------------ usage
const zero = (): UsageTotals => ({ inputTokens: 0, outputTokens: 0, costUsd: 0, requests: 0 });
const totals = (r: any): UsageTotals => (r ? { inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens), costUsd: Number(r.cost_usd), requests: Number(r.requests) } : zero());

/** Daily usage per workspace in the database, so a restart does not reset the budget. Caps apply to each workspace separately. */
export class DbUsageMeter implements UsageMeter {
  constructor(private db: Db, private limits: UsageLimits | ((workspaceId: string) => UsageLimits | Promise<UsageLimits>) = {}, private now: () => Date = () => new Date(), private prices = DEFAULT_PRICES) {}
  private day = () => this.now().toISOString().slice(0, 10);

  async record(ws: string, model: string, i: number, o: number): Promise<UsageTotals> {
    const r = await scoped(this.db, ws).query(
      `INSERT INTO assistant_usage (workspace_id, day, input_tokens, output_tokens, cost_usd, requests) VALUES ($WS, $1::date, $2, $3, $4, 1)
       ON CONFLICT (workspace_id, day) DO UPDATE SET input_tokens = assistant_usage.input_tokens + EXCLUDED.input_tokens, output_tokens = assistant_usage.output_tokens + EXCLUDED.output_tokens,
         cost_usd = assistant_usage.cost_usd + EXCLUDED.cost_usd, requests = assistant_usage.requests + 1 RETURNING *`,
      [this.day(), Math.max(0, Math.round(i)), Math.max(0, Math.round(o)), costUsd(model, i, o, this.prices)],
    );
    return totals(r[0]);
  }

  async today(ws: string): Promise<UsageTotals> {
    return totals((await scoped(this.db, ws).query(`SELECT * FROM assistant_usage WHERE workspace_id = $WS AND day = $1::date`, [this.day()]))[0]);
  }

  async overLimit(ws: string): Promise<string | null> {
    const lim = typeof this.limits === 'function' ? await this.limits(ws) : this.limits;
    if (lim.dailyCostUsd === undefined && lim.dailyTokens === undefined) return null;
    const t = await this.today(ws);
    if (lim.dailyCostUsd !== undefined && t.costUsd >= lim.dailyCostUsd) return `daily AI cost cap of $${lim.dailyCostUsd} reached`;
    if (lim.dailyTokens !== undefined && t.inputTokens + t.outputTokens >= lim.dailyTokens) return `daily AI token cap of ${lim.dailyTokens} reached`;
    return null;
  }
}

// ------------------------------------------------------------------------------------------------------------------ self-approval guard
/** The "assistant cannot approve its own drafts" record, kept in the database (survives a restart). See ApprovalGuardLike in tools/registry.ts. */
export class DbApprovalGuard implements ApprovalGuardLike {
  constructor(private db: Db, private now: () => Date = () => new Date()) {}
  private s = (ws: string) => scoped(this.db, ws);

  async created(ws: string, id: number, info: { conversationId: string; turnId?: string; userId: string }): Promise<void> {
    await this.s(ws).query(
      `INSERT INTO assistant_created_approvals (workspace_id, approval_id, conversation_id, turn_id, user_id, created_at) VALUES ($WS, $1, $2, $3, $4, $5::timestamptz)
       ON CONFLICT (workspace_id, approval_id) DO NOTHING`,
      [id, info.conversationId, info.turnId ?? '', info.userId, this.now().toISOString()],
    );
  }
  async flag(ws: string, id: number): Promise<void> {
    await this.s(ws).query(`UPDATE assistant_created_approvals SET flagged = true WHERE workspace_id = $WS AND approval_id = $1`, [id]);
  }
  async consume(ws: string, id: number): Promise<boolean> {
    return (await this.s(ws).query(`UPDATE assistant_created_approvals SET flagged = false WHERE workspace_id = $WS AND approval_id = $1 AND flagged RETURNING approval_id`, [id])).length > 0;
  }
  async isFlagged(ws: string, id: number): Promise<boolean> {
    return (await this.s(ws).query(`SELECT 1 FROM assistant_created_approvals WHERE workspace_id = $WS AND approval_id = $1 AND flagged`, [id])).length > 0;
  }
  /** Was this engine approval row queued by the assistant (any turn)? */
  async wasCreatedByAssistant(ws: string, id: number): Promise<boolean> {
    return (await this.s(ws).query(`SELECT 1 FROM assistant_created_approvals WHERE workspace_id = $WS AND approval_id = $1`, [id])).length > 0;
  }
}

// ------------------------------------------------------------------------------------------------------------------ the thread
export interface ToolCallNote { toolCallId: string; name: string; risk?: string; ok?: boolean; summary?: string; approval?: { state: 'pending' | 'approved' | 'rejected' | 'expired' } }
export interface StoredMessage { id: string; seq: number; role: 'user' | 'assistant'; content: string; toolCalls: ToolCallNote[]; blocks: Block[]; createdAt: string }
export interface ConversationRow { id: string; userId: string; title: string; summary: string; summarizedThrough: number; createdAt: string; updatedAt: string }

const MAX_CONTENT = 20_000;
const mapMsg = (r: any): StoredMessage => ({ id: r.id, seq: Number(r.seq), role: r.role, content: r.content, toolCalls: Array.isArray(r.tool_calls) ? r.tool_calls : [], blocks: Array.isArray(r.blocks) ? r.blocks : [], createdAt: iso(r.created_at) });
const mapConv = (r: any): ConversationRow => ({ id: r.id, userId: r.user_id, title: r.title, summary: r.summary, summarizedThrough: Number(r.summarized_through), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) });

/** What the model sees of the past: the extractive summary of folded turns plus the live messages. */
const asModelText = (m: StoredMessage) => {
  if (m.content.trim()) return m.content;
  const notes = m.toolCalls.filter((t) => t.summary).map((t) => `${t.name}: ${t.summary}`).slice(0, 4);
  return notes.length ? `(${notes.join('; ')})` : '';
};

export class DbChatStore {
  constructor(private db: Db, private now: () => Date = () => new Date()) {}
  private s = (ws: string) => scoped(this.db, ws);

  async getConversation(ws: string, userId: string): Promise<ConversationRow | null> {
    const r = (await this.s(ws).query(`SELECT * FROM chat_conversations WHERE workspace_id = $WS AND user_id = $1`, [userId]))[0];
    return r ? mapConv(r) : null;
  }

  /** The one continuous thread of this user in this workspace (created on first use). */
  async ensureConversation(ws: string, userId: string): Promise<ConversationRow> {
    const at = this.now().toISOString();
    await this.s(ws).query(
      `INSERT INTO chat_conversations (workspace_id, id, user_id, created_at, updated_at) VALUES ($WS, $1, $2, $3::timestamptz, $3::timestamptz) ON CONFLICT (workspace_id, user_id) DO NOTHING`,
      [`conv_${randomUUID()}`, userId, at],
    );
    return (await this.getConversation(ws, userId))!;
  }

  async conversationById(ws: string, id: string): Promise<ConversationRow | null> {
    const r = (await this.s(ws).query(`SELECT * FROM chat_conversations WHERE workspace_id = $WS AND id = $1`, [id]))[0];
    return r ? mapConv(r) : null;
  }

  async append(ws: string, conversationId: string, m: { role: 'user' | 'assistant'; content: string; toolCalls?: ToolCallNote[]; blocks?: Block[] }): Promise<{ id: string; seq: number }> {
    const id = `msg_${randomUUID()}`;
    const at = this.now().toISOString();
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await this.s(ws).query(
          `INSERT INTO chat_messages (workspace_id, id, conversation_id, seq, role, content, tool_calls, blocks, created_at)
           SELECT $WS, $1, $2, coalesce(max(seq), 0) + 1, $3, $4, $5::jsonb, $6::jsonb, $7::timestamptz FROM chat_messages WHERE workspace_id = $WS AND conversation_id = $2 RETURNING seq`,
          [id, conversationId, m.role, m.content.slice(0, MAX_CONTENT), json(m.toolCalls ?? []), json(m.blocks ?? []), at],
        );
        await this.s(ws).query(`UPDATE chat_conversations SET updated_at = $2::timestamptz WHERE workspace_id = $WS AND id = $1`, [conversationId, at]);
        return { id, seq: Number(r[0].seq) };
      } catch (e) {
        if (attempt < 3 && /unique|duplicate|23505/i.test(e instanceof Error ? e.message : String(e))) continue; // two writers took the same seq: retry
        throw e;
      }
    }
  }

  /** Newest `limit` messages (optionally older than `beforeSeq`), returned oldest first. */
  async recent(ws: string, conversationId: string, o: { limit?: number; beforeSeq?: number } = {}): Promise<{ messages: StoredMessage[]; hasMore: boolean }> {
    const limit = Math.min(Math.max(o.limit ?? 40, 1), 100);
    const rows = await this.s(ws).query(
      `SELECT * FROM chat_messages WHERE workspace_id = $WS AND conversation_id = $1${o.beforeSeq ? ' AND seq < $3' : ''} ORDER BY seq DESC LIMIT $2`,
      o.beforeSeq ? [conversationId, limit + 1, o.beforeSeq] : [conversationId, limit + 1],
    );
    return { messages: rows.slice(0, limit).reverse().map(mapMsg), hasMore: rows.length > limit };
  }

  /**
   * History for the model. Folds the oldest live messages into the conversation summary when the live text exceeds `budget` characters,
   * then returns the summary and the live messages (newest turns that fit the budget).
   */
  async history(ws: string, conversationId: string, budget: number): Promise<{ summary: string; messages: { role: 'user' | 'assistant'; content: string }[] }> {
    const db = this.s(ws);
    const conv = await this.conversationById(ws, conversationId);
    if (!conv) return { summary: '', messages: [] };
    let live = (await db.query(`SELECT * FROM chat_messages WHERE workspace_id = $WS AND conversation_id = $1 AND seq > $2 ORDER BY seq LIMIT 2000`, [conversationId, conv.summarizedThrough])).map(mapMsg);
    let summary = conv.summary;
    const n = foldCount(live.map((m) => asModelText(m).length), budget);
    if (n > 0) {
      const folded = live.slice(0, n);
      const fold: FoldMsg[] = folded.map((m) => ({ role: m.role, content: asModelText(m), tools: m.toolCalls.map((t) => t.name) }));
      summary = extractiveSummary(conv.summary, fold);
      await db.query(`UPDATE chat_conversations SET summary = $1, summarized_through = $2, updated_at = updated_at WHERE workspace_id = $WS AND id = $3`, [summary, folded.at(-1)!.seq, conversationId]);
      live = live.slice(n);
    }
    const out: { role: 'user' | 'assistant'; content: string }[] = [];
    for (const m of live) { const c = asModelText(m); if (c) out.push({ role: m.role, content: c }); }
    return { summary, messages: out };
  }

  /**
   * Older messages that are no longer in the live window (already folded into the summary) and look relevant to `query`, best first, as
   * short one-line snippets. Deterministic keyword overlap; nothing when the query has no usable words. Snippets are data for the prompt.
   */
  async searchOlder(ws: string, conversationId: string, query: string, o: { limit?: number; scan?: number } = {}): Promise<string[]> {
    const q = tokens(query);
    if (!q.length) return [];
    const conv = await this.conversationById(ws, conversationId);
    if (!conv || conv.summarizedThrough <= 0) return [];
    const rows = (await this.s(ws).query(
      `SELECT * FROM chat_messages WHERE workspace_id = $WS AND conversation_id = $1 AND seq <= $2 ORDER BY seq DESC LIMIT $3`,
      [conversationId, conv.summarizedThrough, Math.min(Math.max(o.scan ?? 400, 1), 1000)],
    )).map(mapMsg);
    const scored = rows.map((m) => {
      const text = asModelText(m);
      const words = new Set(tokens(text));
      return { m, text, score: q.filter((t) => words.has(t)).length };
    }).filter((x) => x.score > 0 && x.text);
    scored.sort((a, b) => b.score - a.score || b.m.seq - a.m.seq);
    return scored.slice(0, Math.min(Math.max(o.limit ?? 3, 1), 10)).map(({ m, text }) =>
      `- ${m.role === 'user' ? 'Owner' : 'Nimbus'} (${m.createdAt.slice(0, 10)}): ${redactSecrets(sanitizeUntrusted(text)).replace(/\s+/g, ' ').trim().slice(0, 200)}`);
  }
}
