import type { Confidence, SourceMethod } from '@/api/types';
import type { Tone } from '@/features/agents/logic';

export const FIELD_LABELS: Record<string, string> = {
  website: 'Website',
  domain: 'Domain',
  business_summary: 'About the business',
  industry: 'Industry',
  sub_category: 'Sub-category',
  city: 'City',
  state: 'State',
  service_area: 'Service area',
  size_band: 'Company size',
  years_in_business: 'Years in business',
  business_phone: 'Business phone',
  business_email: 'Business email',
  contact_url: 'Contact page',
  booking_url: 'Booking link',
  google_rating: 'Google rating',
  google_review_count: 'Google reviews',
  google_categories: 'Business categories',
  business_hours: 'Opening hours',
  languages: 'Languages',
  social_links: 'Business social links',
  recent_news: 'Recent news',
  tech_signals: 'Website signals',
  decision_maker_name: 'Decision maker',
  decision_maker_role: 'Role',
};

export function fieldLabel(field: string): string {
  return FIELD_LABELS[field] ?? field.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

export const CONFIDENCE_LABEL: Record<Confidence, string> = {
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

export const CONFIDENCE_TONE: Record<Confidence, Tone> = {
  high: 'ok',
  medium: 'info',
  low: '',
};

export const SOURCE_LABEL: Record<SourceMethod, string> = {
  website: 'Company website',
  grounded_search: 'Web search',
  google_places: 'Business listing',
  fake: 'Sample lookup',
};

/** Validates external URLs so only http: or https: links are ever rendered in an anchor tag. */
export function safeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

export function sourceHostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return 'Source';
  }
}

/** Formats an enrichment fact value cleanly in plain English. */
export function formatFactValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((v) => formatFactValue(v)).filter(Boolean).join(', ');
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `${fieldLabel(k)}: ${formatFactValue(v)}`)
      .filter((s) => !s.endsWith(': '));
    return entries.join(' · ');
  }
  return String(value);
}

/** Formats an INR amount with up to 2 decimal places (e.g. "₹3.10"). */
export function formatRupees(n: number): string {
  const safe = Number.isFinite(n) ? Math.max(0, n) : 0;
  return `₹${safe.toFixed(2)}`;
}
