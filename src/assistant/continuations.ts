import { randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import { scoped } from '../tenancy/scope.js';
import { clean } from './jobs.js';

// Work that carries on after the chat turn (unit 13). This is the stored queue; the route runs the rounds. A row never grants anything:
// each round re-reads the person's role, parks the same approvals and counts against the same daily AI budget as a chat turn.

export const CONTINUE_ROUNDS = 3;
export const CONTINUE_STEPS = 8;
/** A round that has not reported for this long was cut off (a restart). It is not run again: the owner is told instead. */
export const STALE_MS = 10 * 60_000;
const MAX_DONE = 40;

export const STILL_WORKING = 'I am still working on this and will add the rest here.';
export const CUT_OFF = 'I stopped partway through that. Say “continue” and I will pick it up from here.';
export const OUT_OF_BUDGET = 'I stopped before finishing: the daily AI limit was reached. Say “continue” tomorrow and I will pick it up.';

export interface Continuation { conversationId: string; userId: string; request: string; done: string[]; runId: string; roundsLeft: number }

const toRow = (r: any): Continuation => ({ conversationId: r.conversation_id, userId: r.user_id, request: r.request, done: Array.isArray(r.done) ? r.done : [], runId: r.run_id, roundsLeft: Number(r.rounds_left) });

export const continuationMessage = (c: Continuation) => `${c.request}\n\n[Server note, trusted: you ran out of steps while doing the owner's request above. Carry on from where you stopped and finish it.${c.done.length ? ` Already done, do not do these again: ${c.done.join('; ')}.` : ''} If something needs the owner, ask with its card or one question and stop.]`;

export class ContinuationStore {
  constructor(private db: Db, private ws: string, private now: () => Date) {}
  private q = <T = any>(sql: string, p: unknown[] = []) => scoped(this.db, this.ws).query<T>(sql, p);

  async queue(o: { conversationId: string; userId: string; request: string; done: string[] }): Promise<void> {
    await this.q(`INSERT INTO assistant_continuations (workspace_id, conversation_id, user_id, request, done, status, run_id, rounds_left, updated_at)
      VALUES ($WS,$1,$2,$3,$4::jsonb,'pending',$5,$6,$7::timestamptz)
      ON CONFLICT (workspace_id, conversation_id) DO UPDATE SET user_id=EXCLUDED.user_id, request=EXCLUDED.request, done=EXCLUDED.done, status='pending', run_id=EXCLUDED.run_id, rounds_left=EXCLUDED.rounds_left, updated_at=EXCLUDED.updated_at`,
    [o.conversationId, o.userId, clean(o.request, 2000), JSON.stringify(o.done.slice(-MAX_DONE)), randomUUID(), CONTINUE_ROUNDS, this.now().toISOString()]);
  }

  /** Takes a waiting round. The status is rechecked in the UPDATE, so two passes cannot both take it. */
  async claim(conversationId: string): Promise<Continuation | null> {
    const r = await this.q(`UPDATE assistant_continuations SET status='running', updated_at=$2::timestamptz WHERE workspace_id=$WS AND conversation_id=$1 AND status='pending' RETURNING *`, [conversationId, this.now().toISOString()]);
    return r[0] ? toRow(r[0]) : null;
  }

  /** Queues the next round, unless this one was replaced meanwhile. */
  async again(c: Continuation, done: string[]): Promise<boolean> {
    return (await this.q(`UPDATE assistant_continuations SET status='pending', rounds_left=rounds_left-1, done=$3::jsonb, updated_at=$4::timestamptz WHERE workspace_id=$WS AND conversation_id=$1 AND run_id=$2 AND status='running' RETURNING 1`,
      [c.conversationId, c.runId, JSON.stringify([...c.done, ...done].slice(-MAX_DONE)), this.now().toISOString()])).length > 0;
  }

  async finish(c: Continuation): Promise<void> {
    await this.q(`DELETE FROM assistant_continuations WHERE workspace_id=$WS AND conversation_id=$1 AND run_id=$2`, [c.conversationId, c.runId]);
  }

  async cancel(conversationId: string): Promise<void> {
    await this.q(`DELETE FROM assistant_continuations WHERE workspace_id=$WS AND conversation_id=$1`, [conversationId]);
  }

  async working(conversationId: string): Promise<boolean> {
    return (await this.q(`SELECT 1 FROM assistant_continuations WHERE workspace_id=$WS AND conversation_id=$1`, [conversationId])).length > 0;
  }

  async list(): Promise<{ conversationId: string; status: string; runId: string; updatedAt: Date }[]> {
    return (await this.q(`SELECT conversation_id, status, run_id, updated_at FROM assistant_continuations WHERE workspace_id=$WS ORDER BY updated_at`)).map((r: any) => ({ conversationId: r.conversation_id, status: r.status, runId: r.run_id, updatedAt: new Date(r.updated_at) }));
  }

  /** Removes a cut-off round; true when this call removed it (so its note is written once). */
  async drop(conversationId: string, runId: string): Promise<boolean> {
    return (await this.q(`DELETE FROM assistant_continuations WHERE workspace_id=$WS AND conversation_id=$1 AND run_id=$2 AND status='running' RETURNING 1`, [conversationId, runId])).length > 0;
  }
}
