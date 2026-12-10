import { createGoogleGenerativeAI } from '@ai-sdk/google';
import type { LanguageModel } from 'ai';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';

type Env = Record<string, string | undefined>;

export interface ResolvedModel {
  provider: 'gemini' | 'vertex' | 'mock';
  modelName: string;
  model: LanguageModel;
  /** Passed to every model call of a turn (thinking level for Gemini). Absent for the mock. */
  providerOptions?: Record<string, Record<string, unknown>>;
}

export const THINKING_LEVELS = ['low', 'medium', 'high'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
/**
 * Thinking level for Nimbus: ASSISTANT_THINKING_LEVEL, else GEMINI_THINKING_LEVEL, else low. 'minimal' is not supported on gemini-3.8-flash
 * (see .env.example) and anything unknown falls back to low. Hidden thinking was the largest share of a step's time on the live server.
 */
export function thinkingLevelOf(env: Env): ThinkingLevel {
  const v = (env.ASSISTANT_THINKING_LEVEL || env.GEMINI_THINKING_LEVEL || '').trim().toLowerCase();
  return (THINKING_LEVELS as readonly string[]).includes(v) ? (v as ThinkingLevel) : 'low';
}
/**
 * `@ai-sdk/google` reads providerOptions.google.thinkingConfig.thinkingLevel; the Vertex language model reads googleVertex, then vertex, then google
 * (google-vertex dist: namespaces [...providerOptionsNames, "google"]), so the `google` key works for both backends.
 */
export const geminiProviderOptions = (env: Env): NonNullable<ResolvedModel['providerOptions']> => ({ google: { thinkingConfig: { thinkingLevel: thinkingLevelOf(env) } } });
export type ModelResolution = { ok: true; value: ResolvedModel } | { ok: false; reason: 'not_configured' | 'unknown_provider'; message: string };

export const NOT_CONFIGURED_MESSAGE =
  'The assistant is not configured on this server. Set GEMINI_API_KEY, or use the Vertex AI sign-in (GEMINI_BACKEND=vertex with GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION).';

type Selection =
  | { kind: 'mock' }
  | { kind: 'gemini'; apiKey: string }
  | { kind: 'vertex'; project: string; location: string }
  | { kind: 'error'; reason: 'not_configured' | 'unknown_provider'; message: string };

const clean = (v: string | undefined) => (v || '').trim();

/**
 * Pick the provider from the env. ASSISTANT_PROVIDER=mock|gemini|vertex wins when set (unknown value is an error).
 * Otherwise: an explicit GEMINI_BACKEND=vertex -> vertex (same rule as the engine agents in src/llm/gemini.ts: with the Vertex backend
 * the API key is ignored, and the server's own Google sign-in is used); else GEMINI_API_KEY -> gemini; else both GOOGLE_CLOUD_PROJECT and
 * GOOGLE_CLOUD_LOCATION -> vertex; else not configured. `mock` is never a default: it must be asked for.
 */
function selectProvider(env: Env): Selection {
  const wanted = clean(env.ASSISTANT_PROVIDER).toLowerCase();
  const apiKey = clean(env.GEMINI_API_KEY);
  const project = clean(env.GOOGLE_CLOUD_PROJECT);
  const location = clean(env.GOOGLE_CLOUD_LOCATION);
  const vertex = (): Selection => {
    const missing = [!project && 'GOOGLE_CLOUD_PROJECT', !location && 'GOOGLE_CLOUD_LOCATION'].filter(Boolean);
    if (missing.length) return { kind: 'error', reason: 'not_configured', message: `The assistant is set to use Vertex AI but ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not set on this server.` };
    return { kind: 'vertex', project, location };
  };
  if (wanted === 'mock') return { kind: 'mock' };
  if (wanted === 'gemini') return apiKey ? { kind: 'gemini', apiKey } : { kind: 'error', reason: 'not_configured', message: NOT_CONFIGURED_MESSAGE };
  if (wanted === 'vertex') return vertex();
  if (wanted) return { kind: 'error', reason: 'unknown_provider', message: `unknown ASSISTANT_PROVIDER "${wanted}"` };
  if (clean(env.GEMINI_BACKEND).toLowerCase() === 'vertex') return vertex();
  if (apiKey) return { kind: 'gemini', apiKey };
  if (project && location) return vertex();
  return { kind: 'error', reason: 'not_configured', message: NOT_CONFIGURED_MESSAGE };
}

/**
 * Model name: ASSISTANT_MODEL, else GEMINI_MODEL_ASSISTANT, else the shared GEMINI_MODEL, else gemini-flash-latest.
 * Same string for both backends (src/llm/gemini.ts sends it unchanged in the Vertex publishers/google/models/<name> path).
 */
const modelNameOf = (env: Env, planner = false) => (planner && clean(env.ASSISTANT_PLANNER_MODEL)) || env.ASSISTANT_MODEL || env.GEMINI_MODEL_ASSISTANT || env.GEMINI_MODEL || 'gemini-flash-latest';

/** Vertex needs a dynamic import, so it is only available here. The route uses this one. */
export async function resolveModelAsync(env: Env, o: { planner?: boolean } = {}): Promise<ModelResolution> {
  const sel = selectProvider(env);
  if (sel.kind !== 'vertex') return resolveSync(sel, env, o.planner);
  const modelName = modelNameOf(env, o.planner);
  // Lazy: the Vertex SDK (and google-auth-library) load only when this branch is used. ADC, no key file, no API key.
  const { createVertex } = await import('@ai-sdk/google-vertex');
  return { ok: true, value: { provider: 'vertex', modelName, model: createVertex({ project: sel.project, location: sel.location })(modelName), providerOptions: geminiProviderOptions(env) } };
}

function resolveSync(sel: Selection, env: Env, planner = false): ModelResolution {
  if (sel.kind === 'mock') return { ok: true, value: { provider: 'mock', modelName: 'mock', model: createEchoMockModel() } };
  if (sel.kind === 'error') return { ok: false, reason: sel.reason, message: sel.message };
  if (sel.kind === 'gemini') { const modelName = modelNameOf(env, planner); return { ok: true, value: { provider: 'gemini', modelName, model: createGoogleGenerativeAI({ apiKey: sel.apiKey })(modelName), providerOptions: geminiProviderOptions(env) } }; }
  return { ok: false, reason: 'not_configured', message: 'Vertex AI needs resolveModelAsync.' };
}

/** Synchronous variant for mock, gemini and error outcomes. A Vertex selection cannot be built synchronously: use resolveModelAsync. */
export function resolveModel(env: Env): ModelResolution {
  return resolveSync(selectProvider(env), env);
}

const usage = (i: number, o: number) => ({
  inputTokens: { total: i, noCache: i, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: o, text: o, reasoning: 0 },
});

/** Deterministic offline model for ASSISTANT_PROVIDER=mock: streams "You said: <last user text>". Never touches the network. */
export function createEchoMockModel(): LanguageModel {
  return new MockLanguageModelV4({
    provider: 'mock', modelId: 'mock',
    doStream: async (opts) => {
      let last = '';
      for (const m of opts.prompt) if (m.role === 'user') last = m.content.map((p) => (p.type === 'text' ? p.text : '')).join(' ');
      const words = `You said: ${last}`.match(/\S+\s*/g) ?? [];
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 't1' },
            ...words.map((w) => ({ type: 'text-delta' as const, id: 't1', delta: w })),
            { type: 'text-end', id: 't1' },
            { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage: usage(Math.ceil(last.length / 4), words.length) },
          ],
        }),
      };
    },
  });
}
