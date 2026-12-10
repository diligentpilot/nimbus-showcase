// In-memory fixed-window limiter. Single-process only (documented limit): a multi-instance deploy needs a shared store.
export interface RateRule { max: number; windowMs: number }
export class RateLimiter {
  private hits = new Map<string, { n: number; resetAt: number }>();
  constructor(private now: () => number = Date.now) {}

  /** Counts one attempt against `key`. Returns ok=false (with retryAfterSec) once the window's budget is spent. */
  hit(key: string, rule: RateRule): { ok: true } | { ok: false; retryAfterSec: number } {
    const t = this.now();
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.resetAt <= t) this.hits.delete(k);
    let e = this.hits.get(key);
    if (!e || e.resetAt <= t) { e = { n: 0, resetAt: t + rule.windowMs }; this.hits.set(key, e); }
    e.n++;
    return e.n > rule.max ? { ok: false, retryAfterSec: Math.max(1, Math.ceil((e.resetAt - t) / 1000)) } : { ok: true };
  }
  reset(): void { this.hits.clear(); }
}

export type RateAction = 'signin' | 'signup' | 'forgot' | 'reset';
/** Per IP+email (tight) and per IP (looser, catches address spraying). */
export const RATE_RULES: Record<RateAction, { pair: RateRule; ip: RateRule }> = {
  signin: { pair: { max: 8, windowMs: 15 * 60_000 }, ip: { max: 60, windowMs: 15 * 60_000 } },
  signup: { pair: { max: 3, windowMs: 60 * 60_000 }, ip: { max: 20, windowMs: 60 * 60_000 } },
  forgot: { pair: { max: 3, windowMs: 60 * 60_000 }, ip: { max: 20, windowMs: 60 * 60_000 } },
  reset: { pair: { max: 10, windowMs: 60 * 60_000 }, ip: { max: 30, windowMs: 60 * 60_000 } },
};

export function checkRate(rl: RateLimiter, action: RateAction, ip: string, email: string) {
  const r = RATE_RULES[action];
  const a = rl.hit(`${action}:pair:${ip}|${email}`, r.pair);
  const b = rl.hit(`${action}:ip:${ip}`, r.ip);
  return !a.ok ? a : b;
}
