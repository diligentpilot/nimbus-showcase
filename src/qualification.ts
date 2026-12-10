import type { Qualification } from './types.js';

type Obj = Record<string, unknown>;
const clip = (v: unknown, n = 500): string | undefined => {
  if (typeof v !== 'string' && typeof v !== 'number') return undefined;
  const s = String(v).replace(/\s+/g, ' ').trim().slice(0, n);
  return s || undefined;
};

export function normalizeInterest(v: unknown): Qualification['interestLevel'] | undefined {
  const s = clip(v, 40)?.toLowerCase().replace(/[\s-]+/g, '_');
  if (!s) return undefined;
  if (['high', 'hot', 'very_interested', 'interested', 'strong'].includes(s)) return 'high';
  if (['medium', 'warm', 'moderate', 'maybe', 'somewhat_interested'].includes(s)) return 'medium';
  if (['low', 'cold', 'not_now', 'weak'].includes(s)) return 'low';
  if (['none', 'not_interested', 'no'].includes(s)) return 'none';
  return 'unknown';
}

/**
 * Reads the inbound-call output variables from a provider payload (Bolna extracted_data, Sarvam final/output variables):
 * qualification_summary, interest_level, budget, timeline, notes. Returns undefined when none carry a value.
 * `notes` is shared with the older outbound extraction, so it alone does not count as a qualification.
 */
export function parseQualification(vars: Obj, nowIso?: string): Qualification | undefined {
  const summary = clip(vars.qualification_summary);
  const interestLevel = normalizeInterest(vars.interest_level);
  const budget = clip(vars.budget, 200);
  const timeline = clip(vars.timeline, 200);
  const notes = clip(vars.notes);
  if (!summary && !interestLevel && !budget && !timeline) return undefined;
  const q: Qualification = {};
  if (summary) q.summary = summary;
  if (interestLevel) q.interestLevel = interestLevel;
  if (budget) q.budget = budget;
  if (timeline) q.timeline = timeline;
  if (notes) q.notes = notes;
  if (nowIso) q.capturedAt = nowIso;
  return q;
}

export function qualificationText(q: Qualification | undefined | null): string {
  if (!q) return '';
  const parts = [
    q.interestLevel && `interest: ${q.interestLevel}`, q.budget && `budget: ${q.budget}`, q.timeline && `timeline: ${q.timeline}`,
    q.summary && `summary: ${q.summary}`,
  ].filter(Boolean);
  return parts.join('; ');
}
