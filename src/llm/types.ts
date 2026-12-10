// Model-agnostic LLM interface. Agents depend only on this.
export interface LLMMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface LLMTool {
  name: string;
  description: string;
  /** JSON-schema-ish object: { type: 'object', properties: {...}, required: [...] } */
  parameters: Record<string, unknown>;
}

export interface LLMRequest {
  system: string;
  messages: LLMMessage[];
  tools?: LLMTool[];
  /** If set, ask for JSON output matching this schema (returned in `text`). */
  json?: Record<string, unknown>;
  temperature?: number;
  /** Use the provider's Google Search grounding tool (Gemini only). Cannot be combined with tools/json. */
  grounding?: boolean;
}

export interface LLMResponse {
  text: string;
  toolCalls: { name: string; args: Record<string, unknown> }[];
  /** Grounding citations, when the request used grounding. */
  citations?: { url: string; title: string }[];
  /** Tokens the provider billed, when it reports them (thinking counts as output). */
  usage?: { inputTokens: number; outputTokens: number };
}

export interface LLM {
  generate(req: LLMRequest): Promise<LLMResponse>;
}
