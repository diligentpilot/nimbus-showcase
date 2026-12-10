import { getAgent, getSteps, writeSteps } from '../agents/store.js';
import type { StepRow } from '../agents/model.js';
import type { Engine } from '../engine.js';
import type { ScopedDb } from '../tenancy/scope.js';
import { daysBetween, localDay } from './model.js';
import { addBoard, getMission, newPlan, type Mission } from './store.js';

// Changes the team makes to its own messages (unit 17). A new wording is tried on one person in three before it replaces the old one.
// Who answered is counted from the records and the verdict is code. Undo stops future use; nothing already sent is taken back.

const MIN_EACH = 20;
const ENOUGH_EACH = 60;
const MAX_DAYS = 14;
const SHARE = 3;                    // every third person gets the new words
const ANSWER_DAYS = 2;              // people are only counted once they have had time to answer
const CLEAR = 1.64;                 // one-sided 95%

export interface StepWords { body: string; delayMinutes: number; timing: string }
export interface Arm { sent: number; answered: number; stopped: number }
export interface Verdict { decision: 'keep' | 'revert' | 'wait'; words: string }

export function verdict(was: Arm, now: Arm, ageDays: number): Verdict {
  const counts = `original ${was.answered} of ${was.sent} answered, new ${now.answered} of ${now.sent}`;
  const rate = (n: number, of: number) => (of ? n / of : 0);
  if (now.stopped >= 3 && rate(now.stopped, now.sent) > 2 * rate(was.stopped, was.sent)) return { decision: 'revert', words: `More people asked us to stop with the new words (${now.stopped} of ${now.sent}), so the original is back.` };
  const late = ageDays >= MAX_DAYS;
  if (was.sent < MIN_EACH || now.sent < MIN_EACH) {
    return late ? { decision: 'revert', words: `Not enough data after two weeks (${counts}), so the original stays.` }
      : { decision: 'wait', words: `Not enough data yet: ${counts}. I judge from ${MIN_EACH} each.` };
  }
  const p = rate(was.answered + now.answered, was.sent + now.sent);
  const spread = Math.sqrt(p * (1 - p) * (1 / was.sent + 1 / now.sent));
  const z = spread ? (rate(now.answered, now.sent) - rate(was.answered, was.sent)) / spread : 0;
  if (z >= CLEAR && rate(now.stopped, now.sent) <= rate(was.stopped, was.sent) + 0.05) return { decision: 'keep', words: `The new words did better: ${counts}.` };
  if (z <= -CLEAR) return { decision: 'revert', words: `The new words did worse: ${counts}.` };
  if (late || (was.sent >= ENOUGH_EACH && now.sent >= ENOUGH_EACH)) return { decision: 'revert', words: `No clear difference (${counts}), so the original stays.` };
  return { decision: 'wait', words: `No clear difference yet: ${counts}.` };
}

interface Row { id: string; mission_id: string; kind: 'wording' | 'timing'; step_id: string; step_no: number; before: StepWords; after: StepWords; state: string; created_at: string }
const trialOf = async (db: ScopedDb, missionId: string) => (await db.query<Row>(`SELECT * FROM mission_changes WHERE workspace_id=$WS AND mission_id=$1 AND state='trying'`, [missionId]))[0] ?? null;
export const trying = async (db: ScopedDb, missionId: string) => !!(await trialOf(db, missionId));

export async function addChange(db: ScopedDb, m: Mission, a: { kind: 'wording' | 'timing'; step: StepRow; stepNo: number; after: StepWords; state: 'trying' | 'applied'; reason: string }, now: Date): Promise<void> {
  const before: StepWords = { body: a.step.body, delayMinutes: a.step.delayMinutes, timing: a.step.timing };
  await db.query(
    `INSERT INTO mission_changes (workspace_id, mission_id, kind, step_id, step_no, before, after, state, reason, result, created_at) VALUES ($WS,$1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10::timestamptz) ON CONFLICT DO NOTHING`,
    [m.id, a.kind, a.step.stepId, a.stepNo, JSON.stringify(before), JSON.stringify(a.after), a.state, a.reason.slice(0, 300), a.state === 'trying' ? 'Not enough data yet: it has not been judged.' : '', now.toISOString()]);
}

async function close(db: ScopedDb, id: string, state: 'kept' | 'reverted' | 'undone', result: string, now: Date): Promise<boolean> {
  return (await db.query(`UPDATE mission_changes SET state=$2, result=$3, decided_at=$4::timestamptz WHERE workspace_id=$WS AND id=$1 AND state IN ('trying','applied','kept') AND state <> $2 RETURNING id`, [id, state, result, now.toISOString()])).length > 0;
}

/** Puts words into one step of the mission's agent and records the plan version. */
async function setStep(db: ScopedDb, m: Mission, stepId: string, to: StepWords, reason: string, now: Date): Promise<void> {
  const steps = await getSteps(db, m.agentId!);
  const i = steps.findIndex((s) => s.stepId === stepId);
  if (i < 0) return;
  await writeSteps(db, m.agentId!, steps.map((s, n) => (n === i ? { ...s, ...to } : s)));
  await newPlan(db, m, reason, (plan) => ({ ...plan, steps: plan.steps.map((s, n) => (n !== i ? s : { ...s, text: to.body, ...(to.delayMinutes !== steps[i]!.delayMinutes ? { after: `after ${Math.round(to.delayMinutes / 1440)} days` } : {}) })) }), now);
}

/** What this person gets while a wording is being tried, and how their message is stamped. Null: no trial touches this step. */
export async function trialStep(db: ScopedDb, missionId: string, step: StepRow, now: Date): Promise<{ step: StepRow; extra: { changeId: number; variant: 'was' | 'new' } } | null> {
  const t = await trialOf(db, missionId);
  if (!t || t.step_id !== step.stepId) return null;
  if (step.body !== t.before.body) { await close(db, t.id, 'undone', 'You edited this message, so the test stopped.', now); return null; }
  const n = Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_sent' AND payload->>'changeId'=$1`, [String(t.id)]))[0]!.n);
  const variant = n % SHARE === SHARE - 1 ? 'new' : 'was';
  return { step: variant === 'new' ? { ...step, body: t.after.body } : step, extra: { changeId: Number(t.id), variant } };
}

async function arms(db: ScopedDb, changeId: string, now: Date): Promise<{ was: Arm; new: Arm }> {
  const rows = await db.query<{ variant: 'was' | 'new'; sent: number; answered: number; stopped: number }>(
    `WITH s AS (SELECT lead_id, payload->>'variant' AS variant, min(ts) AS at FROM events WHERE workspace_id=$WS AND kind='message_sent' AND payload->>'changeId'=$1 GROUP BY lead_id, payload->>'variant'),
     r AS (SELECT s.*, EXISTS (SELECT 1 FROM events e WHERE e.workspace_id=$WS AND e.lead_id=s.lead_id AND e.ts > s.at AND (e.kind IN ('message_received','booked') OR (e.kind='call_ended' AND e.payload->'variables'->>'interest'='interested'))) AS answered,
                    EXISTS (SELECT 1 FROM events e WHERE e.workspace_id=$WS AND e.lead_id=s.lead_id AND e.ts > s.at AND e.kind='dnc') AS stopped FROM s)
     SELECT variant, count(*)::int AS sent, count(*) FILTER (WHERE answered)::int AS answered, count(*) FILTER (WHERE stopped)::int AS stopped
       FROM r WHERE answered OR stopped OR at <= $2::timestamptz GROUP BY variant`, [String(changeId), new Date(now.getTime() - ANSWER_DAYS * 86_400_000).toISOString()]);
  const of = (v: string): Arm => { const x = rows.find((r) => r.variant === v); return { sent: Number(x?.sent ?? 0), answered: Number(x?.answered ?? 0), stopped: Number(x?.stopped ?? 0) }; };
  return { was: of('was'), new: of('new') };
}

/** The daily look at a wording being tried. */
export async function judge(engine: Engine, m: Mission): Promise<void> {
  const db = engine.sdb;
  const t = await trialOf(db, m.id);
  if (!t || !m.agentId) return;
  const now = engine.now();
  const step = (await getAgent(db, m.agentId)) ? (await getSteps(db, m.agentId)).find((s) => s.stepId === t.step_id) : undefined;
  if (!step || step.body !== t.before.body) { await close(db, t.id, 'undone', 'You edited this message, so the test stopped.', now); return; }
  const a = await arms(db, t.id, now);
  const v = verdict(a.was, a.new, daysBetween(localDay(new Date(t.created_at), m.tz), localDay(now, m.tz)));
  if (v.decision === 'wait') { await db.query(`UPDATE mission_changes SET result=$2 WHERE workspace_id=$WS AND id=$1 AND state='trying'`, [t.id, v.words]); return; }
  if (!(await close(db, t.id, v.decision === 'keep' ? 'kept' : 'reverted', v.words, now))) return;
  if (v.decision === 'keep') await setStep(db, m, t.step_id, t.after, `The new words for message ${t.step_no} did better`, now);
  await addBoard(db, m.id, 'change', `${v.decision === 'keep' ? `Kept the new words for message ${t.step_no}.` : `Dropped the new words for message ${t.step_no}.`} ${v.words}`, now);
}

export type UndoResult = { ok: true } | { ok: false; error: 'not_found' | 'nothing_to_undo' | 'changed_since' };

export async function undoChange(db: ScopedDb, missionId: string, changeId: number, now: Date): Promise<UndoResult> {
  const m = await getMission(db, missionId);
  const c = m ? (await db.query<Row>(`SELECT * FROM mission_changes WHERE workspace_id=$WS AND mission_id=$1 AND id=$2`, [missionId, changeId]))[0] : undefined;
  if (!m || !c) return { ok: false, error: 'not_found' };
  if (!['trying', 'applied', 'kept'].includes(c.state)) return { ok: false, error: 'nothing_to_undo' };
  const what = c.kind === 'wording' ? `new words for message ${c.step_no}` : `new timing for message ${c.step_no}`;
  if (c.state === 'trying') {
    if (!(await close(db, c.id, 'undone', 'You stopped the test. Everyone from now on gets the original.', now))) return { ok: false, error: 'nothing_to_undo' };
  } else {
    const step = m.agentId ? (await getSteps(db, m.agentId)).find((s) => s.stepId === c.step_id) : undefined;
    if (!step || step.body !== c.after.body || step.delayMinutes !== c.after.delayMinutes) return { ok: false, error: 'changed_since' };
    if (!(await close(db, c.id, 'undone', 'Undone by you. What was already sent stays sent.', now))) return { ok: false, error: 'nothing_to_undo' };
    await setStep(db, m, c.step_id, c.before, `You undid the ${what}`, now);
  }
  await addBoard(db, m.id, 'decision', `You undid the ${what}. It is not used from now on; what was already sent stays sent.`, now);
  return { ok: true };
}
