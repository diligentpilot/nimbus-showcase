import type { LLM, LLMRequest, LLMResponse } from './types.js';

export type MockScript = Partial<LLMResponse> | Error | ((req: LLMRequest) => Partial<LLMResponse> | Error);

// Scripted LLM for tests: each generate() consumes the next script entry (the last one repeats).
export class MockLLM implements LLM {
  calls: LLMRequest[] = [];
  private i = 0;
  constructor(private script: MockScript[] | MockScript) {}

  async generate(req: LLMRequest): Promise<LLMResponse> {
    this.calls.push(req);
    const list = Array.isArray(this.script) ? this.script : [this.script];
    let entry = list[Math.min(this.i++, list.length - 1)];
    if (typeof entry === 'function') entry = entry(req);
    if (entry instanceof Error) throw entry;
    return { text: entry?.text ?? '', toolCalls: entry?.toolCalls ?? [], ...(entry?.citations ? { citations: entry.citations } : {}) };
  }
}
