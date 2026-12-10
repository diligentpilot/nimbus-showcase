// What happens to each thing Zernio tells us about (unit 18).
import type { ZernioEvent } from '../channels/zernio.js';
import type { Engine } from '../engine.js';
import { acceptInbound } from '../messaging/intake.js';
import { admitStranger } from '../replies/strangers.js';
import { ownerWrote } from '../replies/takeover.js';
import { coveringAutomation, findSocialLead, listAutomations } from './store.js';
import { SOCIAL_CHANNELS, type SocialChannel } from '../types.js';

type Received = Extract<ZernioEvent, { kind: 'received' }>;

const inbound = (e: Received) => ({
  channel: e.social.platform, social: e.social, text: e.text, providerMessageId: e.messageId,
  ...(e.name ? { name: e.name } : {}), meta: { provider: 'zernio', social: e.social },
});

/** Saved before Zernio is told we have it. A comment covered by a comment-to-DM automation is noted, not queued for an answer. */
export async function saveSocial(engine: Engine, e: Received): Promise<void> {
  const covered = await coveringAutomation(engine.sdb, e.social, e.text);
  if (!covered) { await acceptInbound(engine, inbound(e)); return; }
  const lead = (await findSocialLead(engine, e.social)) ?? (await admitStranger(engine, inbound(e)));
  if (!lead) return;
  const seen = await engine.sdb.query(`SELECT 1 FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='note' AND payload->>'commentId'=$2 LIMIT 1`, [lead.id, e.messageId]);
  if (!seen.length) await engine.log(lead.id, 'note', e.social.platform, 'in', { text: `Commented "${e.text.slice(0, 200)}". The comment-to-message automation "${covered.name}" answers it.`, commentId: e.messageId });
}

/** Messages and comment replies sent from our account by something other than this reply agent. */
export async function noteSent(engine: Engine, e: Exclude<ZernioEvent, Received>, wait?: () => Promise<void>): Promise<void> {
  if (e.kind === 'own_comment') {
    const r = await engine.sdb.query<{ lead_id: string; channel: SocialChannel }>(
      `SELECT lead_id, channel FROM events WHERE workspace_id=$WS AND kind='message_received' AND channel = ANY($2::text[]) AND payload->'social'->>'commentId'=$1 LIMIT 1`, [e.parentCommentId, [...SOCIAL_CHANNELS]]);
    if (r[0]) await ownerWrote(engine, { leadId: r[0].lead_id, channel: r[0].channel, messageIds: e.ids }, wait);
    return;
  }
  const lead = await findSocialLead(engine, e.social);
  if (!lead) return;
  if (e.automationId || e.via === 'comment_automation') {
    const done = await engine.sdb.query(`SELECT 1 FROM events WHERE workspace_id=$WS AND lead_id=$1 AND kind='message_sent' AND payload->>'externalId'=$2 LIMIT 1`, [lead.id, e.ids[0]]);
    if (done.length) return;
    const name = (await listAutomations(engine.sdb)).find((a) => a.zernioId === e.automationId)?.name;
    await engine.log(lead.id, 'message_sent', e.social.platform, 'out', { body: e.text, externalId: e.ids[0], automation: name ?? true });
    return;
  }
  // Only a person typing takes over. Zernio leaves the field empty for messages typed in the platform's own app.
  if (e.via === null || e.via === 'human') await ownerWrote(engine, { leadId: lead.id, channel: e.social.platform, messageIds: e.ids }, wait);
}
