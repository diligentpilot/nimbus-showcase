import type { Db } from '../db.js';
import { Engine, type ApprovalMode } from '../engine.js';
import { DEFAULT_WORKSPACE } from '../tenancy/scope.js';
import { createAgents } from '../agents/index.js';
import { runAgents } from '../agents/runner.js';
import { runTeam, type Finder } from '../missions/team.js';
import { processInbound } from '../messaging/intake.js';
import { hasOwnerSentSince, syncMailbox, type ImapClientFactory } from '../channels/mailbox-imap.js';
import { runReplies } from '../replies/run.js';
import type { LLM } from '../llm/types.js';
import type { ChannelRegistry, WorkspaceChannels } from '../channels/registry.js';
import type { Config } from '../settings/config.js';
import type { PolicyConfig } from '../policy.js';
import type { InboundOpts } from '../inbound.js';
import type { VoiceDelivery } from '../voice/delivery.js';

type Env = Record<string, string | undefined>;

/** One running workspace: its engine plus the config and per-workspace webhook de-dupe state it was built from. */
export interface WorkspaceRuntime {
  workspaceId: string;
  engine: Engine;
  config: Config;
  /** A live view of the workspace's own settings (never the server environment, except for `default`). */
  env: Env;
  policy: PolicyConfig;
  approval: ApprovalMode;
  channels: WorkspaceChannels;
  seen: { ea: Set<string>; sarvam: Set<string> };
}

export interface WorkspaceRuntimeDeps {
  db: Db;
  registry: ChannelRegistry;
  policyFromEnv: (env: Env) => PolicyConfig;
  approvalFromEnv: (env: Env) => ApprovalMode;
  inboundOpts: (env: Env) => InboundOpts;
  now?: () => Date;
  /** Workspace `default`: the engine buildApp owns, used exactly as before. */
  defaultRuntime: () => WorkspaceRuntime;
  /** Sarvam campaign delivery for voice steps (unit 7.1). Absent: voice steps go out one by one. */
  voice?: VoiceDelivery;
  /** The platform's model for replies, shared by every workspace (built from the server settings). */
  replyModel?: LLM;
  /** How the mission team looks for people in a workspace; without it missions never search. */
  missionFinder?: (engine: Engine) => Finder;
  /** Injectable IMAP client factory for tests. */
  imapFactory?: ImapClientFactory;
}

/**
 * Lazily builds and caches one Engine per workspace (its own adapters, policy, approval mode, playbook) and drives the
 * shared scheduler tick. An engine is rebuilt whenever the channel registry hands out a fresh bundle for the workspace
 * (its settings changed: the registry is invalidated by the settings PUT, or its stored settings fingerprint moved).
 */
export function createWorkspaceRuntimeManager(d: WorkspaceRuntimeDeps) {
  const cache = new Map<string, WorkspaceRuntime>();
  const busy = new Set<string>();
  const inflight = new Set<Promise<unknown>>();
  const seenState = new Map<string, WorkspaceRuntime['seen']>();

  const row = async (ws: string) => (await d.db.query<{ id: string; status: string; paused: boolean }>(`SELECT id, status, paused FROM workspaces WHERE id=$1`, [ws]))[0];

  async function get(ws: string): Promise<WorkspaceRuntime> {
    if (ws === DEFAULT_WORKSPACE) return d.defaultRuntime();
    const ch = await d.registry.forWorkspace(ws);
    const hit = cache.get(ws);
    if (hit && hit.channels === ch) {
      // While a workspace is paused its engine runs in "approve everything" mode, so an inbound reply is only queued, never sent.
      hit.engine.setApproval((await row(ws))?.paused ? 'all' : hit.approval);
      return hit;
    }
    const env = ch.config.effectiveEnv();
    const policy = d.policyFromEnv(env);
    // New workspaces send without a per-message approval queue (the owner's brake is each agent's own switch); an explicit saved APPROVAL_MODE still wins.
    const approval: ApprovalMode = env.APPROVAL_MODE ? d.approvalFromEnv(env) : 'off';
    const agents = createAgents(env as NodeJS.ProcessEnv);
    const engine = new Engine({
      db: d.db, workspaceId: ws, adapters: ch.adapters, ...agents,
      ...(d.replyModel ? { replyModel: d.replyModel } : {}),
      policy, approval: (await row(ws))?.paused ? 'all' : approval, playbook: () => ch.config.playbook(), inbound: d.inboundOpts(env),
      ...(d.now ? { now: d.now } : {}),
      ownerAnsweredEmail: async (addr, since) => {
        if (d.registry.dryRunOnly && !d.imapFactory) return false;
        const pw = ch.config.effectiveEnv().MAILBOX_PASSWORD?.trim();
        if (!pw) return false;
        return hasOwnerSentSince(engine, { password: pw, ...(d.imapFactory ? { imapFactory: d.imapFactory } : {}) }, addr, since);
      },
    });
    let seen = seenState.get(ws);
    if (!seen) { seen = { ea: new Set(), sarvam: new Set() }; seenState.set(ws, seen); }
    const rt: WorkspaceRuntime = { workspaceId: ws, engine, config: ch.config, env, policy, approval, channels: ch, seen };
    cache.set(ws, rt);
    return rt;
  }

  /** Workspaces that have anything for the scheduler to do (pending or running wakeups / deferred sends), active and not paused. */
  async function discover(): Promise<string[]> {
    const r = await d.db.query<{ id: string }>(
      `SELECT w.id FROM workspaces w
        WHERE w.id <> $1 AND w.status = 'active' AND NOT w.paused
          AND (EXISTS (SELECT 1 FROM wakeups x WHERE x.workspace_id = w.id AND x.status IN ('pending','running'))
            OR EXISTS (SELECT 1 FROM deferred_sends s WHERE s.workspace_id = w.id AND s.status IN ('pending','running'))
            OR EXISTS (SELECT 1 FROM reply_runs r WHERE r.workspace_id = w.id AND r.status IN ('pending','running'))
            OR EXISTS (SELECT 1 FROM agents a WHERE a.workspace_id = w.id AND a.status = 'running')
            OR EXISTS (SELECT 1 FROM voice_campaigns c WHERE c.workspace_id = w.id AND c.status = 'active'))
        ORDER BY w.id`, [DEFAULT_WORKSPACE]);
    return r.map((x) => x.id);
  }

  async function runOne(ws: string): Promise<number> {
    if (busy.has(ws)) return 0; // that workspace is still working on its previous tick
    busy.add(ws);
    try {
      const w = await row(ws);
      if (!w || w.status !== 'active' || w.paused) return 0;
      const engine = (await get(ws)).engine;
      try { await runReplies(engine); } catch (e) { console.error(`[replies] workspace ${ws} failed:`, String(e)); }
      // saved agents first (they claim new leads before the strategist wakes them); a paused workspace never gets here
      try { await runAgents(engine, d.voice ? { voice: { delivery: d.voice, wsEnv: (await get(ws)).env } } : {}); } catch (e) { console.error(`[agents] workspace ${ws} failed:`, String(e)); }
      try { await runTeam(engine, d.missionFinder ? { find: d.missionFinder(engine) } : {}); } catch (e) { console.error(`[missions] workspace ${ws} failed:`, String(e)); }
      return await engine.runDueWakeups();
    } catch (e) {
      console.error(`[wakeups] workspace ${ws} failed:`, String(e));
      return 0;
    } finally { busy.delete(ws); }
  }

  /** A paused workspace must not keep dialling: pause its live Sarvam campaigns (the scheduler skips paused workspaces, so this is where it happens). */
  async function pauseVoiceOfPausedWorkspaces() {
    if (!d.voice) return;
    const r = await d.db.query<{ id: string }>(`SELECT w.id FROM workspaces w WHERE w.paused AND w.id <> $1 AND EXISTS (SELECT 1 FROM voice_campaigns c WHERE c.workspace_id = w.id AND c.status = 'active')`, [DEFAULT_WORKSPACE]).catch(() => [] as { id: string }[]);
    for (const w of r) { try { await d.voice.reconcile((await get(w.id)).engine, { workspacePaused: true }); } catch (e) { console.error(`[voice] pause failed for ${w.id}:`, String(e)); } }
  }

  async function recoverInbound(): Promise<number> {
    const r = await d.db.query<{ id: string }>(
      `SELECT DISTINCT w.id FROM workspaces w
       JOIN inbound_messages m ON m.workspace_id = w.id
       WHERE w.id <> $1 AND w.status = 'active' AND m.status IN ('received', 'processing')
       ORDER BY w.id`,
      [DEFAULT_WORKSPACE],
    );
    let total = 0;
    for (const w of r) {
      try { total += await processInbound((await get(w.id)).engine); }
      catch (e) { console.error(`[inbound] recovery failed for ${w.id}:`, String(e)); }
    }
    return total;
  }

  /** Poll connected Google/Zoho mailboxes one at a time, isolated per workspace. */
  async function pollMailboxes(): Promise<void> {
    if (d.registry.dryRunOnly && !d.imapFactory) return;
    const rows = await d.db.query<{ workspace_id: string }>(
      `SELECT m.workspace_id FROM mailbox_connections m
       JOIN workspaces w ON w.id = m.workspace_id
       WHERE w.id <> $1 AND w.status = 'active' AND NOT w.paused AND m.status = 'connected'
       ORDER BY coalesce(m.last_checked_at, 'epoch'::timestamptz) ASC, m.workspace_id ASC`,
      [DEFAULT_WORKSPACE],
    ).catch(() => [] as { workspace_id: string }[]);
    for (const r of rows) {
      try {
        const rt = await get(r.workspace_id);
        const pw = rt.env.MAILBOX_PASSWORD?.trim();
        if (!pw) continue;
        await syncMailbox(rt.engine, { password: pw, ...(d.imapFactory ? { imapFactory: d.imapFactory } : {}) });
      } catch (e) {
        console.error(`[mailbox] poll failed for ${r.workspace_id}:`, String(e));
      }
    }
  }

  return {
    get,
    recoverInbound,
    pollMailboxes,
    /** Drop a workspace's cached engine (also drops its channel adapters); the next use rebuilds both. */
    invalidate(ws: string) { cache.delete(ws); d.registry.invalidate(ws); },
    /** The workspace for an inbound webhook key, or null (unknown, rotated away, or suspended). */
    async byWebhookKey(key: string): Promise<{ id: string; paused: boolean } | null> {
      if (!key || key.length > 200) return null;
      const r = (await d.db.query<{ id: string; paused: boolean }>(`SELECT id, paused FROM workspaces WHERE webhook_key=$1 AND status='active' AND id <> $2`, [key, DEFAULT_WORKSPACE]))[0];
      return r ?? null;
    },
    async isPaused(ws: string) { return (await row(ws))?.paused ?? false; },
    async setPaused(ws: string, paused: boolean) { await d.db.query(`UPDATE workspaces SET paused=$2 WHERE id=$1 AND id <> $3`, [ws, paused, DEFAULT_WORKSPACE]); },
    /**
     * One scheduler pass over every non-default workspace with work. Each runs in its own error boundary and its own
     * busy guard, so a slow or failing workspace never stops the others. Resolves when all started runs finish.
     */
    async tick(): Promise<{ ran: string[] }> {
      await pauseVoiceOfPausedWorkspaces();
      await recoverInbound().catch((e) => console.error('[inbound] recovery failed:', String(e)));
      const ids = await discover().catch((e) => { console.error('[wakeups] discovery failed:', String(e)); return [] as string[]; });
      const jobs = ids.map((ws) => { const p = runOne(ws); inflight.add(p); void p.finally(() => inflight.delete(p)); return p; });
      await Promise.all(jobs);
      return { ran: ids };
    },
    async idle() {
      while (inflight.size) await Promise.all([...inflight]);
      await Promise.all([...cache.values()].map((r) => r.engine.idle()));
    },
  };
}
export type WorkspaceRuntimeManager = ReturnType<typeof createWorkspaceRuntimeManager>;
