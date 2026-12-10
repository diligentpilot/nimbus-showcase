import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Engine } from '../engine.js';
import { normalizeEmail, normalizePhone } from '../cli/import.js';

type Env = Record<string, string | undefined>;

/**
 * Cal.com signs the RAW request body with HMAC-SHA256 using the webhook secret and sends the
 * lowercase hex digest in the `x-cal-signature-256` header (https://cal.com/docs/developing/guides/automation/webhooks).
 */
export function verifyCalcomSignature(rawBody: string, signature: string | undefined, secret: string): boolean {
  if (!signature) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  const got = signature.trim().replace(/^sha256=/i, '').toLowerCase();
  const a = Buffer.from(expected);
  const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface CalcomResult { status: number; body: Record<string, unknown>; }

function str(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && typeof (v as any).value === 'string') return (v as any).value;
  return undefined;
}

export async function handleCalcomWebhook(
  engine: Engine,
  rawBody: string,
  headers: Record<string, string | undefined>,
  env: Env,
  notify?: (t: string) => Promise<void> | void,
): Promise<CalcomResult> {
  const secret = env.CALCOM_WEBHOOK_SECRET;
  if (!secret) return { status: 503, body: { error: 'CALCOM_WEBHOOK_SECRET not configured' } };
  if (!verifyCalcomSignature(rawBody, headers['x-cal-signature-256'], secret)) {
    return { status: 401, body: { error: 'bad signature' } };
  }
  let evt: any;
  try { evt = JSON.parse(rawBody); } catch { return { status: 400, body: { error: 'invalid json' } }; }

  // Cal.com sends a PING on webhook creation; only bookings matter here.
  if (evt?.triggerEvent !== 'BOOKING_CREATED') return { status: 200, body: { ignored: evt?.triggerEvent ?? 'unknown' } };

  const p = evt.payload ?? {};
  const attendees: any[] = Array.isArray(p.attendees) ? p.attendees : [];
  const emails = attendees.map((a) => normalizeEmail(a?.email)).filter(Boolean) as string[];
  const respEmail = normalizeEmail(str(p.responses?.email));
  if (respEmail) emails.push(respEmail);
  const phones = [
    ...attendees.map((a) => a?.phoneNumber),
    str(p.responses?.attendeePhoneNumber), str(p.responses?.phone), str(p.responses?.smsReminderNumber),
  ].map((x) => normalizePhone(str(x))).filter(Boolean) as string[];

  let lead = null;
  for (const e of emails) { lead = await engine.findLead({ email: e }); if (lead) break; }
  if (!lead) for (const ph of phones) { lead = await engine.findLead({ phone: ph }); if (lead) break; }

  if (!lead) {
    await notify?.(`Cal.com booking from an unknown attendee (${emails[0] ?? phones[0] ?? 'no contact'}) at ${p.startTime ?? '?'}. No lead matched.`);
    return { status: 200, body: { matched: false } };
  }
  if (lead.status === 'BOOKED') return { status: 200, body: { matched: true, leadId: lead.id, duplicate: true } };
  await engine.markBooked(lead.id, p.startTime ?? null, 'calcom', { uid: p.uid, title: p.title });
  return { status: 200, body: { matched: true, leadId: lead.id } };
}
