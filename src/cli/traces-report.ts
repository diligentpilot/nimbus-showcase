/**
 * Operator-only read-only trace report (`npm run traces:report`).
 * Reads DATABASE_URL / DATABASE_PATH from process.env only; never writes anything.
 */
import { openDb } from '../db.js';
import { summarizeTraces, type TurnTraceRow } from '../assistant/traces.js';

export async function runTracesReport(opts: { workspaceId?: string; limit?: number } = {}) {
  const db = await openDb(process.env.DATABASE_PATH ?? process.env.DATABASE_URL);
  try {
    const limit = Math.min(Math.max(opts.limit ?? 2000, 1), 10_000);
    const rows = await db.query<any>(
      `SELECT * FROM nimbus_turn_traces WHERE ($1::text IS NULL OR workspace_id = $1) ORDER BY created_at DESC, id DESC LIMIT $2`,
      [opts.workspaceId ?? null, limit],
    );
    const mapped: TurnTraceRow[] = rows.map((r) => ({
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
    return summarizeTraces(mapped);
  } finally {
    await db.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const wsIdx = process.argv.indexOf('--workspace');
  const workspaceId = wsIdx >= 0 ? process.argv[wsIdx + 1] : undefined;
  runTracesReport({ workspaceId })
    .then((r) => {
      console.log(JSON.stringify(r, null, 2));
    })
    .catch((e) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    });
}
