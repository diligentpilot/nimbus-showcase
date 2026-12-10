// Nimbus turns already report every model step to a UsageMeter (daily caps). This adds the credit record beside it.
import { randomUUID } from 'node:crypto';
import { costUsd, type UsageMeter, type UsageTotals } from '../assistant/usage.js';
import type { Db } from '../db.js';
import { meterSoon } from './service.js';

export class MeteredUsageMeter implements UsageMeter {
  constructor(private inner: UsageMeter, private db: Db, private now: () => Date = () => new Date()) {}
  async record(workspaceId: string, model: string, inputTokens: number, outputTokens: number): Promise<UsageTotals> {
    const totals = await this.inner.record(workspaceId, model, inputTokens, outputTokens);
    meterSoon(this.db, workspaceId, {
      sku: 'ai.llm', quantity: Math.max(0, inputTokens + outputTokens), actualUsd: costUsd(model, inputTokens, outputTokens),
      sourceType: 'assistant', sourceRef: randomUUID(), at: this.now(), meta: { model, inputTokens, outputTokens },
    });
    return totals;
  }
  today(workspaceId: string) { return this.inner.today(workspaceId); }
  overLimit(workspaceId: string) { return this.inner.overLimit(workspaceId); }
}
