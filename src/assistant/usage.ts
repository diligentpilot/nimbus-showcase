// Token and cost accounting per workspace. Prices are USD per 1M tokens. Claude prices are from the Anthropic model table
// (2026-11-03); Gemini prices are ASSUMED (unverified): override with `prices` before relying on cost caps.
export interface Price { in: number; out: number }
export const DEFAULT_PRICES: [prefix: string, Price][] = [
  ['claude-opus-5-5', { in: 4, out: 20 }],
  ['claude-sonnet-5', { in: 2, out: 10 }],
  ['claude-haiku-5-5', { in: 0.1, out: 0.5 }],
  ['claude-', { in: 3, out: 15 }],
  ['gemini-', { in: 0.3, out: 2.5 }], // unverified
  ['mock', { in: 0, out: 0 }],
];

export function priceFor(model: string, prices = DEFAULT_PRICES): Price {
  return prices.find(([p]) => model.startsWith(p))?.[1] ?? { in: 1, out: 5 };
}
export function costUsd(model: string, inputTokens: number, outputTokens: number, prices = DEFAULT_PRICES): number {
  const p = priceFor(model, prices);
  return (inputTokens * p.in + outputTokens * p.out) / 1_000_000;
}

export interface UsageTotals { inputTokens: number; outputTokens: number; costUsd: number; requests: number }

export interface UsageLimits { dailyCostUsd?: number; dailyTokens?: number }

export interface UsageMeter {
  record(workspaceId: string, model: string, inputTokens: number, outputTokens: number): Promise<UsageTotals> | UsageTotals;
  today(workspaceId: string): Promise<UsageTotals> | UsageTotals;
  /** Return a reason string when the workspace is over its cap for today, else null. */
  overLimit(workspaceId: string): Promise<string | null> | string | null;
}

export class InMemoryUsageMeter implements UsageMeter {
  private byDay = new Map<string, UsageTotals>();
  constructor(private limits: UsageLimits = {}, private now: () => Date = () => new Date(), private prices = DEFAULT_PRICES) {}
  private key(ws: string) { return `${ws}|${this.now().toISOString().slice(0, 10)}`; }
  record(ws: string, model: string, i: number, o: number): UsageTotals {
    const k = this.key(ws);
    const t = this.byDay.get(k) ?? { inputTokens: 0, outputTokens: 0, costUsd: 0, requests: 0 };
    t.inputTokens += i; t.outputTokens += o; t.requests += 1; t.costUsd += costUsd(model, i, o, this.prices);
    this.byDay.set(k, t);
    return { ...t };
  }
  today(ws: string): UsageTotals { return { ...(this.byDay.get(this.key(ws)) ?? { inputTokens: 0, outputTokens: 0, costUsd: 0, requests: 0 }) }; }
  overLimit(ws: string): string | null {
    const t = this.today(ws);
    if (this.limits.dailyCostUsd !== undefined && t.costUsd >= this.limits.dailyCostUsd) return `daily AI cost cap of $${this.limits.dailyCostUsd} reached`;
    if (this.limits.dailyTokens !== undefined && t.inputTokens + t.outputTokens >= this.limits.dailyTokens) return `daily AI token cap of ${this.limits.dailyTokens} reached`;
    return null;
  }
}
