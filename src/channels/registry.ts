import type { Db } from '../db.js';
import { DEFAULT_WORKSPACE, scoped } from '../tenancy/scope.js';
import { Config } from '../settings/config.js';
import type { Channel, ChannelAdapter } from '../types.js';
import { FakeAdapter } from './fake.js';
import { createEmailAdapter } from './email.js';
import { createEmailingAgentsAdapter, emailProviderFromEnv } from './emailingagents.js';
import { createMailboxSmtpAdapter, type SmtpTransportFactory } from './mailbox-smtp.js';
import { createWhatsappAdapter } from './whatsapp.js';
import { createZernioAdapter } from './zernio.js';
import { getConnection, latestSocial } from '../social/store.js';
import { createVoiceAdapter } from './voice.js';
import { createSarvamAdapter } from './sarvam.js';
import type { PairingManager } from './pairing.js';
import { VoiceProfiles } from '../voice/profiles.js';
import { createProfileSarvamAdapter, profileConfig } from '../voice/config.js';
import { SOCIAL_CHANNELS } from '../types.js';

type Env = Record<string, string | undefined>;

export interface WorkspaceChannels {
  workspaceId: string;
  adapters: Record<Channel, ChannelAdapter>;
  /** true = that channel only records (test mode / not configured). */
  dryRun: Record<Channel, boolean>;
  config: Config;
}

export interface ChannelRegistryOpts {
  db: Db;
  /** The server environment: used as the fallback for workspace `default` only, and for the master encryption key. */
  env: Env;
  /** The platform's own effective values (default workspace settings over the server env). Only PUBLIC_URL, UNSUBSCRIBE_SECRET and EA_BASE_URL are ever lent to a customer workspace's EmailingAgents adapter. */
  platformEnv?: () => Env;
  fetch?: typeof fetch;
  /** Never build real adapters (tests, demos). Defaults to true under vitest / NODE_ENV=test. */
  dryRunOnly?: boolean;
  /** Workspace `default` keeps the live, hot-swapped adapters buildApp owns. */
  /** Per-workspace linked-phone (Baileys) sessions. A workspace with a connected session sends WhatsApp through it (never in dry-run-only mode). */
  pairing?: PairingManager;
  defaultRuntime?: () => { adapters: Record<Channel, ChannelAdapter>; dryRun: Record<Channel, boolean>; config: Config };
  /** Injectable SMTP transport factory for tests. */
  smtpTransportFactory?: SmtpTransportFactory;
}

/**
 * Per-workspace channel adapters, built from that workspace's own Config and cached until its settings change.
 * No config (or test mode) gives FakeAdapters, never a real send. Per-workspace WhatsApp supports the official Cloud API only
 * plus, since unit 3.3, a workspace's own paired linked-phone session (PairingManager); `default` keeps its process-wide Baileys.
 */
export function createChannelRegistry(o: ChannelRegistryOpts) {
  const dryRunOnly = o.dryRunOnly ?? (o.env.NODE_ENV === 'test' || !!process.env.VITEST || process.env.NODE_ENV === 'test');
  const cache = new Map<string, { fp: string; value: WorkspaceChannels }>();

  const fingerprint = async (ws: string) => {
    const sdb = scoped(o.db, ws);
    const r = await sdb.query<{ n: string; m: string | null }>('SELECT count(*) AS n, max(updated_at)::text AS m FROM settings WHERE workspace_id=$WS AND key NOT LIKE \'SENDING\\_%\' ESCAPE \'\\\'');
    const v = await sdb.query<{ n: string; m: string | null }>('SELECT count(*) AS n, max(updated_at)::text AS m FROM voice_profiles WHERE workspace_id=$WS');
    const sc = await scoped(o.db, ws).query<{ m: string }>(`SELECT concat(profile_id, created_at) AS m FROM social_connections WHERE workspace_id=$WS`);
    const mb = await scoped(o.db, ws).query<{ m: string }>(`SELECT concat(provider, '|', email, '|', from_name, '|', smtp_host, '|', smtp_port) AS m FROM mailbox_connections WHERE workspace_id=$WS`);
    return `${r[0]?.n ?? 0}|${r[0]?.m ?? ''}|${o.pairing?.state(ws).status ?? ''}|v${v[0]?.n ?? 0}|${v[0]?.m ?? ''}|s${sc[0]?.m ?? ''}|m${mb[0]?.m ?? ''}`;
  };

  /** One-off calls for a customer workspace go through its default voice profile (Sarvam instant outbound). Null when it has none or cannot call yet. */
  async function profileVoice(ws: string, config: Config): Promise<ChannelAdapter | null> {
    try {
      const store = new VoiceProfiles(o.db, o.env.SETTINGS_ENCRYPTION_KEY);
      const p = await store.resolve(ws);
      if (!p) return null;
      const key = (await o.db.query<{ webhook_key: string | null }>(`SELECT webhook_key FROM workspaces WHERE id=$1`, [ws]))[0]?.webhook_key ?? null;
      const pc = await profileConfig(store, ws, p, o.env, key, o.fetch);
      if (!pc.ok) return null;
      return createProfileSarvamAdapter({
        cfg: pc.cfg, env: config.effectiveEnv(), profileName: p.name,
        record: async (lead, ref, sarvamId, name) => {
          await scoped(o.db, ws).query(
            `INSERT INTO voice_attempts (workspace_id, attempt_ref, kind, sarvam_attempt_id, lead_id, profile_name, status, queued_at) VALUES ($WS,$1,'instant',$2,$3,$4,'queued',now()) ON CONFLICT DO NOTHING`,
            [ref, sarvamId, lead.id, name]);
        },
      });
    } catch { return null; }
  }

  interface MailboxRow { provider: string; email: string; from_name: string; smtp_host: string; smtp_port: number }

  function build(ws: string, config: Config, voice: ChannelAdapter | null, social: boolean, mailbox: MailboxRow | null): WorkspaceChannels {
    const e = config.effectiveEnv();
    const fakes: Record<Channel, ChannelAdapter> = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice'), instagram: new FakeAdapter('instagram'), facebook: new FakeAdapter('facebook') };
    const real: Partial<Record<Channel, ChannelAdapter | null>> = {};
    if (!dryRunOnly) {
      const sdb = scoped(o.db, ws);
      try {
        const ep = emailProviderFromEnv(e);
        if (ep === 'google' || ep === 'zoho') {
          if (mailbox) {
            const plat = (o.platformEnv ? o.platformEnv() : o.env) ?? {};
            const mbEnv: Env = {
              ...e,
              EMAIL_PROVIDER: ep,
              MAILBOX_EMAIL: mailbox.email,
              MAILBOX_FROM_NAME: mailbox.from_name,
              MAILBOX_SMTP_HOST: mailbox.smtp_host,
              MAILBOX_SMTP_PORT: String(mailbox.smtp_port),
              PUBLIC_URL: plat.PUBLIC_URL,
              UNSUBSCRIBE_SECRET: plat.UNSUBSCRIBE_SECRET,
              UNSUBSCRIBE_WORKSPACE: ws,
            };
            real.email = createMailboxSmtpAdapter(mbEnv, {
              ...(o.smtpTransportFactory ? { transportFactory: o.smtpTransportFactory } : {}),
              getLastInbound: async (lead) => {
                const r = await sdb.query<{ mid: string | null; refs: string | null }>(
                  `SELECT payload->>'messageId' AS mid, payload->>'references' AS refs FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received' AND channel='email' AND payload->>'messageId' IS NOT NULL ORDER BY ts DESC, id DESC LIMIT 1`,
                  [lead.id],
                );
                return r[0]?.mid ? { messageId: r[0].mid, ...(r[0].refs ? { references: r[0].refs } : {}) } : null;
              },
            });
          } else {
            real.email = null;
          }
        } else if (ep === 'emailingagents') {
          // A customer workspace has no server env of its own: lend it the platform's public address, unsubscribe-link key and API address, and
          // name the workspace in its unsubscribe links so an opt-out lands in the right workspace (never its own copy of these values).
          const plat = (o.platformEnv ? o.platformEnv() : o.env) ?? {};
          const eaEnv: Env = { ...e, PUBLIC_URL: plat.PUBLIC_URL, UNSUBSCRIBE_SECRET: plat.UNSUBSCRIBE_SECRET, EA_BASE_URL: plat.EA_BASE_URL, UNSUBSCRIBE_WORKSPACE: ws };
          real.email = createEmailingAgentsAdapter(eaEnv, {
            ...(o.fetch ? { fetch: o.fetch } : {}),
            getLastInbound: async (lead) => {
              const r = await sdb.query<{ mid: string }>(
                `SELECT payload->>'messageId' AS mid FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received' AND channel='email' AND payload->>'messageId' IS NOT NULL ORDER BY ts DESC, id DESC LIMIT 1`, [lead.id]);
              return r[0]?.mid ? { messageId: r[0].mid } : null;
            },
          });
        } else real.email = e.RESEND_WEBHOOK_SECRET ? createEmailAdapter(e as NodeJS.ProcessEnv) : null;
      } catch { real.email = null; }
      const mode = (e.WHATSAPP_MODE || 'cloud').toLowerCase();
      const paired = o.pairing && (o.pairing.hasSession(ws) || o.pairing.state(ws).status !== 'not_connected') ? o.pairing.adapterFor(ws) : null;
      // a linked phone is used only once its session is open; while waiting for the scan the workspace stays in test mode
      if (paired && o.pairing!.state(ws).status === 'connected') real.whatsapp = paired;
      else real.whatsapp = mode === 'cloud' ? createWhatsappAdapter(e as NodeJS.ProcessEnv, {
        hasOpenWindow: async (lead) => (await sdb.query(
          `SELECT 1 FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received' AND channel='whatsapp' AND ts > now() - interval '24 hours' LIMIT 1`, [lead.id])).length > 0,
      }) : null;
      // one key for the whole platform; a business has these once it has connected an account
      for (const c of SOCIAL_CHANNELS) real[c] = !social ? null : createZernioAdapter(o.env, { ...(o.fetch ? { fetch: o.fetch } : {}), channel: c, target: (lead) => latestSocial(scoped(o.db, ws), lead.id, c) });
      try { real.voice = voice ?? ((e.VOICE_PROVIDER || 'bolna').toLowerCase() === 'sarvam' ? createSarvamAdapter(e) : createVoiceAdapter(e as NodeJS.ProcessEnv)); } catch { real.voice = null; }
    }
    const adapters = { ...fakes };
    const dryRun: Record<Channel, boolean> = { email: true, whatsapp: true, voice: true, instagram: true, facebook: true };
    for (const c of ['email', 'whatsapp', 'voice', ...SOCIAL_CHANNELS] as const) {
      const a = real[c];
      if (a) { adapters[c] = a; dryRun[c] = false; }
    }
    return { workspaceId: ws, adapters, dryRun, config };
  }

  return {
    dryRunOnly,
    /** Adapters for one workspace. Rebuilt when its stored settings changed (also by another process). */
    async forWorkspace(workspaceId: string): Promise<WorkspaceChannels> {
      if (workspaceId === DEFAULT_WORKSPACE && o.defaultRuntime) return { workspaceId, ...o.defaultRuntime() };
      const fp = await fingerprint(workspaceId);
      const hit = cache.get(workspaceId);
      if (hit && hit.fp === fp) return hit.value;
      const config = await Config.create(o.db, o.env, undefined, workspaceId);
      const social = !!(await getConnection(scoped(o.db, workspaceId)));
      const mailbox = (await scoped(o.db, workspaceId).query<MailboxRow>(`SELECT provider, email, from_name, smtp_host, smtp_port FROM mailbox_connections WHERE workspace_id=$WS`))[0] ?? null;
      const value = build(workspaceId, config, dryRunOnly ? null : await profileVoice(workspaceId, config), social, mailbox);
      cache.set(workspaceId, { fp, value });
      return value;
    },
    /** Drop the cached adapters; the next call rebuilds them. Called after every settings write. */
    invalidate(workspaceId: string) { cache.delete(workspaceId); },
    cached(workspaceId: string) { return cache.has(workspaceId); },
  };
}
export type ChannelRegistry = ReturnType<typeof createChannelRegistry>;
