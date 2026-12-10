import { getAgent, saveAgent } from '../agents/store.js';
import type { ScopedDb } from '../tenancy/scope.js';
import { daysBetween, goalLine, localDay, type EndedReason, type Estimate, type MissionStatus, type OutcomeKind, type PlanDoc, type Progress } from './model.js';

// Missions in the database (unit 14). Every statement carries $WS. Progress is always counted from the records, never stored.

export interface Mission {
  id: string; userId: string; name: string; outcome: OutcomeKind; outcomeLabel: string; target: number | null; deadline: string | null; tz: string;
  audience: string; audienceCap: number; offer: string; status: MissionStatus; endedReason: EndedReason | null; agentPlan: unknown; estimate: Estimate;
  agentId: string | null; createdAt: string; approvedAt: string | null; endedAt: string | null;
  find: { query: string; location: string } | null; findHold: string | null; emptySearches: number; changedDay: string | null;
  lastReview: { contacted: number; replied: number; booked: number } | null;
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const COLS = `*, to_char(deadline, 'YYYY-MM-DD') AS deadline_day, to_char(changed_day, 'YYYY-MM-DD') AS changed_on`;
const toMission = (r: any): Mission => ({
  id: r.id, userId: r.user_id, name: r.name, outcome: r.outcome, outcomeLabel: r.outcome_label, target: r.target === null ? null : Number(r.target), deadline: r.deadline_day ?? null, tz: r.tz,
  audience: r.audience, audienceCap: Number(r.audience_cap), offer: r.offer, status: r.status, endedReason: r.ended_reason ?? null, agentPlan: r.agent_plan, estimate: r.estimate,
  agentId: r.agent_id ?? null, createdAt: iso(r.created_at)!, approvedAt: iso(r.approved_at), endedAt: iso(r.ended_at),
  find: r.find ?? null, findHold: r.find_hold ?? null, emptySearches: Number(r.empty_searches ?? 0), changedDay: r.changed_on ?? null, lastReview: r.last_review ?? null,
});

export async function getMission(db: ScopedDb, id: string): Promise<Mission | null> {
  const r = await db.query(`SELECT ${COLS} FROM missions WHERE workspace_id=$WS AND id=$1`, [id]);
  return r[0] ? toMission(r[0]) : null;
}
/** Approved missions, newest first. Plans not yet approved are not missions to the owner. */
export async function listMissions(db: ScopedDb): Promise<Mission[]> {
  return (await db.query(`SELECT ${COLS} FROM missions WHERE workspace_id=$WS AND status <> 'draft' ORDER BY created_at DESC, id LIMIT 100`)).map(toMission);
}

/** With a `once` key the entry is written only if the mission has none with that key. True when it was written. */
export async function addBoard(db: ScopedDb, missionId: string, kind: 'task' | 'decision' | 'change' | 'note', text: string, now: Date, state: 'open' | 'done' = 'done', once: string | null = null): Promise<boolean> {
  const r = await db.query(`INSERT INTO mission_board (workspace_id, mission_id, kind, text, state, created_at, once_key) VALUES ($WS,$1,$2,$3,$4,$5::timestamptz,$6) ON CONFLICT DO NOTHING RETURNING id`, [missionId, kind, text.slice(0, 500), state, now.toISOString(), once]);
  return r.length > 0;
}
export async function board(db: ScopedDb, missionId: string): Promise<{ kind: string; text: string; state: string; at: string }[]> {
  return (await db.query(`SELECT kind, text, state, created_at FROM mission_board WHERE workspace_id=$WS AND mission_id=$1 ORDER BY id DESC LIMIT 200`, [missionId]))
    .reverse().map((r: any) => ({ kind: r.kind, text: r.text, state: r.state, at: iso(r.created_at)! }));
}
export async function latestPlan(db: ScopedDb, missionId: string): Promise<(PlanDoc & { version: number }) | null> {
  const r = await db.query(`SELECT version, plan FROM mission_plans WHERE workspace_id=$WS AND mission_id=$1 ORDER BY version DESC LIMIT 1`, [missionId]);
  return r[0] ? { ...(r[0].plan as PlanDoc), version: Number(r[0].version) } : null;
}
export async function newPlan(db: ScopedDb, m: Mission, reason: string, change: (p: PlanDoc) => PlanDoc, now: Date): Promise<void> {
  const cur = await latestPlan(db, m.id);
  if (!cur) return;
  const { version, ...doc } = cur;
  await db.query(`INSERT INTO mission_plans (workspace_id, mission_id, version, plan, reason, created_at) VALUES ($WS,$1,$2,$3::jsonb,$4,$5::timestamptz) ON CONFLICT DO NOTHING`,
    [m.id, version + 1, JSON.stringify(change(doc)), reason.slice(0, 300), now.toISOString()]);
}
/** The team's changes to its messages, newest first, in the owner's words. */
export async function listChanges(db: ScopedDb, missionId: string) {
  return (await db.query(`SELECT * FROM mission_changes WHERE workspace_id=$WS AND mission_id=$1 ORDER BY id DESC LIMIT 50`, [missionId])).map((r: any) => ({
    id: Number(r.id), kind: r.kind as 'wording' | 'timing', message: Number(r.step_no), state: r.state as 'trying' | 'kept' | 'reverted' | 'applied' | 'undone', reason: r.reason as string, result: r.result as string, at: iso(r.created_at)!,
    was: (r.kind === 'wording' ? r.before.body : `${Math.round(r.before.delayMinutes / 1440)} days`) as string, now: (r.kind === 'wording' ? r.after.body : `${Math.round(r.after.delayMinutes / 1440)} days`) as string,
    canUndo: ['trying', 'applied', 'kept'].includes(r.state),
  }));
}
export async function missionPeople(db: ScopedDb, missionId: string): Promise<{ id: string; name: string; done: boolean; booked: boolean }[]> {
  return (await db.query(`SELECT p.lead_id, l.name, p.achieved_at, l.status FROM mission_people p JOIN leads l ON l.workspace_id=$WS AND l.id=p.lead_id WHERE p.workspace_id=$WS AND p.mission_id=$1 ORDER BY p.added_at, l.name LIMIT 500`, [missionId]))
    .map((r: any) => ({ id: r.lead_id, name: r.name, done: !!r.achieved_at, booked: r.status === 'BOOKED' }));
}

/** One row per person and channel that failed: $3 is when the mission was approved. Unanswered calls and unconfirmed sends are not failures. */
const UNDELIVERED = `SELECT e.lead_id, 'email'::text AS channel FROM events e WHERE e.workspace_id=$WS AND e.kind='note' AND e.payload->>'text' LIKE 'Email bounced%' AND e.ts >= $3::timestamptz
  UNION SELECT e.lead_id, e.channel FROM events e WHERE e.workspace_id=$WS AND e.kind='error' AND e.channel IS NOT NULL AND jsonb_exists(e.payload,'action') AND e.payload->>'error' <> 'unconfirmed send result' AND e.ts >= $3::timestamptz
    AND NOT EXISTS (SELECT 1 FROM events s WHERE s.workspace_id=$WS AND s.lead_id=e.lead_id AND s.channel=e.channel AND s.kind IN ('message_sent','call_placed') AND s.id > e.id)
  UNION SELECT e.lead_id, 'voice' FROM events e WHERE e.workspace_id=$WS AND e.kind='call_ended' AND e.payload->>'outcome'='failed' AND e.ts >= $3::timestamptz
    AND NOT EXISTS (SELECT 1 FROM events s WHERE s.workspace_id=$WS AND s.lead_id=e.lead_id AND s.kind='call_ended' AND s.payload->>'outcome'='answered' AND s.id > e.id)`;

/** How many of the mission's people failed on each channel. */
export async function undeliveredByChannel(db: ScopedDb, m: Mission): Promise<{ channel: string; people: number }[]> {
  // the first two parameters keep the numbering the shared query expects
  return (await db.query<{ channel: string; people: number }>(
    `SELECT u.channel, count(DISTINCT u.lead_id)::int AS people FROM (${UNDELIVERED}) u JOIN mission_people p ON p.workspace_id=$WS AND p.mission_id=$1 AND p.lead_id=u.lead_id WHERE $2::text IS NOT NULL GROUP BY u.channel ORDER BY 2 DESC, 1`,
    [m.id, m.agentId ?? '', m.approvedAt ?? m.createdAt])).map((r) => ({ channel: r.channel, people: Number(r.people) }));
}

export async function runningMissions(db: ScopedDb): Promise<Mission[]> {
  return (await db.query(`SELECT ${COLS} FROM missions WHERE workspace_id=$WS AND status='running' ORDER BY created_at, id`)).map(toMission);
}

/** Counted from the records of the mission's own people, since it was approved. Contact means a message or call by the mission's agent. */
export async function progressOf(db: ScopedDb, m: Mission, now: Date): Promise<Progress> {
  const since = m.approvedAt ?? now.toISOString();
  const r = (await db.query<Record<string, number>>(
    `WITH p AS (SELECT lead_id, achieved_at FROM mission_people WHERE workspace_id=$WS AND mission_id=$1),
     c AS (SELECT p.lead_id, min(e.ts) AS first FROM p JOIN events e ON e.workspace_id=$WS AND e.lead_id=p.lead_id AND e.kind IN ('message_sent','call_placed') AND e.payload->>'agentId'=$2 AND NOT jsonb_exists(e.payload,'replyRunId') AND e.ts >= $3::timestamptz GROUP BY p.lead_id)
     SELECT (SELECT count(*) FROM p)::int AS people,
       (SELECT count(*) FROM c)::int AS contacted,
       (SELECT count(*) FROM c WHERE EXISTS (SELECT 1 FROM events e WHERE e.workspace_id=$WS AND e.lead_id=c.lead_id AND e.kind='message_received' AND e.ts >= c.first))::int AS replied,
       (SELECT count(*) FROM p WHERE EXISTS (SELECT 1 FROM events e WHERE e.workspace_id=$WS AND e.lead_id=p.lead_id AND e.kind='booked' AND e.ts >= $3::timestamptz))::int AS booked,
       (SELECT count(*) FROM p WHERE EXISTS (SELECT 1 FROM events e WHERE e.workspace_id=$WS AND e.lead_id=p.lead_id AND e.kind='dnc' AND e.ts >= $3::timestamptz))::int AS stopped,
       (SELECT count(*) FROM p WHERE EXISTS (SELECT 1 FROM (${UNDELIVERED}) u WHERE u.lead_id=p.lead_id))::int AS undelivered,
       (SELECT count(*) FROM p WHERE achieved_at IS NOT NULL)::int AS marked`,
    [m.id, m.agentId ?? '', since]))[0]!;
  const n = (k: string) => Number(r[k]);
  return {
    people: n('people'), contacted: n('contacted'), replied: n('replied'), booked: n('booked'), stopped: n('stopped'), undelivered: n('undelivered'),
    achieved: m.outcome === 'bookings' ? n('booked') : m.outcome === 'replies' ? n('replied') : n('marked'),
    target: m.target, daysLeft: m.deadline ? Math.max(0, daysBetween(localDay(now, m.tz), m.deadline)) : null,
  };
}

async function setAgent(db: ScopedDb, agentId: string | null, status: 'running' | 'paused', now: Date): Promise<boolean> {
  const a = agentId ? await getAgent(db, agentId) : null;
  if (!a) return false;
  if (a.status !== status) await saveAgent(db, { ...a, status }, now);
  return true;
}

async function endMission(db: ScopedDb, m: Mission, reason: EndedReason, now: Date): Promise<void> {
  // the status is rechecked in the UPDATE, so a mission ends once
  const r = await db.query(`UPDATE missions SET status='ended', ended_reason=$2, ended_at=$3::timestamptz WHERE workspace_id=$WS AND id=$1 AND status IN ('running','paused') RETURNING id`, [m.id, reason, now.toISOString()]);
  if (!r.length) return;
  await setAgent(db, m.agentId, 'paused', now);
  await db.query(`UPDATE mission_changes SET state='reverted', result='The mission ended before this could be judged, so the original stays.', decided_at=$2::timestamptz WHERE workspace_id=$WS AND mission_id=$1 AND state='trying'`, [m.id, now.toISOString()]);
  const p = await progressOf(db, m, now);
  const why = reason === 'target_reached' ? 'The target was reached.' : reason === 'deadline_passed' ? 'The deadline passed.' : 'You stopped it.';
  await addBoard(db, m.id, 'decision', `Mission ended. ${why} Result: ${p.achieved}${p.target ? ` of ${p.target}` : ''} ${m.outcomeLabel}; ${p.contacted} of ${p.people} people contacted, ${p.replied} replied, ${p.stopped} asked to stop, ${p.undelivered} could not be reached.`, now);
}

/** The agent is where the work happens, so the mission follows it: people put on it another way count, and so does pausing or starting it from the Agents page. */
async function followAgent(db: ScopedDb, m: Mission, now: Date): Promise<Mission> {
  await db.query(
    `INSERT INTO mission_people (workspace_id, mission_id, lead_id, added_at) SELECT $WS, $1, lead_id, enrolled_at FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$2 ON CONFLICT DO NOTHING`,
    [m.id, m.agentId ?? '']);
  const a = m.agentId ? await getAgent(db, m.agentId) : null;
  const status: MissionStatus = a?.status === 'running' ? 'running' : 'paused';
  if (status === m.status) return m;
  const r = await db.query(`UPDATE missions SET status=$2 WHERE workspace_id=$WS AND id=$1 AND status=$3 RETURNING id`, [m.id, status, m.status]);
  if (r.length) await addBoard(db, m.id, 'note', !a ? 'Its agent was deleted, so the mission is paused.' : status === 'paused' ? 'Paused because its agent was paused.' : 'Running again because its agent was started.', now);
  return (await getMission(db, m.id))!;
}

/** Brings a live mission up to date, and ends it when the target is reached or the last day is over. Safe to call any time. */
export async function settle(db: ScopedDb, mission: Mission, now: Date): Promise<Mission> {
  // no agent yet means it is being launched this very moment
  if ((mission.status !== 'running' && mission.status !== 'paused') || !mission.agentId) return mission;
  const m = await followAgent(db, mission, now);
  const p = await progressOf(db, m, now);
  const reason: EndedReason | null = m.target && p.achieved >= m.target ? 'target_reached' : m.deadline && localDay(now, m.tz) > m.deadline ? 'deadline_passed' : null;
  if (!reason) return m;
  await endMission(db, m, reason, now);
  return (await getMission(db, m.id))!;
}
export async function settleAll(db: ScopedDb, now: Date): Promise<void> {
  for (const r of await db.query(`SELECT ${COLS} FROM missions WHERE workspace_id=$WS AND status IN ('running','paused')`)) await settle(db, toMission(r), now);
}

export type ChangeResult = { ok: true; mission: Mission } | { ok: false; error: 'not_found' | 'ended' | 'not_started' | 'no_agent' | 'counted_automatically' | 'not_in_mission' };

export async function changeMission(db: ScopedDb, id: string, action: 'pause' | 'resume' | 'stop', now: Date): Promise<ChangeResult> {
  let m = await getMission(db, id);
  if (!m) return { ok: false, error: 'not_found' };
  if (m.status === 'draft') return { ok: false, error: 'not_started' };
  m = await settle(db, m, now);
  if (m.status === 'ended') return { ok: false, error: 'ended' };
  if (action === 'stop') await endMission(db, m, 'stopped_by_owner', now);
  else {
    const status = action === 'pause' ? 'paused' : 'running';
    if (m.status !== status) {
      if (!(await setAgent(db, m.agentId, status, now)) && status === 'running') return { ok: false, error: 'no_agent' };
      await db.query(`UPDATE missions SET status=$2 WHERE workspace_id=$WS AND id=$1`, [id, status]);
      await addBoard(db, id, 'decision', action === 'pause' ? 'Paused by you. Nothing is sent or answered while paused.' : 'Resumed by you.', now);
    }
  }
  return { ok: true, mission: (await getMission(db, id))! };
}

/** The owner says this person achieved the result (only for results that cannot be counted from the records). */
export async function markDone(db: ScopedDb, id: string, leadId: string, now: Date): Promise<ChangeResult> {
  const m = await getMission(db, id);
  if (!m || m.status === 'draft') return { ok: false, error: m ? 'not_started' : 'not_found' };
  if (m.outcome !== 'marked') return { ok: false, error: 'counted_automatically' };
  if (m.status === 'ended') return { ok: false, error: 'ended' };
  const r = await db.query(`UPDATE mission_people SET achieved_at=coalesce(achieved_at,$3::timestamptz) WHERE workspace_id=$WS AND mission_id=$1 AND lead_id=$2 RETURNING lead_id`, [id, leadId, now.toISOString()]);
  if (!r.length) return { ok: false, error: 'not_in_mission' };
  return { ok: true, mission: await settle(db, m, now) };
}

/** Everything the owner sees about one mission. */
export async function missionView(db: ScopedDb, m: Mission, now: Date) {
  return {
    id: m.id, name: m.name, status: m.status, endedReason: m.endedReason, goal: goalLine(m), outcome: { kind: m.outcome, label: m.outcomeLabel }, target: m.target, deadline: m.deadline,
    audience: m.audience, audienceCap: m.audienceCap, offer: m.offer, estimate: m.estimate, agentId: m.agentId, createdAt: m.createdAt, approvedAt: m.approvedAt, endedAt: m.endedAt,
    progress: await progressOf(db, m, now),
  };
}
export async function missionDetail(db: ScopedDb, m: Mission, now: Date) {
  return { ...(await missionView(db, m, now)), plan: await latestPlan(db, m.id), board: await board(db, m.id), changes: await listChanges(db, m.id), people: await missionPeople(db, m.id) };
}
