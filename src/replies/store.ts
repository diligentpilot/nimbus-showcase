// Who answers incoming messages (units 11.2 and 11.4). The agent holds name, status, channels and autonomy; reply_settings holds
// what is particular to answering. A responder answers while it runs; another agent only while it runs with "Answer replies" on,
// and only the people it contacted.
import { randomUUID } from 'node:crypto';
import { ALL_DAY, DEFAULT_STOP_RULES, toolsForChannels } from '../agents/model.js';
import { insertAgent, getAgent, saveAgent } from '../agents/store.js';
import type { ScopedDb } from '../tenancy/scope.js';
import type { Channel } from '../types.js';
import { SOCIAL_CHANNELS, type SocialChannel } from '../types.js';

export type Audience = 'everyone' | 'contacts' | 'campaigns';
export type Autonomy = 'asks_first' | 'acts_alone';
export type ReplyChannel = 'email' | 'whatsapp' | SocialChannel;
export const REPLY_CHANNELS: readonly ReplyChannel[] = ['email', 'whatsapp', ...SOCIAL_CHANNELS];
/** Where an agent with no written channel of its own holds conversations. Instagram and Facebook are only answered once the owner adds them. */
const DEFAULT_REPLY_CHANNELS: readonly ReplyChannel[] = ['email', 'whatsapp'];
export const DEFAULT_NEW_PEOPLE = 200;

export interface ReplySetting {
  id: string;
  agentId: string;
  agentName: string;
  /** True for a responder agent; false for another agent's "Answer replies" switch. */
  responder: boolean;
  /** Whether it answers right now. */
  enabled: boolean;
  audience: Audience;
  newPeoplePerDay: number;
  autonomy: Autonomy;
  instructions: string;
  channels: ReplyChannel[];
  bookingLink: string | null;
  startedAt: string | null;
}
/** What can be saved. With `agentId` null it means "the responder": the newest one, made if there is none. */
export interface SettingInput {
  agentId: string | null; enabled: boolean; audience: Audience; newPeoplePerDay: number; autonomy: Autonomy; instructions: string; channels: ReplyChannel[]; bookingLink: string | null;
}

const SELECT = `SELECT s.id, s.agent_id, s.enabled, s.audience, s.new_people_per_day, s.instructions, s.booking_link,
    a.name, a.template, a.status, a.autonomy, a.channels, a.stop_rules, a.started_at
  FROM reply_settings s JOIN agents a ON a.workspace_id=s.workspace_id AND a.id=s.agent_id
 WHERE s.workspace_id=$WS`;
/** The most recently started first, so the first covering responder is the one that answers new people. */
const ORDER = ` ORDER BY a.started_at DESC NULLS LAST, a.created_at DESC, a.id`;

function toSetting(r: any): ReplySetting {
  const responder = r.template === 'responder';
  const live = r.status === 'running' && !r.stop_rules?.archived;
  const written = (Array.isArray(r.channels) ? r.channels : []).filter((c: unknown): c is ReplyChannel => (REPLY_CHANNELS as readonly unknown[]).includes(c));
  return {
    id: r.id, agentId: r.agent_id, agentName: r.name, responder, enabled: responder ? live : live && r.enabled, audience: r.audience,
    newPeoplePerDay: Number(r.new_people_per_day), autonomy: r.autonomy, instructions: r.instructions,
    // an agent that only calls still holds written conversations when its switch is on
    channels: written.length || responder ? written : [...DEFAULT_REPLY_CHANNELS], bookingLink: r.booking_link,
    startedAt: r.started_at ? new Date(r.started_at).toISOString() : null,
  };
}

export async function listSettings(db: ScopedDb): Promise<ReplySetting[]> {
  return (await db.query(SELECT + ORDER)).map(toSetting);
}

/** The setting of one agent, or with null of the responder (the one that answers new people first). */
export async function getSetting(db: ScopedDb, agentId: string | null): Promise<ReplySetting | null> {
  if (agentId === null) {
    const all = (await listSettings(db)).filter((s) => s.responder);
    return all.find((s) => s.enabled) ?? all[0] ?? null;
  }
  const r = await db.query(`${SELECT} AND s.agent_id=$1`, [agentId]);
  return r[0] ? toSetting(r[0]) : null;
}

export async function getSettingById(db: ScopedDb, id: string): Promise<ReplySetting | null> {
  const r = await db.query(`${SELECT} AND s.id=$1`, [id]);
  return r[0] ? toSetting(r[0]) : null;
}

/** Writes the answering part of one agent's setting, creating the row when it has none. */
export async function writeReplyFields(db: ScopedDb, agentId: string, f: Pick<SettingInput, 'enabled' | 'audience' | 'newPeoplePerDay' | 'instructions' | 'bookingLink'>, now: Date): Promise<void> {
  await db.query(
    `INSERT INTO reply_settings (workspace_id, id, agent_id, enabled, audience, new_people_per_day, instructions, booking_link, created_at, updated_at)
     VALUES ($WS,$1,$2,$3,$4,$5,$6,$7,$8::timestamptz,$8::timestamptz)
     ON CONFLICT (workspace_id, agent_id) WHERE agent_id IS NOT NULL
     DO UPDATE SET enabled=EXCLUDED.enabled, audience=EXCLUDED.audience, new_people_per_day=EXCLUDED.new_people_per_day, instructions=EXCLUDED.instructions, booking_link=EXCLUDED.booking_link, updated_at=EXCLUDED.updated_at`,
    [randomUUID(), agentId, f.enabled, f.audience, f.newPeoplePerDay, f.instructions, f.bookingLink, now.toISOString()]);
}

/** A new responder agent (not started unless asked). */
export async function createResponder(db: ScopedDb, o: { name?: string; running: boolean; autonomy: Autonomy; channels: ReplyChannel[] }, now: Date): Promise<string> {
  const id = `ag_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  await insertAgent(db, {
    id, name: o.name ?? 'Responder', template: 'responder', status: o.running ? 'running' : 'paused', autonomy: o.autonomy, goal: 'Answers people who write in',
    schedule: ALL_DAY, channels: o.channels, allowedTools: toolsForChannels(o.channels),
    stopRules: { ...DEFAULT_STOP_RULES, booked: false }, budgetInr: 0,
  }, [], now);
  return id;
}

export async function saveSetting(db: ScopedDb, s: SettingInput, now: Date): Promise<ReplySetting> {
  const agentId = s.agentId ?? (await getSetting(db, null))?.agentId ?? (await createResponder(db, { running: s.enabled, autonomy: s.autonomy, channels: s.channels }, now));
  const agent = (await getAgent(db, agentId))!;
  const responder = agent.template === 'responder';
  if (responder) {
    const status = s.enabled ? 'running' : agent.status === 'draft' ? 'draft' : 'paused';
    await saveAgent(db, { ...agent, status, autonomy: s.autonomy, channels: s.channels, allowedTools: toolsForChannels(s.channels) }, now);
  } else if (s.autonomy !== agent.autonomy) {
    await saveAgent(db, { ...agent, autonomy: s.autonomy }, now); // an outreach agent keeps its own channels: its steps use them
  }
  await writeReplyFields(db, agentId, s, now);
  return (await getSetting(db, agentId))!;
}

const covers = (s: ReplySetting, channel: Channel): channel is ReplyChannel => s.enabled && (s.channels as Channel[]).includes(channel);

async function admits(db: ScopedDb, s: ReplySetting, leadId: string): Promise<boolean> {
  if (s.audience === 'everyone') return true;
  if (s.audience === 'contacts') {
    return (await db.query(`SELECT 1 FROM leads WHERE workspace_id=$WS AND id=$1 AND coalesce(attrs->>'source','') <> 'wrote_in'`, [leadId])).length > 0;
  }
  // campaigns: someone we reached out to; our own replies do not count. For a responder any outreach counts, else only this agent's.
  return (await db.query(
    `SELECT 1 FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind IN ('message_sent','call_placed') AND NOT jsonb_exists(payload, 'replyRunId') AND coalesce(payload->>'intent','') <> 'reply'
       AND ($2::text IS NULL OR payload->>'agentId' = $2) LIMIT 1`, [leadId, s.responder ? null : s.agentId])).length > 0;
}

async function lastSender(db: ScopedDb, leadId: string, channel: Channel | null): Promise<string | null> {
  const r = await db.query<{ agent: string }>(
    `SELECT payload->>'agentId' AS agent FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind IN ('message_sent','call_placed') AND payload->>'agentId' IS NOT NULL
       AND ($2::text IS NULL OR channel = $2) ORDER BY ts DESC, id DESC LIMIT 1`, [leadId, channel]);
  return r[0]?.agent ?? null;
}

/** Who answers this person on this channel, or null: the agent that last contacted them, otherwise a responder. */
export async function settingFor(db: ScopedDb, leadId: string, channel: Channel): Promise<ReplySetting | null> {
  const all = (await listSettings(db)).filter((s) => covers(s, channel));
  if (!all.length) return null;
  const candidates: ReplySetting[] = [];
  for (const agent of [await lastSender(db, leadId, channel), await lastSender(db, leadId, null)]) {
    const s = agent ? all.find((x) => x.agentId === agent) : undefined;
    if (s) candidates.push(s);
  }
  candidates.push(...all.filter((s) => s.responder));
  for (const s of candidates) if (await admits(db, s, leadId)) return s;
  return null;
}

/** Who answers someone who is not on the list yet. */
export async function settingForNewSender(db: ScopedDb, channel: Channel): Promise<ReplySetting | null> {
  return (await listSettings(db)).find((s) => s.responder && s.audience === 'everyone' && covers(s, channel)) ?? null;
}
