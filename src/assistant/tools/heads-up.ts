import type { ScopedDb } from '../../tenancy/scope.js';
import { whatsappDailyCap, type PolicyConfig } from '../../policy.js';
import { safeCapacity } from '../../agents/pacing.js';

// The "Heads-up" on the start card (free sending mode): what the owner should know about the REAL audience and the account before launch,
// computed from the database and written with numbers. Information only: nothing here blocks or asks a question. Max 3 lines; each line may
// carry a longer detail that the card keeps collapsed.

export interface HeadsUp { lines: string[]; detail: string[] }

export async function headsUpFor(db: ScopedDb, o: {
  cfg: PolicyConfig; now: Date; channels: ('whatsapp' | 'email' | 'call')[]; leadIds?: string[]; audienceCount: number; whatsappPerPerson: number; honorOptOuts: boolean;
  window?: { from: string; to: string };
}): Promise<HeadsUp | null> {
  const lines: { line: string; detail: string }[] = [];
  const ids = o.leadIds?.length ? o.leadIds : null;
  const scope = ids ? `AND l.id = ANY($1::text[])` : `AND l.status IN ('NEW','ACTIVE')`;
  const p = ids ? [ids] : [];
  const n = async (sql: string) => Number((await db.query(sql, p))[0].n);
  const phone = o.channels.includes('whatsapp') || o.channels.includes('call');
  if (phone) {
    const dnd = await n(`SELECT count(*)::int AS n FROM leads l JOIN dnd_numbers d ON d.workspace_id=l.workspace_id AND d.phone=l.phone WHERE l.workspace_id=$WS ${scope}`);
    if (dnd) lines.push({ line: `${dnd} of these numbers ${dnd === 1 ? 'is' : 'are'} on the do-not-disturb registry.`, detail: 'Messaging or calling registered numbers can break the telecom rules that apply to you. They are included because you decide who to contact.' });
  }
  if (o.channels.includes('whatsapp')) {
    const cold = await n(`SELECT count(*)::int AS n FROM leads l WHERE l.workspace_id=$WS AND l.consent='cold' AND l.phone IS NOT NULL ${scope}`);
    if (cold) lines.push({ line: `${cold} ${cold === 1 ? 'person has' : 'people have'} not been in touch with you before, and WhatsApp may report cold messages as spam.`, detail: 'Cold WhatsApp messages are the most common reason numbers get restricted. Keep the first message short and easy to opt out of.' });
    const cap = await safeCapacity(db, o.cfg, o.now, { mode: 'free' });
    const planned = o.audienceCount * Math.max(1, o.whatsappPerPerson);
    const safe = whatsappDailyCap(o.cfg, o.now);
    if (planned > safe) lines.push({ line: `A new number sending ${planned} messages today is likely to be restricted by WhatsApp; it has sent ${cap.whatsapp.sent} so far and a safe level is about ${safe}.`, detail: 'The safe level grows as the number gets older. Messages go out a few seconds apart; nothing is held back. A restriction can stop the number for days.' });
  }
  const optedOut = await n(`SELECT count(*)::int AS n FROM leads l WHERE l.workspace_id=$WS AND l.status='DNC' ${scope}`);
  if (optedOut) lines.push({ line: o.honorOptOuts ? `${optedOut} ${optedOut === 1 ? 'person has' : 'people have'} asked to stop, so ${optedOut === 1 ? 'they are' : 'they will be'} left out.` : `${optedOut} ${optedOut === 1 ? 'person has' : 'people have'} asked to stop and will be messaged anyway, because honouring opt-outs is off.`, detail: o.honorOptOuts ? 'People who reply STOP are always left out unless you turn that protection off.' : 'Messaging people who asked to stop can get your number or domain restricted, and you are responsible for it.' });
  if (o.window) {
    const hr = (t: string) => Number(t.split(':')[0]);
    if (hr(o.window.from) < o.cfg.windowStartHour || hr(o.window.to) > o.cfg.windowEndHour || o.window.to === '23:59') {
      lines.push({ line: `This agent's hours (${o.window.from} to ${o.window.to}) go outside ${o.cfg.windowStartHour}:00 to ${o.cfg.windowEndHour}:00.`, detail: 'Some rules limit calls and messages to day time, and people are less likely to welcome a night message.' });
    }
  }
  if (!lines.length) return null;
  return { lines: lines.slice(0, 3).map((l) => l.line), detail: lines.map((l) => l.detail) };
}
