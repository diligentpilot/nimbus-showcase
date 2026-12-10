import type { Block } from './blocks.js';
import type { AssistantEvent } from './types.js';

// No double listing (unit 8.3). The prospect review card already lists the companies, so the answer must not list them again. The prompt says so;
// this is the cheap backstop for any model: after a prospect_review card in the turn, the words that follow are held until the next tool or the
// end of the turn; if they name two or more of the card's companies they are replaced by a short summary built from the card's own counts.

type ReviewCard = Extract<Block, { type: 'prospect_review' }>;

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

/** How many distinct companies of the card the text names (whole-name, case-insensitive). */
export function companiesNamed(text: string, card: ReviewCard): number {
  const t = ` ${norm(text)} `;
  const seen = new Set<string>();
  for (const s of card.samples) {
    const n = norm(s.name);
    if (n.length >= 3 && t.includes(n)) seen.add(n);
  }
  return seen.size;
}

/** A short plain summary from the card's counts only (no names, no rows). */
export function prospectSummary(card: ReviewCard): string {
  const n = card.selectedCount;
  const b = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  if (n === 0) return `Nothing is left on the list${card.duplicateCount ? `; ${card.duplicateCount} were already in your people` : ''}. Want me to loosen a filter or start again?`;
  const parts = [`The card has ${b(n, 'business', 'businesses')}${card.maybeCount ? `, ${card.maybeCount} of them a maybe` : ''}.`];
  const ch = card.channels;
  parts.push(`${ch.whatsapp} can be tried on WhatsApp, ${ch.call} by call and ${ch.email} have an email found on their website.`);
  if (card.duplicateCount) parts.push(`${card.duplicateCount} already in your people ${card.duplicateCount === 1 ? 'was' : 'were'} left out.`);
  if (card.status === 'added' && (card.addedCount ?? 0) > 0) parts.push(`${b(card.addedCount!, 'person is', 'people are')} now in your people.`);
  else if (card.status === 'open') parts.push('These are cold contacts. Want me to add them?');
  return parts.join(' ');
}

export async function* dedupeProspectText(events: AsyncIterable<AssistantEvent>): AsyncGenerator<AssistantEvent> {
  let card: ReviewCard | null = null;
  let held: AssistantEvent[] = [];
  const flush = function* (): Generator<AssistantEvent> {
    if (!held.length) return;
    const text = held.map((e) => (e.type === 'text_delta' ? e.text : '')).join('');
    if (card && companiesNamed(text, card) >= 2) yield { type: 'text_delta', text: `${prospectSummary(card)}${/\s$/.test(text) ? ' ' : ''}` } as AssistantEvent;
    else yield* held;
    held = [];
  };
  for await (const e of events) {
    if (e.type === 'text_delta' && card) { held.push(e); continue; }
    yield* flush();
    if (e.type === 'block' && e.block.type === 'prospect_review') card = e.block;
    yield e;
  }
  yield* flush();
}
