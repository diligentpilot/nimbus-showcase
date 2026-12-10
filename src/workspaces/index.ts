import type { Auth } from '../auth/index.js';
import type { Db } from '../db.js';
import { createWorkspaceRoutes } from './routes.js';
import { createWorkspaceService } from './service.js';
import { createWorkspaceSettings } from './settings.js';
import type { ChannelRegistry } from '../channels/registry.js';
import type { WorkspaceData } from './data.js';
import { createWorkspaceChannels, type WorkspaceChannelsApi } from './channels.js';
import type { PairingManager } from '../channels/pairing.js';
import type { AssistantStreamApi } from '../assistant/wire/route.js';

export * from './permissions.js';
export { createWorkspaceService, slugify, INVITE_TTL_MS, type WorkspaceService, type Actor } from './service.js';
export { createWorkspaceRoutes } from './routes.js';
export { createWorkspaceData, type WorkspaceData } from './data.js';
export { createWorkspaceAgents } from './agents.js';
export { createWorkspaceChannels, type WorkspaceChannelsApi } from './channels.js';

type Env = Record<string, string | undefined>;

/** Wires workspaces onto the auth module: registers the accept-invite hook and builds the /api/v1/workspaces routes. */
export function createWorkspaces(deps: { db: Db; auth: Auth; env: () => Env; registry?: ChannelRegistry; pairing?: PairingManager; now?: () => Date; policyFromEnv?: (env: Env) => import('../policy.js').PolicyConfig; /** For the EmailingAgents connect (the only outbound call the workspace API makes). */ fetch?: typeof fetch; mailbox?: { resolveMx?: (domain: string) => Promise<import('node:dns').MxRecord[]>; smtpTransportFactory?: import('../channels/mailbox-smtp.js').SmtpTransportFactory; imapFactory?: import('../channels/mailbox-imap.js').ImapClientFactory } }) {
  const service = createWorkspaceService({ db: deps.db, mailer: deps.auth.mailer, publicUrl: () => deps.env().PUBLIC_URL ?? null, requireVerifiedEmail: () => deps.env().AUTH_REQUIRE_VERIFIED_EMAIL !== 'false', ...(deps.now ? { now: deps.now } : {}) });
  deps.auth.setInviteHook({ accept: ({ token, user }) => service.acceptInvite(token, user) });
  const settings = deps.registry ? createWorkspaceSettings({ db: deps.db, env: deps.env, registry: deps.registry, audit: service.audit }) : undefined;
  let data: WorkspaceData | undefined;
  const channels: WorkspaceChannelsApi | undefined = deps.registry && deps.pairing && settings
    ? createWorkspaceChannels({ db: deps.db, registry: deps.registry, pairing: deps.pairing, settings, env: deps.env, audit: service.audit, ...(deps.fetch ? { fetch: deps.fetch } : {}), webhookKey: async (ws) => (await service.get(ws, true))?.webhookKey ?? null, ...(deps.now ? { now: deps.now } : {}), ...(deps.policyFromEnv ? { policyFromEnv: deps.policyFromEnv } : {}), ...(deps.mailbox ?? {}) })
    : undefined;
  let assistant: AssistantStreamApi | undefined;
  const routes = createWorkspaceRoutes({ data: () => data, assistant: () => assistant, channels: () => channels, svc: service, auth: deps.auth.service, sessionFrom: deps.auth.routes.sessionFrom, env: deps.env, ...(settings ? { settings } : {}) });
  /** Called once by buildApp after the per-workspace runtime exists (the data routes need its engines). */
  const attachData = (d: WorkspaceData) => { data = d; };
  const attachAssistant = (a: AssistantStreamApi) => { assistant = a; };
  return { service, routes, settings, attachData, attachAssistant };
}
export type Workspaces = ReturnType<typeof createWorkspaces>;
