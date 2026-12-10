import type { ScopedDb } from '../tenancy/scope.js';
import type { Estimate, OutcomeKind } from './model.js';

// An honest estimate (unit 14), worked out by code from the business's own records. Information only: it never refuses a goal.

const MIN_SAMPLE = 30;
const WINDOW_DAYS = 180;
const VERB = { bookings: 'booked', replies: 'replied' } as const;

export async function estimate(db: ScopedDb, o: { outcome: OutcomeKind; target: number | null; people: number }, now: Date): Promise<Estimate> {
  const none = (why: string): Estimate => ({ basis: 'none', contacted: 0, achieved: 0, expected: null, peopleNeeded: null, lines: [why, ...(o.people ? [] : ['Nobody is in it yet, so nothing is sent until people are added.'])] });
  if (o.outcome === 'marked') return none('I have no past results to base an estimate on for this kind of goal. I will count what you mark as done.');
  const kind = o.outcome === 'bookings' ? 'booked' : 'message_received';
  const r = (await db.query<{ contacted: number; achieved: number }>(
    `WITH sent AS (SELECT lead_id, min(ts) AS first FROM events WHERE workspace_id=$WS AND kind IN ('message_sent','call_placed') AND NOT jsonb_exists(payload,'replyRunId') AND ts >= $1::timestamptz GROUP BY lead_id)
     SELECT count(*)::int AS contacted, count(*) FILTER (WHERE EXISTS (SELECT 1 FROM events e WHERE e.workspace_id=$WS AND e.lead_id=sent.lead_id AND e.kind=$2 AND e.ts >= sent.first))::int AS achieved FROM sent`,
    [new Date(now.getTime() - WINDOW_DAYS * 86_400_000).toISOString(), kind]))[0]!;
  const contacted = Number(r.contacted), achieved = Number(r.achieved);
  if (contacted < MIN_SAMPLE) return none(`I have no past results to base an estimate on yet (${contacted} people contacted in the last ${WINDOW_DAYS} days; I need at least ${MIN_SAMPLE}). I will show progress as it happens.`);
  const rate = achieved / contacted;
  const expected = o.people ? Math.round(o.people * rate) : 0;
  const peopleNeeded = o.target && achieved ? Math.ceil(o.target / rate) : null;
  const lines = [`In your last ${WINDOW_DAYS} days, ${achieved} of ${contacted} people you contacted ${VERB[o.outcome]}.`];
  if (o.people) lines.push(`With ${o.people} ${o.people === 1 ? 'person' : 'people'} I would expect ${expected < 1 ? 'fewer than 1' : `about ${expected}`}${o.target ? ` of the ${o.target} you want` : ''}.`);
  else lines.push('Nobody is in it yet, so nothing is sent until people are added.');
  if (o.target && expected < o.target) lines.push(peopleNeeded ? `At that rate it would take about ${peopleNeeded} people. Adding more people or another channel would close the gap.` : 'At that rate I cannot say how many people it would take.');
  else if (o.target) lines.push('That looks reachable at your past rate. It is an estimate, not a promise.');
  return { basis: 'history', contacted, achieved, expected, peopleNeeded, lines };
}
