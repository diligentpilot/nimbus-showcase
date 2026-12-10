import { getAgent } from '../agents/store.js';
import type { Db } from '../db.js';
import type { Engine } from '../engine.js';
import type { Finder } from '../missions/team.js';
import type { Role } from '../workspaces/permissions.js';
import { backgroundContext } from './background-context.js';
import type { AssistantServices } from './services.js';
import { PROSPECTING_TOOLS } from './tools/prospecting.js';

// The mission researcher (unit 15). It uses Nimbus's own search and add tools, so the daily caps, duplicate and opt-out checks and
// credit records are exactly the same. It runs as the person who approved the mission, with the role they have today.

export function missionFinder(d: { db: Db; services: AssistantServices; now?: () => Date }, engine: Engine): Finder {
  const tool = (name: string) => PROSPECTING_TOOLS.find((t) => t.name === name)!;
  return async (m, want) => {
    const r = await d.db.query<{ role: Role }>(`SELECT role FROM memberships WHERE workspace_id=$1 AND user_id=$2`, [engine.workspaceId, m.userId]);
    const role = r[0]?.role;
    if (!role || role === 'viewer') return { leadIds: [], hold: 'The person who approved this mission can no longer add people, so I have stopped searching.' };
    const ctx = backgroundContext({ db: d.db, engine, userId: m.userId, role, services: d.services, now: d.now ?? (() => engine.now()) });
    const find = tool('find_prospects');
    const found = (await find.execute(find.input.parse({ query: m.find!.query, location: m.find!.location, count: want }), ctx)) as { searchId: string };
    // only strong matches ("maybe" is for the owner to judge) that at least one of the plan's channels can reach
    const channels = (m.agentId ? await getAgent(engine.sdb, m.agentId) : null)?.channels ?? [];
    const ids = (await engine.sdb.query<{ id: string }>(
      `SELECT id FROM prospect_candidates WHERE workspace_id=$WS AND search_id=$1 AND selected AND match='yes'
         AND (($3::boolean AND email IS NOT NULL) OR ($4::boolean AND contactability->>'whatsapp'='true') OR ($5::boolean AND contactability->>'call'='true'))
       ORDER BY rank LIMIT $2`, [found.searchId, want, channels.includes('email'), channels.includes('whatsapp'), channels.includes('call')])).map((x) => x.id);
    if (!ids.length) return { leadIds: [] };
    const add = tool('add_prospects');
    const added = (await add.execute(add.input.parse({ searchId: found.searchId, candidateIds: ids }), ctx)) as { leadIds: string[] };
    return { leadIds: added.leadIds };
  };
}
