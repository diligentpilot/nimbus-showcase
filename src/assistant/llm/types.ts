// Provider interface for the assistant loop: streaming + native tool calling. Deliberately separate from src/llm/types.ts
// (which the one-shot agents use) so neither can break the other. A Gemini, a Claude and a mock provider implement it.

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type ChatMessage =
  | { role: 'user'; content: string }
  | {
      role: 'assistant'; content: string; toolCalls?: ToolCall[];
      /** Provider-native blocks (thought signatures, thinking blocks). Echoed back verbatim to the SAME provider only. */
      raw?: { provider: string; data: unknown };
    }
  | { role: 'tool'; toolCallId: string; name: string; content: string; isError?: boolean };

export interface ToolDecl {
  name: string;
  description: string;
  /** JSON schema (draft-07 style object). Providers sanitise it for their dialect. */
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  system: string;
  messages: ChatMessage[];
  tools: ToolDecl[];
  temperature?: number;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

export type ProviderChunk =
  | { type: 'text'; delta: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'raw'; provider: string; data: unknown }
  | { type: 'finish'; reason: 'stop' | 'tool_calls' | 'length' | 'filtered' | 'other' };

export interface ChatProvider {
  readonly id: string; // 'gemini' | 'claude' | 'mock'
  readonly model: string;
  stream(req: ChatRequest): AsyncIterable<ProviderChunk>;
}

/** Thrown by providers. `retryable` is honoured by the loop (only before any chunk was received). */
export class ProviderError extends Error {
  constructor(message: string, readonly opts: { status?: number; retryable?: boolean; retryAfterMs?: number; code?: string } = {}) {
    super(message);
    this.name = 'ProviderError';
  }
  get retryable() { return this.opts.retryable ?? false; }
  get status() { return this.opts.status; }
}

export const isRetryableStatus = (s: number) => s === 408 || s === 429 || s >= 500;
