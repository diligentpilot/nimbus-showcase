import { getAgent, getSteps, saveAgent } from '../agents/store.js';
import { enrollLeadsDetailed, type EnrollResult } from '../agents/runner.js';
import type { Engine } from '../engine.js';
import { addBoard, type Mission } from './store.js';

/** Puts people already on the list into a running mission: its list, its agent's list and the first step. The caller has checked they exist and the mission is running. */
export async function addPeople(engine: Engine, m: Mission, leadIds: string[], why: string): Promise<{ added: number; enrolled: EnrollResult }> {
  const sdb = engine.sdb;
  const now = engine.now();
  const none: EnrollResult = { enrolled: 0, skipped: [], notes: [] };
  const agent = m.agentId ? await getAgent(sdb, m.agentId) : null;
  if (!agent) return { added: 0, enrolled: none };
  const have = new Set((await sdb.query<{ lead_id: string }>(`SELECT lead_id FROM mission_people WHERE workspace_id=$WS AND mission_id=$1`, [m.id])).map((r) => r.lead_id));
  const fresh = [...new Set(leadIds)].filter((x) => !have.has(x));
  if (!fresh.length) return { added: 0, enrolled: none };
  const all = [...have, ...fresh];
  await saveAgent(sdb, { ...agent, stopRules: { ...agent.stopRules, onlyLeads: all } }, now);
  for (const leadId of fresh) await sdb.query(`INSERT INTO mission_people (workspace_id, mission_id, lead_id, added_at) VALUES ($WS,$1,$2,$3::timestamptz) ON CONFLICT DO NOTHING`, [m.id, leadId, now.toISOString()]);
  await sdb.query(`UPDATE missions SET audience_cap=greatest(audience_cap,$2) WHERE workspace_id=$WS AND id=$1`, [m.id, all.length]);
  const enrolled = await enrollLeadsDetailed(engine, agent, await getSteps(sdb, agent.id), fresh);
  await sdb.query(`UPDATE mission_board SET state='done' WHERE workspace_id=$WS AND mission_id=$1 AND kind='task' AND state='open' AND once_key IS NULL`, [m.id]);
  await addBoard(sdb, m.id, 'change', `${why} ${fresh.length} ${fresh.length === 1 ? 'person' : 'people'}.`, now);
  for (const s of enrolled.skipped.slice(0, 5)) await addBoard(sdb, m.id, 'note', `${s.name} could not be started: ${s.reason}.`, now);
  return { added: fresh.length, enrolled };
}
