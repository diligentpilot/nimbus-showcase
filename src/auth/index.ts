import type { Db } from '../db.js';
import type { ChannelAdapter } from '../types.js';
import { createChannelMailer, DryRunMailer } from './mailer.js';
import { RateLimiter } from './rate-limit.js';
import { createAuthRoutes } from './routes.js';
import { createAuthService } from './service.js';
import type { InviteHook } from './types.js';

export * from './types.js';
export { hashPassword, verifyPassword, passwordProblem, MIN_PASSWORD } from './password.js';
export { RateLimiter } from './rate-limit.js';
export { DryRunMailer, createChannelMailer } from './mailer.js';
export { createAuthService, sha256 } from './service.js';
export { createAuthRoutes, csrfOk, originAllowed, parseCookies, cookieSettings } from './routes.js';

type Env = Record<string, string | undefined>;

/** Wires service, mailer (EmailingAgents/Resend adapter, dry-run without keys) and routes for the HTTP server. */
export function createAuth(deps: {
  db: Db;
  env: () => Env;
  email: () => { adapter: ChannelAdapter | null; dryRun: boolean };
  now?: () => Date;
  limiter?: RateLimiter;
}) {
  const e = deps.env();
  const dryMailer = new DryRunMailer({ logLinks: e.AUTH_LOG_EMAIL_LINKS === 'true' });
  const mailer = createChannelMailer(deps.email, dryMailer);
  const service = createAuthService({
    db: deps.db, mailer, ...(deps.now ? { now: deps.now } : {}),
    config: { publicUrl: e.PUBLIC_URL ?? null, requireVerifiedEmail: e.AUTH_REQUIRE_VERIFIED_EMAIL !== 'false' },
  });
  let invites: InviteHook | null = null;
  const routes = createAuthRoutes({ auth: service, env: deps.env, invites: () => invites, ...(deps.limiter ? { limiter: deps.limiter } : {}) });
  return { service, routes, dryMailer, mailer, setInviteHook: (h: InviteHook | null) => { invites = h; } };
}
export type Auth = ReturnType<typeof createAuth>;
