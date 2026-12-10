// People and comment-to-DM records for the social channel (unit 18). A person is found by `attrs.socialIds`.
import { randomUUID } from 'node:crypto';
import type { SocialInfo } from '../channels/zernio.js';
import type { Engine } from '../engine.js';
import type { ScopedDb } from '../tenancy/scope.js';
import type { Lead, SocialChannel } from '../types.js';

/** Both the platform's id and the handle: comments and direct messages do not always carry the same id. */
export function socialIds(s: Pick<SocialInfo, 'platform' | 'userId' | 'username'>): string[] {
  return [`${s.platform}:${s.userId}`, ...(s.username ? [`${s.platform}:@${s.username.toLowerCase()}`] : [])];
}

/** The person with this identity, if we know them. Identities seen now are remembered. */
export async function findSocialLead(engine: Engine, s: SocialInfo): Promise<Lead | null> {
  const ids = socialIds(s);
  const r = await engine.sdb.query<{ id: string }>(
    `SELECT id FROM leads WHERE workspace_id=$WS AND jsonb_exists_any(attrs->'socialIds', $1::text[]) ORDER BY created_at DESC LIMIT 1`, [ids]);
  if (!r[0]) return null;
  const lead = (await engine.getLead(r[0].id))!;
  const known = Array.isArray(lead.attrs.socialIds) ? (lead.attrs.socialIds as string[]) : [];
  const all = [...new Set([...known, ...ids])];
  if (all.length > known.length) {
    await engine.sdb.query(`UPDATE leads SET attrs = attrs || jsonb_build_object('socialIds', $2::jsonb) WHERE workspace_id=$WS AND id=$1`, [lead.id, JSON.stringify(all)]);
    lead.attrs.socialIds = all;
  }
  return lead;
}

/** The latest thing this person wrote or commented: that is what a reply answers. */
export async function latestSocial(db: ScopedDb, leadId: string, channel: SocialChannel): Promise<SocialInfo | null> {
  const r = await db.query<{ social: SocialInfo | null }>(
    `SELECT payload->'social' AS social FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_received' AND channel=$2 ORDER BY id DESC LIMIT 1`, [leadId, channel]);
  return r[0]?.social ?? null;
}

/** Which Zernio profile is this business's. Written only by connect and disconnect. */
export async function getConnection(db: ScopedDb): Promise<string | null> {
  return (await db.query<{ profile_id: string }>(`SELECT profile_id FROM social_connections WHERE workspace_id=$WS`))[0]?.profile_id ?? null;
}
export async function saveConnection(db: ScopedDb, profileId: string, now: Date): Promise<void> {
  await db.query(`INSERT INTO social_connections (workspace_id, profile_id, created_at) VALUES ($WS,$1,$2::timestamptz) ON CONFLICT (workspace_id) DO UPDATE SET profile_id=EXCLUDED.profile_id`, [profileId, now.toISOString()]);
}
export async function removeConnection(db: ScopedDb): Promise<void> {
  await db.query(`DELETE FROM social_connections WHERE workspace_id=$WS`);
}

export interface Automation { id: string; zernioId: string; accountId: string; name: string; platformPostId: string | null; keywords: string[]; matchMode: 'contains' | 'word' | 'exact'; message: string; publicReply: string | null; active: boolean }

const toAutomation = (r: any): Automation => ({ id: r.id, zernioId: r.zernio_id, accountId: r.account_id, name: r.name, platformPostId: r.platform_post_id, keywords: Array.isArray(r.keywords) ? r.keywords : [], matchMode: r.match_mode, message: r.message, publicReply: r.public_reply, active: r.active });

export async function listAutomations(db: ScopedDb): Promise<Automation[]> {
  return (await db.query(`SELECT * FROM social_automations WHERE workspace_id=$WS ORDER BY created_at DESC, id`)).map(toAutomation);
}

export async function addAutomation(db: ScopedDb, a: Omit<Automation, 'id' | 'active'>, now: Date): Promise<string> {
  const id = `sa_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  await db.query(
    `INSERT INTO social_automations (workspace_id, id, zernio_id, account_id, name, platform_post_id, keywords, match_mode, message, public_reply, created_at)
     VALUES ($WS,$1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10::timestamptz)`,
    [id, a.zernioId, a.accountId, a.name, a.platformPostId, JSON.stringify(a.keywords), a.matchMode, a.message, a.publicReply, now.toISOString()]);
  return id;
}

export async function setAutomationActive(db: ScopedDb, id: string, active: boolean): Promise<void> {
  await db.query(`UPDATE social_automations SET active=$2 WHERE workspace_id=$WS AND id=$1`, [id, active]);
}

function matches(a: Automation, text: string): boolean {
  if (!a.keywords.length) return true;
  const t = text.toLowerCase().trim();
  return a.keywords.some((k) => {
    const w = k.toLowerCase().trim();
    if (a.matchMode === 'exact') return t === w;
    if (a.matchMode === 'contains') return t.includes(w);
    return new RegExp(`(^|[^\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'u').test(t);
  });
}

/** The running automation that answers this comment, if any. One for a particular post wins over one for every post. */
export async function coveringAutomation(db: ScopedDb, s: SocialInfo, text: string): Promise<Automation | null> {
  if (s.kind !== 'comment') return null;
  const mine = (await listAutomations(db)).filter((a) => a.active && a.accountId === s.accountId && (!a.platformPostId || a.platformPostId === s.platformPostId || a.platformPostId === s.postId) && matches(a, text));
  return mine.find((a) => a.platformPostId) ?? mine[0] ?? null;
}
