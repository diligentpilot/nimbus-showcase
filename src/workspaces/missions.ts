import { scoped } from '../tenancy/scope.js';
import { undoChange } from '../missions/changes.js';
import { changeMission, getMission, listMissions, markDone, missionDetail, missionView, settle, type ChangeResult } from '../missions/store.js';
import type { DataRequest, DataResult, WorkspaceDataDeps } from './data.js';

// Mission routes (unit 14), mounted by data.ts under /api/v1/workspaces/:id/missions. Auth, membership, CSRF and the role gate
// (viewer read, member change) come from routes.ts and data.ts. A mission is created only by asking Nimbus and approving its card.

const ok = (body: unknown): DataResult => ({ status: 200, body });
const fail = (status: number, error: string): DataResult => ({ status, body: { error } });
const STATUS: Record<Exclude<ChangeResult, { ok: true }>['error'], number> = { not_found: 404, not_in_mission: 404, ended: 409, not_started: 409, no_agent: 409, counted_automatically: 409 };

export async function missionRoutes(d: WorkspaceDataDeps, req: DataRequest, now: Date): Promise<DataResult> {
  const db = scoped(d.db, req.wid);
  const [id, action, leadId, last] = req.rest;
  if (!id) {
    if (req.method !== 'GET') return fail(405, 'method_not_allowed');
    const out = [];
    for (const m of await listMissions(db)) out.push(await missionView(db, await settle(db, m, now), now));
    return ok({ missions: out });
  }
  if (!action) {
    if (req.method !== 'GET') return fail(405, 'method_not_allowed');
    const m = await getMission(db, id);
    return m ? ok({ mission: await missionDetail(db, await settle(db, m, now), now) }) : fail(404, 'not_found');
  }
  if (req.method !== 'POST') return fail(405, 'method_not_allowed');
  if (action === 'changes' && last === 'undo' && req.rest.length === 4) {
    const u = await undoChange(db, id, Number(leadId) || 0, now);
    if (!u.ok) return fail(u.error === 'not_found' ? 404 : 409, u.error);
    await d.audit(req.wid, req.actor, 'mission.undo_change', { type: 'mission', id });
    return ok({ mission: await missionDetail(db, (await getMission(db, id))!, now) });
  }
  const r = (action === 'pause' || action === 'resume' || action === 'stop') && req.rest.length === 2 ? await changeMission(db, id, action, now)
    : action === 'people' && last === 'done' && req.rest.length === 4 ? await markDone(db, id, leadId!, now)
      : null;
  if (!r) return fail(404, 'not_found');
  if (!r.ok) return fail(STATUS[r.error], r.error);
  await d.audit(req.wid, req.actor, `mission.${action === 'people' ? 'mark_done' : action}`, { type: 'mission', id });
  return ok({ mission: await missionDetail(db, r.mission, now) });
}
