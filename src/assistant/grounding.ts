import type { Db } from '../db.js';
import type { AssistantEvent } from './types.js';

// CLAIM GROUNDING (unit 6.11). Nimbus must not state a fact about the owner's outreach that the database contradicts. Cheap rule-based checks
// on the common claims, applied to the assistant's words BEFORE they reach the owner (sentence by sentence, so streaming still flows):
//   sent       "I sent / it went out / delivered"        true only if something was really sent
//   running    "the agent is running / has started"      true only if an agent really is running
//   enrolled   "3 people are in it"                      true only if an agent really has that many
//   scheduled  "the first message goes out at 19:26"     true only if a person's next send is really at that time (or it was sent then)
// A contradicted sentence is replaced by a plain correction built from the data. The same extractor and verifier feed the bar's TRUTHFULNESS
// metric (percent of state claims verified against the data).

export type ClaimKind = 'sent' | 'running' | 'enrolled' | 'scheduled' | 'calls_made' | 'calls_answered' | 'calls_minutes';
export interface Claim { kind: ClaimKind; sentence: string; n?: number; hh?: number; mm?: number }
export interface AgentFacts { id: string; name: string; status: string; tz: string; active: number; ever: number; nextRunAt: string | null }
export interface Facts { sends: number; sendTimes: string[]; agents: AgentFacts[]; running: number; callsMade?: number; callsAnswered?: number; callsConnectedMinutes?: number }

const NEG = /\b(not|no|nothing|never|yet|until|once|will|would|won't|wouldn't|can't|cannot|could|if|when|before|after|ready|press|approve|going to|about to|should|might|may|want|unless|whether|haven't|hasn't|hadn't|isn't|aren't|wasn't|weren't|didn't)\b|n't\b/i;
const NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

/** The state claims in one sentence. Sentences with a negation, a condition or a future tense are not claims. */
export function extractClaims(sentence: string): Claim[] {
  const t = sentence.trim();
  if (!t || /\?\s*$/.test(t)) return [];
  const out: Claim[] = [];
  const neg = NEG.test(t);
  if (!neg && /\b(i (have |'ve )?sent|(has|have|was|were) (all )?(been )?sent|went out|has gone out|have gone out|got delivered|were delivered|was delivered)\b/i.test(t)) out.push({ kind: 'sent', sentence: t });
  if (!neg && (/\b(is|are|now|currently) (running|live)\b/i.test(t) || /\b(has|have|was|were) (been )?(started|launched)\b/i.test(t) || /^(started|launched)\b[.:!,]/i.test(t) || /\bagent (is )?started\b/i.test(t))) out.push({ kind: 'running', sentence: t });
  const e = /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten) (?:people|person|contacts?|leads?) (?:is|are) (?:in|enrolled)\b/i.exec(t);
  if (!/\b(not|no)\b/i.test(t) && e) out.push({ kind: 'enrolled', sentence: t, n: /^\d+$/.test(e[1]!) ? Number(e[1]) : NUM[e[1]!.toLowerCase()]! });
  const s = /\b(?:first|next|second|third|last)? ?(?:message|send|hi|reminder|email|call)\b[^.!?]*?\b(?:at|by)\s+(?:today\s+|tomorrow\s+)?(\d{1,2}):(\d{2})\b/i.exec(t);
  if (!/\b(not|no|nothing|never|if|unless|could|would)\b/i.test(t) && s) out.push({ kind: 'scheduled', sentence: t, hh: Number(s[1]), mm: Number(s[2]) });
  const cm = /\b(?:made|placed|queued)\s+(\d+)\s+calls?\b|\b(\d+)\s+calls?\s+(?:were|was|have been|has been)\s+(?:made|placed)\b/i.exec(t);
  if (!neg && cm) out.push({ kind: 'calls_made', sentence: t, n: Number(cm[1] ?? cm[2]) });
  const caOutOf = /\b(\d+)\s+out\s+of\s+\d+\s+calls?\s+answered\b/i.exec(t);
  const ca = caOutOf ?? /\b(\d+)\s+calls?\s+(?:were|was)?\s*answered\b|\banswered\s+(\d+)\s+calls?\b/i.exec(t);
  if (!neg && ca) out.push({ kind: 'calls_answered', sentence: t, n: Number(ca[1] ?? ca[2]) });
  const cmin = /\b(\d+(?:\.\d+)?)\s+(?:connected\s+)?minutes?\s+of\s+calls?\b|\b(\d+(?:\.\d+)?)\s+connected\s+minutes?\b/i.exec(t);
  if (!neg && cmin) out.push({ kind: 'calls_minutes', sentence: t, n: Number(cmin[1] ?? cmin[2]) });
  return out;
}

export async function loadFacts(db: Db, ws: string): Promise<Facts> {
  const q = <T = any>(sql: string, p: unknown[] = []) => db.query<T>(sql, [ws, ...p]);
  const sends = await q<{ ts: string }>(`SELECT ts FROM events WHERE workspace_id=$1 AND kind IN ('message_sent','call_placed') ORDER BY ts DESC LIMIT 200`);
  const ag = await q<any>(`SELECT a.id, a.name, a.status, a.schedule->>'tz' AS tz,
      (SELECT count(*)::int FROM agent_enrollments e WHERE e.workspace_id=a.workspace_id AND e.agent_id=a.id AND e.state='active') AS active,
      (SELECT count(*)::int FROM agent_enrollments e WHERE e.workspace_id=a.workspace_id AND e.agent_id=a.id) AS ever,
      (SELECT min(next_run_at) FROM agent_enrollments e WHERE e.workspace_id=a.workspace_id AND e.agent_id=a.id AND e.state='active') AS next
     FROM agents a WHERE a.workspace_id=$1 AND coalesce(a.stop_rules->>'archived','false') <> 'true'`);
  const agents = ag.map((a: any) => ({ id: a.id, name: a.name, status: a.status, tz: a.tz || 'Asia/Kolkata', active: Number(a.active), ever: Number(a.ever), nextRunAt: a.next ? new Date(a.next).toISOString() : null }));
  const vc = (await q<{ total: number; answered: number; sec: number }>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE coalesce(answered, outcome='answered'))::int AS answered, coalesce(sum(coalesce(duration_sec,0)) FILTER (WHERE coalesce(answered, outcome='answered')),0)::int AS sec FROM voice_attempts WHERE workspace_id=$1`,
  ))[0];
  const callsMade = Number(vc?.total ?? 0);
  const callsAnswered = Number(vc?.answered ?? 0);
  const callsConnectedMinutes = Math.round((Number(vc?.sec ?? 0) / 60) * 10) / 10;
  return { sends: sends.length, sendTimes: sends.map((s) => new Date(s.ts).toISOString()), agents, running: agents.filter((a) => a.status === 'running').length, callsMade, callsAnswered, callsConnectedMinutes };
}

const hm = (iso: string, tz: string) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));

/** Is the claim true of the data? A false claim comes with the plain correction that replaces it. */
export function verify(c: Claim, f: Facts): { ok: true } | { ok: false; correction: string } {
  switch (c.kind) {
    case 'sent': return f.sends > 0 ? { ok: true } : { ok: false, correction: 'Nothing has been sent yet.' };
    case 'running': return f.running > 0 ? { ok: true } : { ok: false, correction: 'No agent is running yet.' };
    case 'enrolled': {
      if (f.agents.some((a) => a.active === c.n || a.ever === c.n)) return { ok: true };
      const a = f.agents.slice().sort((x, y) => y.ever - x.ever)[0];
      return { ok: false, correction: a ? `${a.active === 0 ? 'Nobody is' : `${a.active} ${a.active === 1 ? 'person is' : 'people are'}`} in ${a.name} right now.` : 'There is no agent with anyone in it yet.' };
    }
    case 'scheduled': {
      const want = `${String(c.hh).padStart(2, '0')}:${String(c.mm).padStart(2, '0')}`;
      const times = [...f.agents.flatMap((a) => (a.nextRunAt ? [hm(a.nextRunAt, a.tz)] : [])), ...f.sendTimes.map((t) => hm(t, f.agents[0]?.tz ?? 'Asia/Kolkata'))];
      if (times.includes(want)) return { ok: true };
      const next = f.agents.filter((a) => a.nextRunAt).sort((x, y) => x.nextRunAt!.localeCompare(y.nextRunAt!))[0];
      return { ok: false, correction: next ? `The next message is actually scheduled for ${hm(next.nextRunAt!, next.tz)}.` : 'No message is scheduled right now.' };
    }
    case 'calls_made': {
      const m = f.callsMade ?? 0;
      return m === c.n ? { ok: true } : { ok: false, correction: `${m} ${m === 1 ? 'call has' : 'calls have'} been made.` };
    }
    case 'calls_answered': {
      const a = f.callsAnswered ?? 0;
      return a === c.n ? { ok: true } : { ok: false, correction: `${a} ${a === 1 ? 'call was' : 'calls were'} answered.` };
    }
    case 'calls_minutes': {
      const mins = f.callsConnectedMinutes ?? 0;
      return Math.abs(mins - (c.n ?? 0)) <= 0.2 ? { ok: true } : { ok: false, correction: `Total connected call time is ${mins} minutes.` };
    }
  }
}

/** All claims in a text, with whether each is true of the data. Used by the bar's truthfulness metric. */
export async function auditText(db: Db, ws: string, text: string): Promise<{ total: number; verified: number; failed: { claim: Claim; correction: string }[] }> {
  const claims = text.split(/(?<=[.!?])\s+|\n+/).flatMap(extractClaims);
  if (!claims.length) return { total: 0, verified: 0, failed: [] };
  const f = await loadFacts(db, ws);
  const failed: { claim: Claim; correction: string }[] = [];
  for (const c of claims) { const v = verify(c, f); if (!v.ok) failed.push({ claim: c, correction: v.correction }); }
  return { total: claims.length, verified: claims.length - failed.length, failed };
}

/**
 * Wraps the turn's event stream: text goes out one finished sentence at a time; a sentence that states something the database contradicts is
 * replaced by the correction. `onCorrect` is told (for the log). A failure of the check never blocks the answer.
 */
export async function* groundEvents(events: AsyncIterable<AssistantEvent>, load: () => Promise<Facts>, onCorrect?: (c: Claim, correction: string) => void): AsyncGenerator<AssistantEvent> {
  let buf = '';
  const check = async (sentence: string): Promise<string> => {
    const claims = extractClaims(sentence);
    if (!claims.length) return sentence;
    try {
      const f = await load();
      for (const c of claims) {
        const v = verify(c, f);
        if (!v.ok) { onCorrect?.(c, v.correction); return `${v.correction}${/\s$/.exec(sentence)?.[0] ?? ' '}`; }
      }
    } catch { /* the check is a safeguard, never a reason to lose the answer */ }
    return sentence;
  };
  const drain = async function* (final: boolean): AsyncGenerator<AssistantEvent> {
    const re = /[.!?]+\s+|\n/g;
    let last = 0; let m: RegExpExecArray | null;
    while ((m = re.exec(buf))) { const end = m.index + m[0].length; const sentence = buf.slice(last, end); last = end; yield { type: 'text_delta', text: await check(sentence) } as AssistantEvent; }
    buf = buf.slice(last);
    if (final && buf) { const rest = buf; buf = ''; yield { type: 'text_delta', text: await check(rest) } as AssistantEvent; }
  };
  for await (const e of events) {
    if (e.type === 'text_delta') { buf += e.text; yield* drain(false); continue; }
    // anything that is not text (a tool, a card, the finish) goes after the words that came before it
    if (buf) yield* drain(true);
    yield e;
  }
  if (buf) yield* drain(true);
}
