import type { Db } from '../db.js';

export type Role = 'owner' | 'admin' | 'member' | 'viewer';
export const ROLES: readonly Role[] = ['viewer', 'member', 'admin', 'owner'];
export const ROLE_RANK: Record<Role, number> = { viewer: 1, member: 2, admin: 3, owner: 4 };
export const atLeast = (role: Role, min: Role) => ROLE_RANK[role] >= ROLE_RANK[min];

/** The shared request context (docs/team/BRIEF.md). Every tenant-data handler receives exactly this. */
export interface RequestContext { workspaceId: string; userId: string; role: Role }

export const DEFAULT_WORKSPACE = 'default';

/** Tables whose rows belong to one workspace. A query that touches one of these through a ScopedDb must carry `$WS`. */
export const TENANT_TABLES = [
  'leads', 'events', 'suppression', 'dnd_numbers', 'wakeups', 'approvals', 'bookings', 'research_cache',
  'handoffs', 'deferred_sends', 'settings', 'settings_audit', 'playbook_versions', 'memory_items',
  'agents', 'agent_steps', 'agent_enrollments', 'agent_summaries', 'voice_profiles', 'voice_campaigns', 'voice_attempts',
  'enrichment_runs', 'enrichment_facts',
  'prospect_searches', 'prospect_candidates',
  'usage_events', 'credit_grants', 'credit_ledger', 'credit_usage_daily',
  'inbound_messages', 'outbound_messages',
  'reply_settings', 'reply_runs', 'social_automations', 'social_connections', 'mailbox_connections', 'research_saved', 'research_tasks',
  'missions', 'mission_people', 'mission_plans', 'mission_board', 'mission_changes',
  'chat_conversations', 'chat_messages', 'assistant_pending', 'assistant_created_approvals', 'assistant_audit', 'assistant_usage', 'assistant_agent_drafts', 'assistant_jobs', 'assistant_incidents', 'nimbus_turn_traces', 'assistant_continuations',
] as const;

const TOUCHES_TENANT = new RegExp(`\\b(?:from|join|into|update)\\s+(?:only\\s+)?(?:public\\.)?(?:${TENANT_TABLES.join('|')})\\b`, 'i');

export class UnscopedQueryError extends Error {
  constructor(sql: string) {
    super(`unscoped query on a tenant table (add "workspace_id = $WS"): ${sql.replace(/\s+/g, ' ').trim().slice(0, 160)}`);
  }
}

/**
 * A Db bound to ONE workspace. The placeholder `$WS` expands to the bound workspace id (appended as the last parameter), e.g.
 *   sdb.query('SELECT * FROM leads WHERE workspace_id = $WS AND id = $1', [id])
 * Any statement that touches a tenant table without `$WS` throws UnscopedQueryError, so forgetting the scope fails loudly in
 * tests instead of leaking data. Inserts must write `workspace_id` ($WS); the composite foreign keys (workspace_id, lead_id)
 * reject a row that points at another workspace's lead.
 */
export interface ScopedDb extends Db {
  readonly workspaceId: string;
  /** The underlying unscoped handle. Platform code only (auth, scheduler discovery, migrations); grep for `.raw` in review. */
  readonly raw: Db;
}

export function scoped(db: Db, workspaceId: string): ScopedDb {
  if (!workspaceId) throw new Error('workspaceId is required');
  const already = db as Partial<ScopedDb>;
  if (already.workspaceId !== undefined) {
    if (already.workspaceId !== workspaceId) throw new Error(`refusing to re-scope a db bound to ${already.workspaceId} to ${workspaceId}`);
    return db as ScopedDb;
  }
  return {
    workspaceId,
    raw: db,
    async query<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
      let p = params;
      let text = sql;
      if (/\$WS\b/.test(sql)) {
        p = [...params, workspaceId];
        text = sql.replace(/\$WS\b/g, `$${p.length}`);
      } else if (TOUCHES_TENANT.test(sql)) throw new UnscopedQueryError(sql);
      return db.query<T>(text, p);
    },
    async exec() { throw new Error('exec() is not available on a scoped db (multi-statement SQL cannot be scoped)'); },
    async close() { /* the owner of the raw handle closes it */ },
  };
}

/** Legacy bridge: a plain Db means the 'default' workspace; a ScopedDb stays as it is. Used by modules that predate tenancy. */
export function ws(db: Db): ScopedDb {
  const already = db as Partial<ScopedDb>;
  return already.workspaceId !== undefined ? (db as ScopedDb) : scoped(db, DEFAULT_WORKSPACE);
}
