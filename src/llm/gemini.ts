import { noteLlmUsage } from '../credits/context.js';
import type { LLM, LLMRequest, LLMResponse } from './types.js';

// Gemini REST (generativelanguage.googleapis.com/v1beta, models/{model}:generateContent).
// Auth via the x-goog-api-key header so the key never appears in a URL or log line.
export interface GeminiOptions {
  apiKey?: string;
  model: string;
  baseUrl?: string;
  // Vertex AI mode: full generateContent URL and an async auth-header provider (ADC access token).
  url?: string;
  authHeaders?: () => Promise<Record<string, string>>;
  // Gemini 3 "thinking" effort. Default model thinking can stall for over a minute on the strategist prompt.
  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
  timeoutMs?: number;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class GeminiLLM implements LLM {
  constructor(private o: GeminiOptions) {}

  async generate(req: LLMRequest): Promise<LLMResponse> {
    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: req.system }] },
      contents: req.messages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      })),
      generationConfig: { temperature: req.temperature ?? 0.4 },
    };
    if (this.o.thinkingLevel) {
      (body.generationConfig as Record<string, unknown>).thinkingConfig = { thinkingLevel: this.o.thinkingLevel };
    }
    if (req.grounding) {
      // Google Search grounding (Vertex/Gemini API tool name: googleSearch). Not combinable with function tools.
      body.tools = [{ googleSearch: {} }];
    } else if (req.tools?.length) {
      body.tools = [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) }];
      body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
    }
    if (req.json && !req.grounding) {
      (body.generationConfig as Record<string, unknown>).responseMimeType = 'application/json';
      (body.generationConfig as Record<string, unknown>).responseSchema = req.json;
    }
    const data = await this.post(body);
    const out = parseGemini(data);
    if (out.usage) noteLlmUsage(this.o.model, out.usage.inputTokens, out.usage.outputTokens);
    return out;
  }

  private async post(body: unknown): Promise<any> {
    const f = this.o.fetchImpl ?? fetch;
    const base = this.o.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta';
    const url = this.o.url ?? `${base}/models/${encodeURIComponent(this.o.model)}:generateContent`;
    const max = this.o.maxRetries ?? 3;
    let lastErr: unknown;
    for (let attempt = 0; attempt <= max; attempt++) {
      try {
        const auth = this.o.authHeaders ? await this.o.authHeaders() : { 'x-goog-api-key': this.o.apiKey ?? '' };
        const res = await f(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...auth },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.o.timeoutMs ?? 30_000),
        });
        if (res.ok) return await res.json();
        const retryable = res.status === 429 || res.status >= 500;
        const text = (await res.text().catch(() => '')).slice(0, 300);
        lastErr = new Error(`gemini http ${res.status}: ${text}`);
        if (!retryable) throw lastErr;
      } catch (e) {
        if (e instanceof Error && e.message.startsWith('gemini http 4') && !e.message.startsWith('gemini http 429')) throw e;
        lastErr = e; // network error / timeout: retry
      }
      if (attempt < max) await sleep(500 * 2 ** attempt + Math.random() * 250);
    }
    throw lastErr instanceof Error ? lastErr : new Error('gemini request failed');
  }
}

export function parseGemini(data: any): LLMResponse {
  const parts: any[] = data?.candidates?.[0]?.content?.parts ?? [];
  let text = '';
  const toolCalls: LLMResponse['toolCalls'] = [];
  for (const p of parts) {
    if (typeof p?.text === 'string' && !p.thought) text += p.text;
    if (p?.functionCall?.name) toolCalls.push({ name: String(p.functionCall.name), args: (p.functionCall.args ?? {}) as Record<string, unknown> });
  }
  const chunks: any[] = data?.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
  const citations = chunks
    .filter((c) => typeof c?.web?.uri === 'string')
    .map((c) => ({ url: String(c.web.uri), title: String(c.web.title ?? c.web.domain ?? '') }));
  const m = data?.usageMetadata;
  const usage = m ? { inputTokens: Number(m.promptTokenCount ?? 0), outputTokens: Number(m.candidatesTokenCount ?? 0) + Number(m.thoughtsTokenCount ?? 0) } : undefined;
  return { text, toolCalls, ...(citations.length ? { citations } : {}), ...(usage ? { usage } : {}) };
}

export type GeminiRole = 'strategist' | 'fast';

// "gemini-flash-latest" is Google's documented alias for the newest Flash model; override via env
// to pin a specific version.
export function vertexUrl(project: string, location: string, model: string): string {
  const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
}

// Access token from Application Default Credentials (gcloud login locally, attached service identity on Cloud Run).
function adcHeaders(): () => Promise<Record<string, string>> {
  let auth: any;
  return async () => {
    if (!auth) {
      const { GoogleAuth } = await import('google-auth-library');
      auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
    }
    const token = await auth.getAccessToken();
    if (!token) throw new Error('no ADC access token: run `gcloud auth application-default login`');
    return { authorization: `Bearer ${token}` };
  };
}

// Backend: GEMINI_BACKEND=vertex (ADC, needs GOOGLE_CLOUD_PROJECT) or the AI Studio API key (default).
export function geminiFromEnv(env: NodeJS.ProcessEnv, role: GeminiRole): GeminiLLM | undefined {
  const base = env.GEMINI_MODEL || 'gemini-flash-latest';
  const model = (role === 'strategist' ? env.GEMINI_MODEL_STRATEGIST : env.GEMINI_MODEL_FAST) || base;
  // GEMINI_THINKING_LEVEL: minimal|low|medium|high (default low), or "default" to send nothing.
  const tl = (env.GEMINI_THINKING_LEVEL || 'low').toLowerCase();
  const thinkingLevel = (['minimal', 'low', 'medium', 'high'] as const).find((x) => x === tl);
  if (env.GEMINI_BACKEND === 'vertex') {
    const project = env.GOOGLE_CLOUD_PROJECT;
    if (!project) return undefined;
    const location = env.GOOGLE_CLOUD_LOCATION || 'global';
    return new GeminiLLM({ model, url: vertexUrl(project, location, model), authHeaders: adcHeaders(), thinkingLevel, timeoutMs: 30_000 });
  }
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) return undefined;
  return new GeminiLLM({ apiKey, model, thinkingLevel, timeoutMs: 30_000 });
}
