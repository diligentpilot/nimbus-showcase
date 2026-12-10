import { createHash } from 'node:crypto';
import type { Block } from './blocks.js';
import type { AssistantEvent } from './types.js';

// Card discipline (unit 6.5): the same card must not be sent again and again. Applied by the stream route between the turn and the
// thread, so it holds for any model. (a) a card identical to one the owner got in the last few assistant messages is dropped;
// a changed one is sent with `updated` (checklist items that changed are flagged); (b) at most one data card per turn.

/** Cards that carry data the owner reads. Flow cards (approvals, plan, setup form, test run), prompts and notices are never deduped. */
const DATA_CARDS = new Set<Block['type']>(['lead_table', 'chart', 'setup_checklist', 'call_transcript', 'campaign_plan', 'workflow_preview', 'prospect_review']);
export const DEDUPE_WINDOW = 6;

const stable = (v: unknown): unknown => Array.isArray(v) ? v.map(stable) : v && typeof v === 'object'
  ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => k !== 'id' && k !== 'updated' && k !== 'changed').sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, stable(x)])) : v;

/** Identity of a card's content. Timestamps shown as relative text (a lead row's last activity) are left out, so "5 min ago" ticking does not count as a change. */
export function blockHash(b: Block): string {
  const c: Record<string, unknown> = { ...b };
  if (b.type === 'lead_table') c.rows = b.rows.map(({ lastActivity: _l, ...r }) => r);
  return createHash('sha1').update(JSON.stringify(stable(c))).digest('hex');
}
/** Which earlier card this one would repeat: same type and title (or searchId for prospect_review). */
const slot = (b: Block) =>
  b.type === 'prospect_review'
    ? `prospect_review:${b.searchId}`
    : `${b.type}:${'title' in b && typeof b.title === 'string' ? b.title : ''}`;

/** The user explicitly asked for more than one thing (two questions, or "and"/"also"). */
export const askedForTwo = (message: string) => (message.match(/\?/g)?.length ?? 0) > 1 || /\b(and|also|plus)\b|&/i.test(message);

export class CardDiscipline {
  private prior = new Map<string, Block>();
  private dataCards = 0;
  readonly dropped: { type: string; why: 'same_as_before' | 'one_card_per_turn' }[] = [];
  /** `earlier`: the blocks of the last assistant messages, oldest first (a later one wins when the slot repeats). */
  constructor(earlier: Block[], private message: string) { for (const b of earlier) if (DATA_CARDS.has(b.type)) this.prior.set(slot(b), b); }

  /** The block to send, or null when it is dropped. */
  admit(b: Block): Block | null {
    if (!DATA_CARDS.has(b.type)) return b;
    const before = this.prior.get(slot(b));
    if (before && blockHash(before) === blockHash(b)) { this.dropped.push({ type: b.type, why: 'same_as_before' }); return null; }
    if (this.dataCards >= (askedForTwo(this.message) ? 2 : 1)) { this.dropped.push({ type: b.type, why: 'one_card_per_turn' }); return null; }
    this.dataCards++;
    let out: Block = b;
    if (before) {
      out = { ...b, updated: true } as Block;
      if (b.type === 'setup_checklist' && before.type === 'setup_checklist') {
        const was = new Map(before.items.map((i) => [i.id, `${i.done}|${i.detail ?? ''}`]));
        out = { ...out, items: b.items.map((i) => (was.get(i.id) !== `${i.done}|${i.detail ?? ''}` ? { ...i, changed: true } : i)) } as Block;
      }
    }
    this.prior.set(slot(b), b);
    return out;
  }

  /**
   * Filter a turn's event stream. ONE decision card per turn (unit 6.11): a plan card, a test-run preview or a people table is held back until
   * the turn ends; if the turn also produced the decision card (start_card: the start or the change card, which already contains the plan,
   * the audience, the exact times, a preview of the first messages and the heads-ups), the held ones are dropped, unless the owner asked to
   * see them. Without a decision card they are released at the end as before.
   */
  async *filter(events: AsyncIterable<AssistantEvent>): AsyncGenerator<AssistantEvent> {
    let held: AssistantEvent[] = [];
    let decision = false;
    const wantsMore = asksToSee(this.message);
    const release = function* (self: CardDiscipline): Generator<AssistantEvent> {
      for (const h of held) { if (h.type !== 'block') continue; const b = self.admit(h.block); if (b) yield { ...h, block: b }; }
      held = [];
    };
    for await (const e of events) {
      if (e.type === 'block' && DECISION_CARDS.has(e.block.type)) {
        decision = true;
        if (!wantsMore) for (const h of held) if (h.type === 'block') this.dropped.push({ type: h.block.type, why: 'one_card_per_turn' });
        if (!wantsMore) held = [];
        yield e; continue;
      }
      if (e.type === 'block' && FOLDED_CARDS.has(e.block.type)) {
        if (decision && !wantsMore) { this.dropped.push({ type: e.block.type, why: 'one_card_per_turn' }); continue; }
        held.push(e); continue;
      }
      if (e.type === 'finish') yield* release(this);
      if (e.type !== 'block') { yield e; continue; }
      const b = this.admit(e.block);
      if (b) yield { ...e, block: b };
    }
    yield* release(this);
  }
}

/** The one card the owner decides on (a start or a change). */
const DECISION_CARDS = new Set<Block['type']>(['start_card']);
/** Cards folded into the decision card when both appear in the same turn. */
const FOLDED_CARDS = new Set<Block['type']>(['plan_card', 'test_run_preview', 'lead_table']);
/** The owner asked to see the plan, the preview or the people. */
export const asksToSee = (message: string) => /\b(show|see|view|display|preview|test run|dry run|list)\b/i.test(message);
