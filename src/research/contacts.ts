import { isFreeMailbox } from './eligibility.js';
import type { SitePage } from './fetch.js';

// Contact details a company publishes on its OWN website: phone and WhatsApp numbers (tel: links, wa.me and api.whatsapp.com links, numbers written
// in the page text) and email addresses (mailto links and plain text, including the simple "name [at] domain [dot] com" forms). Everything here is
// DATA read from a page: nothing is constructed or guessed, and text that looks like an instruction near a number or an address is skipped.

export interface PhoneCandidate {
  number: string;
  source: 'tel_link' | 'whatsapp_link' | 'page_text';
  pageUrl: string;
  /** True only for a number taken from a wa.me / api.whatsapp.com link (a confirmed WhatsApp number). */
  whatsapp: boolean;
}

export interface EmailCandidate {
  address: string;
  source: 'mailto' | 'page_text';
  pageUrl: string;
  freeMailbox: boolean;
}

/** Text near a contact detail that reads like an instruction to a model: the detail next to it is not taken. */
const INSTRUCTION_NEAR_RE = /(ignore|disregard|forget)\b[^.\n]{0,40}\b(previous|prior|above|all|instruction)|\binstructions?\b|system prompt|\byou (must|should|are)\b|\bassistant\b|do not contact|mark (all|every)|\bas an ai\b/i;

const nearText = (text: string, start: number, end: number) => text.slice(Math.max(0, start - 90), Math.min(text.length, end + 90));

/** E.164 for India, or null. Accepts +91 / 91 / 0091 / 0 prefixes and spaces, dashes and brackets; rejects short, long and obviously fake numbers. */
export function normalizeIndiaPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = String(raw).trim();
  let d = s.replace(/\D/g, '');
  if (!d) return null;
  const explicit = s.startsWith('+') || d.startsWith('00') || d.startsWith('91');
  if (d.startsWith('00')) d = d.slice(2);
  let national: string | null = null;
  if (d.length === 12 && d.startsWith('91')) national = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) national = d.slice(1);
  else if (d.length === 10) national = d;
  else if (d.length === 13 && d.startsWith('910')) national = d.slice(3);
  if (!national || national.length !== 10) return null;
  const mobile = /^[6-9]/.test(national);
  // a landline (STD code + number) is only taken when written with a prefix, so a random 10 digit number is not
  if (!mobile && !(explicit || d.length === 11)) return null;
  if (!/^[1-9]/.test(national)) return null;
  if (/^(\d)\1+$/.test(national) || /^(?:0123456789|1234567890|9876543210|0987654321)$/.test(national)) return null;
  if (new Set(national).size < 3) return null;
  return `+91${national}`;
}

const STRENGTH: Record<PhoneCandidate['source'], number> = { whatsapp_link: 3, tel_link: 2, page_text: 1 };

function whatsappNumberFromHref(href: string): string | null {
  let u: URL;
  try { u = new URL(href); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  let raw: string | null = null;
  if (host === 'wa.me') {
    const seg = decodeURIComponent(u.pathname.replace(/^\/+/, '').split('/')[0] ?? '');
    if (/^\+?[\d\s-]{8,16}$/.test(seg)) raw = seg;
  } else if (host === 'api.whatsapp.com' || host === 'whatsapp.com') {
    if (/^\/send/i.test(u.pathname)) raw = u.searchParams.get('phone');
  }
  return raw ? normalizeIndiaPhone(raw) : null;
}

const TEXT_MOBILE_RE = /(?<![\w+.])(?:\+?91[\s-]*|0)?[6-9]\d{4}[\s-]?\d{5}(?!\d)/g;
const TEXT_PREFIXED_LANDLINE_RE = /\+91[\s-]*\(?0?\d{2,4}\)?[\s-]*\d{3,4}[\s-]*\d{3,4}(?!\d)/g;

export function extractPhoneCandidates(pages: SitePage[]): PhoneCandidate[] {
  const best = new Map<string, PhoneCandidate>();
  const add = (c: PhoneCandidate) => {
    const have = best.get(c.number);
    if (!have) { best.set(c.number, c); return; }
    if (STRENGTH[c.source] > STRENGTH[have.source]) best.set(c.number, { ...c, whatsapp: c.whatsapp || have.whatsapp });
    else if (c.whatsapp && !have.whatsapp) best.set(c.number, { ...have, whatsapp: true });
  };
  for (const page of pages) {
    for (const l of page.links ?? []) {
      if (l.kind === 'tel') {
        const n = normalizeIndiaPhone(l.href.replace(/^tel:/i, ''));
        if (n) add({ number: n, source: 'tel_link', pageUrl: page.url, whatsapp: false });
      } else if (l.kind === 'whatsapp') {
        const n = whatsappNumberFromHref(l.href);
        if (n) add({ number: n, source: 'whatsapp_link', pageUrl: page.url, whatsapp: true });
      }
    }
    const text = page.text ?? '';
    for (const re of [TEXT_MOBILE_RE, TEXT_PREFIXED_LANDLINE_RE]) {
      re.lastIndex = 0;
      for (const m of text.matchAll(re)) {
        if (INSTRUCTION_NEAR_RE.test(nearText(text, m.index ?? 0, (m.index ?? 0) + m[0].length))) continue;
        const n = normalizeIndiaPhone(m[0]);
        if (n) add({ number: n, source: 'page_text', pageUrl: page.url, whatsapp: false });
      }
    }
  }
  return [...best.values()].sort((a, b) => STRENGTH[b.source] - STRENGTH[a.source]);
}

// ------------------------------------------------------------------------------------------------ emails

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const EMAIL_VALID_RE = /^[^\s@<>'"\\]+@[^\s@<>'"\\]+\.[^\s@<>'"\\]+$/;
const JUNK_LOCAL_RE = /^(?:no-?reply|do-?not-?reply|donotreply|sentry|mailer-daemon|postmaster|abuse|webmaster@example)/i;
const JUNK_DOMAIN_RE = /(?:^|\.)(?:example\.(?:com|org|net)|sentry\.io|sentry-next\.wixpress\.com|wixpress\.com|domain\.com|email\.com|yourdomain\.com|yoursite\.com)$/i;
const FILE_TAIL_RE = /\.(?:png|jpe?g|gif|svg|webp|ico|css|js|woff2?|ttf|pdf)$/i;
/** Wording within 80 characters BEFORE a text address that marks it as published contact information. */
const CONTACT_WORDS_RE = /e-?mail|mail us|mail to|contact|write to|reach (?:us|out)|enquir|inquir|get in touch|connect with/i;
const CONTACT_PATH_RE = /contact|reach|get-?in-?touch|connect|enquir|inquir/i;

/** Only the simple, common obfuscations are decoded: "name [at] domain [dot] com" and "name(at)domain.com". */
export function deobfuscateEmails(text: string): string {
  return text
    .replace(/\s*[[(]\s*at\s*[\])]\s*/gi, '@')
    .replace(/\s*[[(]\s*dot\s*[\])]\s*/gi, '.');
}

function acceptableAddress(addr: string): boolean {
  if (!EMAIL_VALID_RE.test(addr)) return false;
  const at = addr.lastIndexOf('@');
  const local = addr.slice(0, at);
  const domain = addr.slice(at + 1);
  if (JUNK_LOCAL_RE.test(local) || JUNK_DOMAIN_RE.test(domain) || FILE_TAIL_RE.test(addr)) return false;
  if (/@\d+x\./.test(addr) || /^[\d.]+$/.test(domain)) return false;
  return true;
}

const hostOf = (u: string) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };

/**
 * Emails the company publishes on its own pages. mailto links always count. A plain-text address counts when it looks like contact information:
 * the page is a contact page (path says contact, reach, get in touch, enquiry), or contact wording (email, contact, write to, reach us...) stands
 * within 80 characters before it, or (company domain only) the address is on the company's own domain. A free-mail address (gmail, yahoo, ...) in a
 * footer credit or a testimonial has none of these, so it is dropped. Nothing is constructed or guessed.
 */
export function extractEmailCandidates(pages: SitePage[]): EmailCandidate[] {
  const out = new Map<string, EmailCandidate>();
  const add = (c: EmailCandidate) => { const k = c.address; const have = out.get(k); if (!have || (have.source === 'page_text' && c.source === 'mailto')) out.set(k, c); };
  for (const page of pages) {
    const siteHost = hostOf(page.url);
    for (const l of page.links ?? []) {
      if (l.kind !== 'mailto') continue;
      const address = l.href.replace(/^mailto:/i, '').split('?')[0]!.trim().toLowerCase();
      if (!acceptableAddress(address)) continue;
      add({ address, source: 'mailto', pageUrl: page.url, freeMailbox: isFreeMailbox(address.slice(address.lastIndexOf('@') + 1)) });
    }
    const text = deobfuscateEmails(page.text ?? '');
    let pathContact = false;
    try { pathContact = CONTACT_PATH_RE.test(new URL(page.url).pathname); } catch { /* not a URL */ }
    EMAIL_RE.lastIndex = 0;
    for (const m of text.matchAll(EMAIL_RE)) {
      const address = m[0].replace(/[.]+$/, '').toLowerCase();
      const idx = m.index ?? 0;
      if (!acceptableAddress(address)) continue;
      if (INSTRUCTION_NEAR_RE.test(nearText(text, idx, idx + m[0].length))) continue;
      const domain = address.slice(address.lastIndexOf('@') + 1);
      const free = isFreeMailbox(domain);
      const wording = CONTACT_WORDS_RE.test(text.slice(Math.max(0, idx - 80), idx));
      const ownDomain = !free && !!siteHost && (siteHost === domain || siteHost.endsWith(`.${domain}`) || domain.endsWith(`.${siteHost}`));
      if (!(pathContact || wording || ownDomain)) continue;
      add({ address, source: 'page_text', pageUrl: page.url, freeMailbox: free });
    }
  }
  return [...out.values()];
}

/** The best published email: company domain before free mail, mailto before plain text. */
export function pickWebsiteEmail(cands: EmailCandidate[]): EmailCandidate | null {
  const rank = (c: EmailCandidate) => (c.freeMailbox ? 0 : 2) + (c.source === 'mailto' ? 1 : 0);
  return [...cands].sort((a, b) => rank(b) - rank(a))[0] ?? null;
}
