import type { ScopedDb } from '../tenancy/scope.js';
import { plainReason } from '../ops/conversations.js';
import type { PolicyConfig } from '../policy.js';
import type { StepRow } from './model.js';

// The REAL schedule of an agent (unit 6.8), computed from what is stored, never from the steps' delays: the next send time is
// agent_enrollments.next_run_at, and a hold is the latest policy_block (or budget) event the step runner logged for that person since
// their last step, while next_run_at still lies in the future. Used by get_agent, list_agents, the Agents page and the Activity feed.

export type HoldFix = 'test_contact';
export interface Hold {
  leadId: string; person: string; messageNumber: number; until: string; reason: string; rule: string | null; text: string; fix?: HoldFix;
}
export interface NextSend { at: string | null; messageNumber: number | null; waitingForYou: number; text: string; holds: Hold[] }

type Cfg = Pick<PolicyConfig, 'tz' | 'minHoursBetweenSameChannel' | 'maxTouchesPerDay' | 'maxTotalTouches' | 'whatsappMinGapSeconds' | 'whatsappMaxPerLead'>;

const CH_WORD: Record<string, string> = { whatsapp: 'WhatsApp message', email: 'email', voice: 'call' };
const DAY = 86_400_000;

/** "today 14:52", "tomorrow 10:47", "Thu 28 Nov, 10:47" in the given zone. */
export function whenWords(at: Date | string, now: Date, tz: string): string {
  const d = new Date(at);
  const ymd = (x: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(x);
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
  if (ymd(d) === ymd(now)) return `today ${hm}`;
  if (ymd(d) === ymd(new Date(now.getTime() + DAY))) return `tomorrow ${hm}`;
  return `${new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' }).format(d)}, ${hm}`;
}

/** The rule behind a policy block, in plain words, with its numbers. `fix` is set when marking the person as a test contact would lift it. */
export function ruleOf(reason: string, channel: string | null, cfg: Cfg): { text: string; rule: string | null; fixable: boolean } {
  // Pacing reasons (plan pacing and the account-level send queue) are written for people already, with their real numbers.
  const pacing = /^(plan )?pacing:\s*(.+)$/i.exec(String(reason || ''));
  if (pacing) return { text: pacing[2]!, rule: null, fixable: false };
  const r = String(reason || '').toLowerCase();
  const word = CH_WORD[channel ?? ''] ?? 'message';
  const hrs = cfg.minHoursBetweenSameChannel;
  if (r.includes('too soon after last touch')) return { text: `too soon after the last ${word}`, rule: `${hrs} hours between messages to one person`, fixable: true };
  if (r.includes('daily touch cap')) return { text: 'already contacted enough today', rule: `at most ${cfg.maxTouchesPerDay} messages a day to one person`, fixable: true };
  if (r.includes('max total touches')) return { text: 'already contacted the maximum number of times', rule: `at most ${cfg.maxTotalTouches} contacts per person`, fixable: true };
  if (r.includes('whatsapp spacing')) return { text: 'WhatsApp messages need a short gap between sends', rule: `${cfg.whatsappMinGapSeconds} seconds between WhatsApp messages`, fixable: true };
  if (r.includes('max whatsapp messages')) return { text: 'the most WhatsApp messages we allow to one person was reached', rule: `at most ${cfg.whatsappMaxPerLead} WhatsApp messages per person`, fixable: true };
  if (r.includes('outside contact window')) return { text: 'outside contact hours', rule: null, fixable: false };
  return { text: plainReason(reason, channel), rule: null, fixable: false };
}

const outbound = (s: StepRow) => s.kind === 'message' || s.kind === 'email' || s.kind === 'call';

export async function nextSendOf(db: ScopedDb, agentId: string, steps: StepRow[], now: Date, cfg: Cfg): Promise<NextSend> {
  const enr = await db.query<any>(
    `SELECT n.lead_id, n.current_step, n.next_run_at, n.last_step_at, n.enrolled_at, l.name, l.attrs,
            (n.pending_approval_id IS NOT NULL AND EXISTS (SELECT 1 FROM approvals p WHERE p.workspace_id=$WS AND p.id=n.pending_approval_id AND p.status='pending'))::int AS waiting
       FROM agent_enrollments n JOIN leads l ON l.workspace_id=n.workspace_id AND l.id=n.lead_id
      WHERE n.workspace_id=$WS AND n.agent_id=$1 AND n.state='active' ORDER BY n.next_run_at NULLS LAST, n.lead_id LIMIT 200`, [agentId]);
  const waitingForYou = enr.filter((e) => Number(e.waiting)).length;
  const due = enr.filter((e) => !Number(e.waiting) && e.next_run_at);
  const messageNumber = (cur: number) => steps.slice(0, cur + 1).filter(outbound).length || cur + 1;
  const blocks = due.length
    ? await db.query<any>(
      `SELECT DISTINCT ON (lead_id) lead_id, ts, kind, channel, payload FROM events
        WHERE workspace_id=$WS AND lead_id = ANY($2::text[]) AND (payload->>'agentId')=$1 AND (kind='policy_block' OR (kind='note' AND payload->>'agentEvent'='budget'))
        ORDER BY lead_id, ts DESC, id DESC`, [agentId, due.map((e) => e.lead_id)])
    : [];
  const holds: Hold[] = [];
  for (const e of due) {
    const at = new Date(e.next_run_at);
    if (at.getTime() <= now.getTime()) continue; // due now: not held
    const b = blocks.find((x) => x.lead_id === e.lead_id);
    if (!b || new Date(b.ts).getTime() < new Date(e.last_step_at ?? e.enrolled_at).getTime()) continue;
    const p = (b.payload ?? {}) as Record<string, any>;
    const budget = b.kind === 'note';
    const r = budget ? { text: "the agent's daily budget is used up", rule: null, fixable: false } : ruleOf(String(p.reason ?? ''), b.channel ?? null, cfg);
    const n = messageNumber(Number(e.current_step));
    const person = String(e.name ?? '').slice(0, 120);
    const fix = r.fixable && (e.attrs ?? {}).test_contact !== true ? 'test_contact' as const : undefined;
    holds.push({
      leadId: e.lead_id, person, messageNumber: n, until: at.toISOString(), reason: r.text, rule: r.rule,
      text: `Message ${n} to ${person} is waiting until ${whenWords(at, now, cfg.tz)}: ${r.text}${r.rule ? ` (rule: ${r.rule})` : ''}`, ...(fix ? { fix } : {}),
    });
  }
  const first = due[0];
  const at = first ? new Date(first.next_run_at) : null;
  const heldFirst = at && holds.some((h) => h.leadId === first!.lead_id);
  const nextText = !at ? (waitingForYou ? `${waitingForYou === 1 ? 'A message is' : `${waitingForYou} messages are`} waiting for your approval` : enr.length ? 'Nothing scheduled' : 'Nobody is in it yet')
    : heldFirst ? holds.find((h) => h.leadId === first!.lead_id)!.text
      : at.getTime() <= now.getTime() ? 'Next message is due now' : `Next message ${whenWords(at, now, cfg.tz)}`;
  return { at: at ? at.toISOString() : null, messageNumber: first ? messageNumber(Number(first.current_step)) : null, waitingForYou, text: nextText, holds: holds.slice(0, 5) };
}
