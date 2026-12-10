import type { Engine } from '../engine.js';
import { getAgent, getSteps, saveAgent } from './store.js';
import { runAgents } from './runner.js';
import { nextSendOf, whenWords } from './schedule.js';
import type { Autonomy } from './model.js';

// Changing an agent's autonomy (unit 6.8). "Ask me before sending" -> "Send on its own" is the owner's decision to let it send, so the messages it
// had already queued for approval are released through the normal policy gate (audit source 'autonomy_change'). The other direction never touches
// messages that were already sent: it only makes later messages ask first.

export interface AutonomyChange {
  agentId: string; name: string; autonomy: Autonomy; changed: boolean;
  /** Messages that were waiting for approval and were released by this change. */
  released: number; sent: number;
  /** Released messages the sending rules still hold, each with the plain reason and when it can go. */
  held: { person: string; reason: string; until: string; text: string }[];
  text: string;
}

export async function changeAutonomy(engine: Engine, agentId: string, to: Autonomy): Promise<AutonomyChange | null> {
  const db = engine.sdb;
  const now = engine.now();
  const row = await getAgent(db, agentId);
  if (!row) return null;
  const base = { agentId: row.id, name: row.name, autonomy: to, changed: row.autonomy !== to, released: 0, sent: 0, held: [] as AutonomyChange['held'] };
  if (row.autonomy === to) return { ...base, text: `${row.name} was already set to ${to === 'acts_alone' ? 'send on its own' : 'ask you before sending'}.` };
  await saveAgent(db, { ...row, autonomy: to }, now);
  if (to !== 'acts_alone') return { ...base, text: `${row.name} will now ask you before each new message. Messages already sent are not touched.` };

  // Release: each queued approval of THIS agent is closed as the owner's decision, and its person goes back to the step runner, which sends it
  // through the normal policy gate (so a held message shows its reason and time instead of being lost).
  const pending = await db.query<{ lead_id: string; approval_id: string }>(
    `SELECT n.lead_id, n.pending_approval_id AS approval_id FROM agent_enrollments n JOIN approvals p ON p.workspace_id=n.workspace_id AND p.id=n.pending_approval_id
      WHERE n.workspace_id=$WS AND n.agent_id=$1 AND n.state='active' AND p.status='pending'`, [row.id]);
  for (const p of pending) {
    await db.query(`UPDATE approvals SET status='approved', decided_at=$2::timestamptz WHERE workspace_id=$WS AND id=$1 AND status='pending'`, [p.approval_id, now.toISOString()]);
    await db.query(`UPDATE agent_enrollments SET pending_approval_id=NULL, next_run_at=$3::timestamptz, updated_at=$3::timestamptz WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2`, [row.id, p.lead_id, now.toISOString()]);
    await engine.log(p.lead_id, 'note', null, 'system', { text: `Released by the owner: ${row.name} now sends on its own.`, agentEvent: 'approval', agentId: row.id, agentName: row.name, source: 'autonomy_change', approvalId: Number(p.approval_id) });
  }
  // replies waiting for approval (a responder, or any agent that answers) are released too
  const drafts = await db.query<{ id: string }>(
    `SELECT p.id FROM approvals p WHERE p.workspace_id=$WS AND p.status='pending' AND p.id IN (
       SELECT (r.decision->>'approvalId')::bigint FROM reply_runs r JOIN reply_settings s ON s.workspace_id=r.workspace_id AND s.id=r.setting_id
        WHERE r.workspace_id=$WS AND s.agent_id=$1 AND r.decision->>'approvalId' IS NOT NULL)`, [row.id]);
  let repliesSent = 0;
  for (const d of drafts) if (await engine.approve(Number(d.id))) repliesSent++;
  const released = pending.length + drafts.length;
  if (!released) return { ...base, text: `${row.name} will now send on its own. Nothing was waiting for approval.` };

  let sent = 0; const held: AutonomyChange['held'] = [];
  if (row.status === 'running') {
    const before = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_sent' AND payload->>'agentId'=$1`, [row.id]))[0]!.n;
    await runAgents(engine);
    sent = repliesSent + Math.max(0, Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_sent' AND payload->>'agentId'=$1`, [row.id]))[0]!.n) - Number(before));
    const next = await nextSendOf(db, row.id, await getSteps(db, row.id), engine.now(), { ...engine.policy, tz: row.schedule.tz });
    const ids = new Set(pending.map((p) => p.lead_id));
    for (const h of next.holds) if (ids.has(h.leadId)) held.push({ person: h.person, reason: h.reason, until: h.until, text: h.text });
  }
  const plural = (n: number) => `${n} waiting ${n === 1 ? 'message' : 'messages'}`;
  const text = row.status !== 'running'
    ? `${row.name} now sends on its own. I released ${plural(released)}; ${released === 1 ? 'it goes' : 'they go'} out when the agent is started.`
    : `${row.name} now sends on its own. I released ${plural(released)}: ${sent} sent${held.length ? `, ${held.length} held by your sending rules (${held.map((h) => `${h.person}: ${h.reason}, until ${whenWords(h.until, engine.now(), row.schedule.tz)}`).join('; ')})` : ''}.`;
  return { ...base, released, sent, held, text };
}
