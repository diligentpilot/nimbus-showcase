import type { Db } from '../db.js';
import type { Engine } from '../engine.js';
import type { Role } from '../workspaces/permissions.js';
import { GtmRepo } from './repo.js';
import type { AssistantServices } from './services.js';
import type { ToolContext } from './tools/registry.js';

/** A tool context for work nobody is chatting through: the same tools, caps and records, as a named person with a named role. */
export function backgroundContext(o: { db: Db; engine: Engine; userId: string; role: Role; services: AssistantServices; now: () => Date }): ToolContext {
  return {
    db: o.db, workspaceId: o.engine.workspaceId, userId: o.userId, role: o.role, signal: new AbortController().signal, conversationId: 'background', now: o.now,
    repo: new GtmRepo(o.db, o.engine.workspaceId), services: o.services,
    engine: async () => o.engine,
    runtime: async () => { throw new Error('not available in background work'); },
    emitBlock: () => undefined,
    turn: { createdApprovals: new Set() },
    guard: { created: () => undefined, flag: () => undefined, consume: () => false, isFlagged: () => false },
  };
}
