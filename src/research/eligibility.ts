import type { Lead } from '../types.js';

// Privacy gate for research. Only the COMPANY and its public business information are ever researched.
const FREE_MAIL = [
  /^gmail\.com$/, /^googlemail\.com$/, /^yahoo\./, /^ymail\.com$/, /^outlook\./, /^hotmail\./, /^live\.com$/, /^msn\.com$/,
  /^rediffmail(mail)?\.com$/, /^icloud\.com$/, /^me\.com$/, /^proton/, /^pm\.me$/, /^aol\.com$/, /^zoho\.com$/,
];

export function isFreeMailbox(domain: string): boolean {
  const d = domain.toLowerCase();
  return FREE_MAIL.some((r) => r.test(d));
}

function hostOf(v: string): string | null {
  try {
    const u = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`);
    const h = u.hostname.toLowerCase().replace(/^www\./, '');
    return h.includes('.') ? h : null;
  } catch {
    return null;
  }
}

/** Company website host: lead.attrs.website, else a business (non free-mailbox) email domain. */
export function companyDomain(lead: Pick<Lead, 'email' | 'attrs'>): string | null {
  const w = lead.attrs?.website;
  if (typeof w === 'string' && w.trim()) {
    const h = hostOf(w.trim());
    if (h && !isFreeMailbox(h)) return h;
  }
  const at = lead.email?.lastIndexOf('@') ?? -1;
  if (lead.email && at > 0) {
    const d = lead.email.slice(at + 1).trim().toLowerCase();
    if (d.includes('.') && !isFreeMailbox(d)) return d.replace(/^www\./, '');
  }
  return null;
}

export type Eligibility = { ok: true; domain: string | null } | { ok: false; reason: string };

export function researchEligibility(lead: Pick<Lead, 'company' | 'email' | 'attrs'>): Eligibility {
  if (lead.attrs?.lead_type === 'consumer') return { ok: false, reason: 'consumer lead: individuals are never researched' };
  const domain = companyDomain(lead);
  const company = lead.company?.trim();
  if (!company && !domain) return { ok: false, reason: 'no company and no business website/email domain' };
  return { ok: true, domain };
}
