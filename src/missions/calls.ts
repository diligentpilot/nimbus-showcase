import { getAgent, getSteps } from '../agents/store.js';
import type { Engine } from '../engine.js';
import { enqueueReply } from '../replies/queue.js';
import { getSetting, type ReplyChannel } from '../replies/store.js';
import { addBoard, runningMissions, type Mission } from './store.js';

// What happens after a mission's call (unit 16). Each call result is dealt with once: the board entry claims it first, so a restart can
// lose a follow-up but can never send two. What the person said is outsiders' words; only the provider's "interest" answer steers anything.

const DAY = 86_400_000;

export async function afterCalls(engine: Engine): Promise<void> {
  for (const m of await runningMissions(engine.sdb)) {
    try { await handle(engine, m); } catch (e) { console.error(`[missions] after-call work for ${m.id} failed:`, String(e)); }
  }
}

async function handle(engine: Engine, m: Mission): Promise<void> {
  if (!m.agentId || !m.approvedAt) return;
  const calls = await engine.sdb.query<{ id: string; lead_id: string; name: string; interest: string }>(
    `SELECT e.id, e.lead_id, l.name, e.payload->'variables'->>'interest' AS interest FROM events e
       JOIN mission_people p ON p.workspace_id=$WS AND p.mission_id=$1 AND p.lead_id=e.lead_id
       JOIN leads l ON l.workspace_id=$WS AND l.id=e.lead_id
      WHERE e.workspace_id=$WS AND e.kind='call_ended' AND e.payload->>'agentId'=$2 AND e.ts >= $3::timestamptz
        AND e.payload->'variables'->>'interest' IN ('interested','not_interested')
        AND NOT EXISTS (SELECT 1 FROM mission_board b WHERE b.workspace_id=$WS AND b.mission_id=$1 AND b.once_key = 'call:' || e.id::text)
      ORDER BY e.id LIMIT 100`, [m.id, m.agentId, m.approvedAt]);
  for (const c of calls) {
    const note = (text: string) => addBoard(engine.sdb, m.id, 'note', text, engine.now(), 'done', `call:${c.id}`);
    if (c.interest === 'not_interested') { await note(`${c.name} said on the call they are not interested, so nothing more is sent to them.`); continue; }
    const lead = await engine.getLead(c.lead_id);
    if (!lead || lead.status === 'BOOKED' || lead.status === 'DNC' || lead.status === 'COMPLETED') continue;
    if (await plannedSoon(engine, m, c.lead_id)) { await note(`${c.name} is interested. The next planned message is their follow-up.`); continue; }
    const setting = await getSetting(engine.sdb, m.agentId);
    const channel: ReplyChannel | null = setting?.enabled
      ? lead.phone && setting.channels.includes('whatsapp') && engine.canSend('whatsapp') ? 'whatsapp' : lead.email && setting.channels.includes('email') && engine.canSend('email') ? 'email' : null
      : null;
    if (!channel) { await note(`${c.name} is interested, but there is no way to follow up in writing (replies off, or no connected channel reaches them).`); continue; }
    if (!(await note(`${c.name} is interested. A written follow-up is being sent.`))) continue;
    if (!(await enqueueReply(engine, { leadId: c.lead_id, channel, triggerEventId: null, dueAt: engine.now(), afterCall: true }))) {
      await addBoard(engine.sdb, m.id, 'task', `Follow up with ${c.name} yourself: no reply setting covers them.`, engine.now(), 'open', `call_ask:${c.id}`);
    }
  }
}

/** The plan already writes to this person within a day: a second follow-up would be one too many. */
async function plannedSoon(engine: Engine, m: Mission, leadId: string): Promise<boolean> {
  const e = (await engine.sdb.query<{ current_step: number; next_run_at: string | null }>(
    `SELECT current_step, next_run_at FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1 AND lead_id=$2 AND state='active'`, [m.agentId, leadId]))[0];
  if (!e?.next_run_at || new Date(e.next_run_at).getTime() - engine.now().getTime() >= DAY) return false;
  const agent = await getAgent(engine.sdb, m.agentId!);
  const step = agent ? (await getSteps(engine.sdb, agent.id))[Number(e.current_step)] : undefined;
  return !!step?.channel && step.channel !== 'voice';
}
