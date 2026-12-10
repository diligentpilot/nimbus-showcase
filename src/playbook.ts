// Tiny helpers to read `## Heading` sections out of the client playbook.
export function playbookSection(playbook: string, heading: string): string | null {
  const lines = playbook.split(/\r?\n/);
  const want = heading.trim().toLowerCase();
  let i = lines.findIndex((l) => /^##\s+/.test(l) && l.replace(/^##\s+/, '').trim().toLowerCase() === want);
  if (i < 0) return null;
  const out: string[] = [];
  for (i++; i < lines.length && !/^##\s+/.test(lines[i]!); i++) out.push(lines[i]!);
  const t = out.join('\n').trim();
  return t || null;
}

export const DEFAULT_QUALIFICATION_QUESTIONS = [
  'What are you looking for?',
  'What is your timeline?',
  'What budget range do you have in mind?',
];

export function qualificationQuestions(playbook: string): string[] {
  const sec = playbookSection(playbook, 'Qualification questions');
  const qs = (sec ?? '').split('\n').map((l) => l.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim()).filter(Boolean).slice(0, 6);
  return qs.length ? qs : DEFAULT_QUALIFICATION_QUESTIONS;
}

export const DEFAULT_ACK =
  'Hi {name}, thanks for your enquiry with {business}. Our team will call you shortly. If another time suits you better, just reply here.';

export function fillTemplate(t: string, vars: { name: string; business: string }): string {
  return t.replace(/\{name\}/gi, vars.name).replace(/\{business\}/gi, vars.business);
}

export function ackTemplate(playbook: string): string {
  const sec = playbookSection(playbook, 'Inbound acknowledgement');
  return sec ? sec.replace(/\s*\n\s*/g, ' ').trim() : DEFAULT_ACK;
}
