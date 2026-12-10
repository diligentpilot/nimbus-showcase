// Which workspace an AI call is working for. The LLM interface knows nothing about workspaces (agents are shared), so callers set the
// context around the call and the model client reports its token usage here.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { costUsd } from '../assistant/usage.js';
import type { Db } from '../db.js';
import { meterSoon, type Payer } from './service.js';

export interface TokenBundle { calls: number; inputTokens: number; outputTokens: number; costUsd: number }
interface Ctx { db?: Db; workspaceId?: string; payer?: Payer; bundle?: TokenBundle }

const store = new AsyncLocalStorage<Ctx>();

/** AI calls made inside `fn` are charged to this workspace (`payer: 'internal'` records them without charging). */
export function withCredits<T>(db: Db, workspaceId: string, fn: () => T, o: { payer?: Payer } = {}): T {
  return store.run({ ...store.getStore(), db, workspaceId, ...(o.payer ? { payer: o.payer } : {}) }, fn);
}

/** AI calls inside `fn` are already covered by another SKU's price: their tokens are collected, not charged. */
export async function bundled<T>(fn: () => Promise<T>): Promise<{ result: T; tokens: TokenBundle }> {
  const tokens: TokenBundle = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const result = await store.run({ ...store.getStore(), bundle: tokens }, fn);
  return { result, tokens };
}

export function noteLlmUsage(model: string, inputTokens: number, outputTokens: number): void {
  const c = store.getStore();
  if (!c) return; // not working for any workspace (command line tools, evaluations)
  const usd = costUsd(model, inputTokens, outputTokens);
  if (c.bundle) {
    c.bundle.calls += 1; c.bundle.inputTokens += inputTokens; c.bundle.outputTokens += outputTokens; c.bundle.costUsd += usd;
    return;
  }
  if (!c.db || !c.workspaceId) return;
  meterSoon(c.db, c.workspaceId, {
    sku: 'ai.llm', quantity: inputTokens + outputTokens, actualUsd: usd, sourceType: 'llm', sourceRef: randomUUID(),
    ...(c.payer ? { payer: c.payer } : {}), meta: { model, inputTokens, outputTokens },
  });
}
