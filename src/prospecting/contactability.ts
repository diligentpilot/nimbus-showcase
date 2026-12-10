import type { PhoneCandidate } from '../research/contacts.js';
import { normalizePhoneKey } from './dedupe.js';
import type {
  ContactabilityAssessment,
  ContactabilitySummary,
  IndiaPhoneKind,
  ProspectCandidate,
} from './types.js';

const EMAIL_VALID_RE = /^[^\s@<>'"\\]+@[^\s@<>'"\\]+\.[^\s@<>'"\\]+$/;
// Explicit India STD-grouped landlines whose STD codes start [6-8] (e.g. Bengaluru 080, Ahmedabad 079, Nagpur 0712),
// which would otherwise match the 10-digit [6-9]\d{9} mobile pattern if separators were stripped first.
const FORMATTED_HIGH_STD_LANDLINE_RE =
  /^\s*(?:\+?91[\s-]+|0)(?:(?:79|80)[\s-]+\d[\d\s-]{6,9}|[6-8]\d{2,3}[\s-]+[2-6](?:\d[\s-]*){5,6})$/;

export function classifyIndiaPhone(phone: string | null | undefined): {
  kind: IndiaPhoneKind;
  whatsapp: boolean;
  call: boolean;
} {
  const trimmed = typeof phone === 'string' ? phone.trim() : '';
  if (!trimmed) return { kind: 'none', whatsapp: false, call: false };

  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 7) return { kind: 'none', whatsapp: false, call: false };

  // Reject clearly non-Indian international numbers from being labelled Indian mobile/landline.
  if (trimmed.startsWith('+') && !trimmed.startsWith('+91')) {
    return digits.length <= 15
      ? { kind: 'other', whatsapp: false, call: true }
      : { kind: 'none', whatsapp: false, call: false };
  }

  let national = '';
  if (digits.startsWith('091')) national = digits.slice(3);
  else if (digits.startsWith('91') && digits.length >= 12) national = digits.slice(2);
  else if (digits.startsWith('0')) national = digits.slice(1);
  else national = digits;

  // Check explicit [6-8]-prefixed STD landline formats (e.g. 080-23456789, +91 79 2658 1234) before the mobile check.
  if (FORMATTED_HIGH_STD_LANDLINE_RE.test(trimmed) && /^[6-8]\d{9}$/.test(national)) {
    return { kind: 'landline', whatsapp: false, call: true };
  }

  // Indian mobile: 10 digits starting 6..9, optionally prefixed with 0, +91, 91, or 091.
  if (/^(?:091|91|0)?[6-9]\d{9}$/.test(digits)) {
    return { kind: 'mobile', whatsapp: true, call: true };
  }

  // Indian STD landline: leading 0 or +91/91 followed by 8..11 national digits starting [1-9] (excluding mobiles above).
  const stdNational =
    digits.startsWith('091') || digits.startsWith('0') || (digits.startsWith('91') && digits.length >= 10)
      ? national
      : '';
  if (/^[1-9]\d{7,10}$/.test(stdNational)) {
    return { kind: 'landline', whatsapp: false, call: true };
  }

  if (digits.length <= 15) {
    return { kind: 'other', whatsapp: false, call: true };
  }
  return { kind: 'none', whatsapp: false, call: false };
}

export function assessCandidateContactability(
  candidate: Pick<ProspectCandidate, 'phone'>,
  opts: {
    websiteEmail?: string | null;
    websiteEmailInfo?: { freeMailbox: boolean; source: 'mailto' | 'page_text'; pageUrl: string } | null;
    websitePhones?: PhoneCandidate[];
  } = {},
): ContactabilityAssessment {
  const listingPhone = typeof candidate.phone === 'string' && candidate.phone.trim() ? candidate.phone.trim() : null;
  const listing = classifyIndiaPhone(listingPhone);
  const listingUsable = listing.kind !== 'none';

  // Numbers the company publishes on its own site. A wa.me / api.whatsapp.com number is a confirmed WhatsApp number.
  const sitePhones = opts.websitePhones ?? [];
  const wa = sitePhones.find((p) => p.whatsapp) ?? null;
  const other = sitePhones.find((p) => !p.whatsapp) ?? null;
  const listingKey = listingUsable ? normalizePhoneKey(listingPhone) : null;
  const waIsListing = !!(wa && listingKey && normalizePhoneKey(wa.number) === listingKey);

  // Which number becomes the person's phone: the listing phone, unless there is none, or it cannot do WhatsApp and a confirmed WhatsApp number exists.
  let chosen: { number: string; source: 'listing' | 'website'; method: PhoneCandidate['source'] | null; url: string | null } | null = null;
  if (listingUsable && !(wa && !waIsListing && !listing.whatsapp)) chosen = { number: listingPhone!, source: 'listing', method: null, url: null };
  else if (wa) chosen = { number: wa.number, source: 'website', method: wa.source, url: wa.pageUrl };
  else if (other && !listingUsable) chosen = { number: other.number, source: 'website', method: other.source, url: other.pageUrl };
  else if (listingUsable) chosen = { number: listingPhone!, source: 'listing', method: null, url: null };

  const chosenKey = chosen ? normalizePhoneKey(chosen.number) : null;
  const altCandidates = [listingUsable ? listingPhone! : null, wa?.number ?? null, other?.number ?? null].filter((n): n is string => !!n && normalizePhoneKey(n) !== chosenKey);
  const phone = classifyIndiaPhone(chosen?.number);
  const whatsappConfirmed = !!wa;
  const whatsapp = phone.whatsapp || whatsappConfirmed;
  const call = phone.call || whatsappConfirmed;

  const rawEmail = typeof opts.websiteEmail === 'string' ? opts.websiteEmail.trim().toLowerCase() : '';
  const emailAddress = rawEmail && EMAIL_VALID_RE.test(rawEmail) ? rawEmail : null;
  const email = emailAddress !== null;

  const channels: Array<'whatsapp' | 'call' | 'email'> = [];
  if (whatsapp) channels.push('whatsapp');
  if (call) channels.push('call');
  if (email) channels.push('email');

  return {
    phoneKind: chosen ? phone.kind : 'none',
    phone: chosen?.number ?? null,
    phoneSource: chosen?.source ?? null,
    phoneMethod: chosen?.method ?? null,
    phoneSourceUrl: chosen?.url ?? null,
    whatsappNumber: wa?.number ?? null,
    whatsappConfirmed,
    whatsappSourceUrl: wa?.pageUrl ?? null,
    altPhone: altCandidates[0] ?? null,
    whatsapp,
    call,
    email,
    emailAddress,
    ...(email && opts.websiteEmailInfo ? { emailFreeMailbox: opts.websiteEmailInfo.freeMailbox, emailSource: 'website' as const, emailSourceUrl: opts.websiteEmailInfo.pageUrl, emailMethod: opts.websiteEmailInfo.source } : {}),
    channels,
    isHeuristic: true,
  };
}

export function summarizeContactability(assessments: ContactabilityAssessment[]): ContactabilitySummary {
  let whatsappCount = 0;
  let callCount = 0;
  let emailCount = 0;
  let mobileCount = 0;
  let landlineCount = 0;
  let unreachableCount = 0;

  for (const a of assessments) {
    if (a.whatsapp) whatsappCount += 1;
    if (a.call) callCount += 1;
    if (a.email) emailCount += 1;
    if (a.phoneKind === 'mobile') mobileCount += 1;
    if (a.phoneKind === 'landline') landlineCount += 1;
    if (!a.whatsapp && !a.call && !a.email) unreachableCount += 1;
  }

  return {
    total: assessments.length,
    whatsappCount,
    callCount,
    emailCount,
    mobileCount,
    landlineCount,
    unreachableCount,
    isHeuristic: true,
    note: 'Contactability counts are estimates based on Indian phone number formats and emails found on websites.',
  };
}
