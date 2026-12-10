import { randomBytes } from 'node:crypto';
import type { ChannelAdapter, Lead, LeadContext, SendResult } from '../types.js';
import { buildInstantOutboundRequest, sarvamBases, sarvamRequest, type SarvamConfig } from '../channels/sarvam.js';
import type { VoiceProfile, VoiceProfiles } from './profiles.js';

// Per-workspace Sarvam configuration, built from a voice profile plus the PLATFORM environment (key, webhook secret, public URL).
// `env` here is always the server environment; a workspace's own settings never carry Sarvam credentials.

type Env = Record<string, string | undefined>;

export const newAttemptRef = () => `va_${randomBytes(8).toString('hex')}`;

/** The path Sarvam posts call outcomes to for one workspace. The key selects the workspace; the secret authenticates the caller. */
export const workspaceSarvamPath = (webhookKey: string) => `/webhooks/w/${webhookKey}/sarvam`;

/**
 * The exact URL to paste into Sarvam (webhook URL of the app / campaign). The secret rides in the query string because Sarvam documents no
 * signing or custom headers. `reveal: false` (default) hides it, for logs and chat.
 */
export function workspaceSarvamWebhookUrl(env: Env, webhookKey: string, reveal = false): string {
  const base = (env.PUBLIC_URL ?? '').trim().replace(/\/+$/, '') || '<PUBLIC_URL>';
  const secret = env.SARVAM_WEBHOOK_SECRET;
  const q = !secret ? '<set SARVAM_WEBHOOK_SECRET on the server>' : reveal ? encodeURIComponent(secret) : '<secret hidden: add --reveal>';
  return `${base}${workspaceSarvamPath(webhookKey)}?secret=${q}`;
}

export type ProfileConfig = { ok: true; cfg: SarvamConfig } | { ok: false; problem: string };

/** The Sarvam client configuration for one profile, or the first thing that is missing. Reads (and decrypts) the profile's own key only here. */
export async function profileConfig(store: VoiceProfiles, ws: string, p: VoiceProfile, env: Env, webhookKey: string | null, fetchImpl?: typeof fetch): Promise<ProfileConfig> {
  const apiKey = p.apiKeyRef === 'platform' ? env.SARVAM_API_KEY : (await store.ownKey(ws, p.name)) ?? undefined;
  if (!apiKey) return { ok: false, problem: p.apiKeyRef === 'platform' ? 'the platform Sarvam key is not set on the server' : 'the profile key cannot be read' };
  const orgId = p.orgId || env.SARVAM_ORG_ID;
  const workspaceId = p.sarvamWorkspaceId || env.SARVAM_WORKSPACE_ID;
  if (!orgId || !workspaceId) return { ok: false, problem: 'the Sarvam organisation or workspace id is missing' };
  const hook = webhookKey && env.PUBLIC_URL && env.SARVAM_WEBHOOK_SECRET ? workspaceSarvamWebhookUrl(env, webhookKey, true) : undefined;
  return {
    ok: true,
    cfg: {
      apiKey, orgId, workspaceId, appId: p.appId, appVersion: p.appVersion, connectionId: p.connectionId, agentPhoneNumber: p.agentPhoneNumber, inputVariables: p.inputVariables, webhookUrl: hook,
      ...(sarvamBases(env) ? { baseUrls: sarvamBases(env)! } : {}), ...(fetchImpl ? { fetch: fetchImpl } : {}),
    },
  };
}

/**
 * The workspace's voice adapter for one-off calls (a person the strategist or the owner asked to call now). Instant outbound, one attempt per call;
 * the attempt is stored (voice_attempts, kind instant) so its webhook is mapped back to this workspace and lead and processed once.
 * Agent voice STEPS do not use this: they go through campaigns (src/voice/delivery.ts).
 */
export function createProfileSarvamAdapter(o: {
  cfg: SarvamConfig;
  /** The platform env (founder / company names for the call variables come from it as before). */
  env: Env;
  profileName: string;
  record: (lead: Lead, attemptRef: string, sarvamAttemptId: string, profileName: string) => Promise<void>;
}): ChannelAdapter {
  return {
    channel: 'voice',
    async send(): Promise<SendResult> { return { ok: false, error: 'voice adapter cannot send messages' }; },
    async placeCall(lead: Lead, objective: string, ctx: LeadContext): Promise<SendResult> {
      if (!lead.phone) return { ok: false, error: 'lead has no phone number' };
      if (!o.cfg.webhookUrl) return { ok: false, error: 'the voice webhook is not configured (PUBLIC_URL or SARVAM_WEBHOOK_SECRET): call outcomes would be lost' };
      const ref = newAttemptRef();
      const r = await sarvamRequest(o.cfg, 'outbounds', 'outbounds', 'POST', buildInstantOutboundRequest(lead, objective, ctx, o.env, o.cfg, { attempt_ref: ref }));
      if (!r.ok) return { ok: false, error: r.error };
      const id = r.body.attempt_id;
      if (typeof id !== 'string' || !id) return { ok: false, error: 'sarvam response missing attempt_id' };
      await o.record(lead, ref, id, o.profileName);
      return { ok: true, externalId: id };
    },
  };
}
