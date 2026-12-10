// People who write in without being on the list (unit 11.2). A responder that answers everyone adds them as contacts; nothing
// else is started for them. Automated mail is never added or answered, so two programs cannot talk to each other.
import type { Engine } from '../engine.js';
import { looksLikeStop } from '../engine.js';
import { isAutomaticReply, type InboundMessage } from '../messaging/intake.js';
import { isSuppressed } from '../policy.js';
import { socialIds } from '../social/store.js';
import type { Lead } from '../types.js';
import { settingForNewSender, type ReplySetting } from './store.js';
import { isSocial } from '../types.js';

const DAY = 24 * 3600 * 1000;
const MACHINE_LOCAL = /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|notifications|bounces?\+.*)$/;
// Stricter stop matcher for unknown senders so ordinary sentences like "I will stop by on Tuesday" do not suppress.
const UNKNOWN_STOP_RE =
  /^\s*(?:stop|please\s+stop|unsubscribe|opt[- ]?out|remove\s+me)\s*[.!]?\s*$|^\s*(?:please\s+)?(?:stop\s+(?:emailing|contacting|messaging|writing|sending)|unsubscribe(?:\s+me)?|remove\s+me(?:\s+from\s+(?:your|this|the)\s+list)?|opt[- ]?out|do\s+not\s+(?:email|contact|message|call)|don'?t\s+(?:email|contact|message|call))\b/i;

export function isExplicitStopRequest(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  return clean.split(/\n+/).some((line) => UNKNOWN_STOP_RE.test(line.trim()));
}

/** Headers that only programs and mailing lists set. */
export function automatedHeaders(h: Record<string, string> | undefined): boolean {
  if (!h) return false;
  const auto = h['auto-submitted']?.trim().toLowerCase();
  if (auto && !auto.startsWith('no')) return true;
  if (/^\s*(bulk|list|junk)\b/i.test(h.precedence ?? '')) return true;
  return !!(h['list-id'] || h['list-unsubscribe']);
}

/** Judged by the sender, the subject and the headers; never by what the body says. */
export function isMachineSender(m: InboundMessage): boolean {
  if (m.channel !== 'email') return false;
  const local = (m.email ?? '').trim().toLowerCase().split('@')[0] ?? '';
  return MACHINE_LOCAL.test(local) || isAutomaticReply(m) || automatedHeaders(m.headers);
}

/** How many new people this responder has taken on in the last 24 hours. */
export async function admittedToday(engine: Engine, setting: ReplySetting): Promise<number> {
  const since = new Date(engine.now().getTime() - DAY).toISOString();
  const r = await engine.sdb.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM leads WHERE workspace_id=$WS AND attrs->>'settingId' = $1 AND attrs->>'admittedAt' > $2`, [setting.id, since]);
  return Number(r[0]!.n);
}

/** False while this person is still waiting because the responder is over its new-person limit. Admits them once there is room. */
export async function takeOn(engine: Engine, leadId: string, setting: ReplySetting): Promise<boolean> {
  const lead = await engine.getLead(leadId);
  if (!lead || lead.attrs?.source !== 'wrote_in' || lead.attrs?.admittedAt) return true;
  if (setting.newPeoplePerDay > 0 && (await admittedToday(engine, setting)) >= setting.newPeoplePerDay) {
    await noteLimit(engine, leadId, setting);
    return false;
  }
  await engine.sdb.query(`UPDATE leads SET attrs = attrs || jsonb_build_object('admittedAt', $2::text, 'settingId', $3::text) WHERE workspace_id=$WS AND id=$1`,
    [leadId, engine.now().toISOString(), setting.id]);
  return true;
}

async function noteLimit(engine: Engine, leadId: string, setting: ReplySetting): Promise<void> {
  const since = new Date(engine.now().getTime() - DAY).toISOString();
  const told = await engine.sdb.query(`SELECT 1 FROM events WHERE workspace_id=$WS AND kind='note' AND payload->>'newPeopleLimit' = $1 AND ts > $2::timestamptz LIMIT 1`, [setting.id, since]);
  if (told.length) return;
  const text = `More than ${setting.newPeoplePerDay} new people wrote in 24 hours. The rest are saved but not answered. To answer more, ask Nimbus to raise the limit for new people.`;
  await engine.log(leadId, 'note', null, 'system', { text, newPeopleLimit: setting.id });
  await engine.notifyOwner(text);
}

/** The new contact for a message from someone unknown, or null when nobody should answer them. */
export async function admitStranger(engine: Engine, m: InboundMessage, opts: { allowWithoutResponder?: boolean } = {}): Promise<Lead | null> {
  const email = m.channel === 'email' ? m.email?.trim().toLowerCase() : undefined;
  const phone = m.channel === 'whatsapp' ? m.phone?.trim() : undefined;
  const social = isSocial(m.channel) ? m.social : undefined;
  if (!email && !phone && !social) return null;
  if (isMachineSender(m)) return null;
  if (opts.allowWithoutResponder ? isExplicitStopRequest(m.text) : looksLikeStop(m.text)) return null;
  const setting = await settingForNewSender(engine.sdb, m.channel);
  if (!setting && !opts.allowWithoutResponder) return null;
  if (await isSuppressed(engine.sdb, { email: email ?? null, phone: phone ?? null } as Lead)) return null;
  const name = (m.name ?? '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || (social?.username ? `@${social.username}` : email ?? phone ?? `Someone on ${social!.platform}`);
  return engine.createLead({
    name,
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
    consent: 'inbound',
    wakeAt: null,
    attrs: {
      source: 'wrote_in',
      ...(setting ? { settingId: setting.id } : {}),
      ...(social ? { socialIds: socialIds(social), socialPlatform: social.platform } : {}),
    },
  });
}
