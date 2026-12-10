import { randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import { scoped } from '../tenancy/scope.js';

const RETENTION_DAYS = 30;
const DAY_MS = 24 * 3_600_000;

export interface ToolSizeInfo {
  descChars: number;
  resultChars?: number;
}

export interface TurnTraceInput {
  turnId: string;
  conversationId: string;
  stepNumber: number;
  modelName: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  systemPromptChars: number;
  toolSchemasChars: number;
  historyChars: number;
  toolResultsChars: number;
  memoryChars: number;
  wallMs: number;
  promptCached: boolean;
  toolNames: string[];
  toolSizes: Record<string, ToolSizeInfo>;
  retried: boolean;
}

export interface TurnTraceRow extends TurnTraceInput {
  id: string;
  workspaceId: string;
  createdAt: string;
}

export interface TraceReportSummary {
  totalSteps: number;
  totalTurns: number;
  stepLatencyMs: { p50: number; p95: number };
  turnLatencyMs: { p50: number; p95: number };
  tokensAvg: { input: number; output: number; cached: number };
  sectionCharsAvg: { systemPrompt: number; toolSchemas: number; history: number; toolResults: number; memory: number };
  turnsOver3StepsShare: number;
  topToolDescriptions: { name: string; chars: number }[];
  topToolResults: { name: string; maxChars: number; avgChars: number }[];
}

function pct(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

export function summarizeTraces(rows: TurnTraceRow[]): TraceReportSummary {
  const totalSteps = rows.length;
  const byTurn = new Map<string, { maxStep: number; wallMs: number }>();
  const stepMs: number[] = [];
  let inTok = 0, outTok = 0, cacheTok = 0;
  let sysC = 0, schC = 0, hisC = 0, resC = 0, memC = 0;
  const descMax = new Map<string, number>();
  const resStats = new Map<string, { sum: number; count: number; max: number }>();

  for (const r of rows) {
    stepMs.push(r.wallMs);
    inTok += r.inputTokens;
    outTok += r.outputTokens;
    cacheTok += r.cachedTokens;
    sysC += r.systemPromptChars;
    schC += r.toolSchemasChars;
    hisC += r.historyChars;
    resC += r.toolResultsChars;
    memC += r.memoryChars;

    const prev = byTurn.get(r.turnId);
    byTurn.set(r.turnId, {
      maxStep: Math.max(prev?.maxStep ?? 0, r.stepNumber),
      wallMs: (prev?.wallMs ?? 0) + r.wallMs,
    });

    for (const [name, sz] of Object.entries(r.toolSizes ?? {})) {
      if (sz.descChars > (descMax.get(name) ?? 0)) descMax.set(name, sz.descChars);
      if (typeof sz.resultChars === 'number' && sz.resultChars > 0) {
        const cur = resStats.get(name) ?? { sum: 0, count: 0, max: 0 };
        cur.sum += sz.resultChars;
        cur.count += 1;
        cur.max = Math.max(cur.max, sz.resultChars);
        resStats.set(name, cur);
      }
    }
  }

  stepMs.sort((a, b) => a - b);
  const turnMs = [...byTurn.values()].map((t) => t.wallMs).sort((a, b) => a - b);
  const totalTurns = byTurn.size;
  const over3 = [...byTurn.values()].filter((t) => t.maxStep > 3).length;
  const div = totalSteps || 1;

  return {
    totalSteps,
    totalTurns,
    stepLatencyMs: { p50: pct(stepMs, 0.5), p95: pct(stepMs, 0.95) },
    turnLatencyMs: { p50: pct(turnMs, 0.5), p95: pct(turnMs, 0.95) },
    tokensAvg: {
      input: Math.round(inTok / div),
      output: Math.round(outTok / div),
      cached: Math.round(cacheTok / div),
    },
    sectionCharsAvg: {
      systemPrompt: Math.round(sysC / div),
      toolSchemas: Math.round(schC / div),
      history: Math.round(hisC / div),
      toolResults: Math.round(resC / div),
      memory: Math.round(memC / div),
    },
    turnsOver3StepsShare: totalTurns ? Math.round((over3 / totalTurns) * 1000) / 1000 : 0,
    topToolDescriptions: [...descMax.entries()]
      .map(([name, chars]) => ({ name, chars }))
      .sort((a, b) => b.chars - a.chars)
      .slice(0, 10),
    topToolResults: [...resStats.entries()]
      .map(([name, s]) => ({ name, maxChars: s.max, avgChars: Math.round(s.sum / s.count) }))
      .sort((a, b) => b.maxChars - a.maxChars)
      .slice(0, 10),
  };
}

export class DbTraceStore {
  constructor(private db: Db, private now: () => Date = () => new Date()) {}
  private s = (ws: string) => scoped(this.db, ws);

  async record(ws: string, t: TurnTraceInput): Promise<void> {
    await this.recordMany(ws, [t]);
  }

  /** All steps of a turn in two database round trips: one purge of expired rows, one insert. */
  async recordMany(ws: string, steps: TurnTraceInput[]): Promise<void> {
    if (!steps.length) return;
    const now = this.now();
    const expires = new Date(now.getTime() + RETENTION_DAYS * DAY_MS).toISOString();
    const sdb = this.s(ws);
    await sdb.query(`DELETE FROM nimbus_turn_traces WHERE workspace_id = $WS AND expires_at <= $1::timestamptz`, [now.toISOString()]);
    const rows = steps.map((t) => ({
      id: `tr_${randomUUID().replace(/-/g, '').slice(0, 16)}`, turn_id: t.turnId, conversation_id: t.conversationId, step_number: t.stepNumber, model_name: t.modelName,
      input_tokens: t.inputTokens, output_tokens: t.outputTokens, cached_tokens: t.cachedTokens, system_prompt_chars: t.systemPromptChars, tool_schemas_chars: t.toolSchemasChars,
      history_chars: t.historyChars, tool_results_chars: t.toolResultsChars, memory_chars: t.memoryChars, wall_ms: t.wallMs, prompt_cached: t.promptCached,
      tool_names: t.toolNames, tool_sizes: t.toolSizes, retried: t.retried,
    }));
    await sdb.query(
      `INSERT INTO nimbus_turn_traces (
        workspace_id, id, turn_id, conversation_id, step_number, model_name,
        input_tokens, output_tokens, cached_tokens,
        system_prompt_chars, tool_schemas_chars, history_chars, tool_results_chars, memory_chars,
        wall_ms, prompt_cached, tool_names, tool_sizes, retried, created_at, expires_at
      )
      SELECT $WS, r.id, r.turn_id, r.conversation_id, r.step_number, r.model_name,
        r.input_tokens, r.output_tokens, r.cached_tokens,
        r.system_prompt_chars, r.tool_schemas_chars, r.history_chars, r.tool_results_chars, r.memory_chars,
        r.wall_ms, r.prompt_cached, r.tool_names, r.tool_sizes, r.retried, $2::timestamptz, $3::timestamptz
      FROM jsonb_to_recordset($1::jsonb) AS r(id text, turn_id text, conversation_id text, step_number int, model_name text,
        input_tokens int, output_tokens int, cached_tokens int, system_prompt_chars int, tool_schemas_chars int, history_chars int, tool_results_chars int, memory_chars int,
        wall_ms int, prompt_cached boolean, tool_names jsonb, tool_sizes jsonb, retried boolean)`,
      [JSON.stringify(rows), now.toISOString(), expires],
    );
  }

  async list(ws: string, limit = 500): Promise<TurnTraceRow[]> {
    const rows = await this.s(ws).query<any>(
      `SELECT * FROM nimbus_turn_traces WHERE workspace_id = $WS ORDER BY created_at DESC, id DESC LIMIT $1`,
      [Math.min(Math.max(limit, 1), 5000)],
    );
    return rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      turnId: r.turn_id,
      conversationId: r.conversation_id,
      stepNumber: Number(r.step_number),
      modelName: r.model_name,
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      cachedTokens: Number(r.cached_tokens),
      systemPromptChars: Number(r.system_prompt_chars),
      toolSchemasChars: Number(r.tool_schemas_chars),
      historyChars: Number(r.history_chars),
      toolResultsChars: Number(r.tool_results_chars),
      memoryChars: Number(r.memory_chars),
      wallMs: Number(r.wall_ms),
      promptCached: Boolean(r.prompt_cached),
      toolNames: Array.isArray(r.tool_names) ? r.tool_names : [],
      toolSizes: r.tool_sizes && typeof r.tool_sizes === 'object' ? r.tool_sizes : {},
      retried: Boolean(r.retried),
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }
}
