/**
 * Read-only operator report for stale pending approvals (>7d or past expires_at)
 * and stale open assistant jobs (>24h). Reads DATABASE_URL / DATABASE_PATH from
 * the process environment only; never writes to the database.
 */
import { openDb } from '../db.js';

const APPROVAL_MAX_AGE_DAYS = 7;
const JOB_MAX_AGE_HOURS = 24;

export async function runStaleReport(now = new Date()) {
  const db = await openDb(process.env.DATABASE_PATH ?? process.env.DATABASE_URL);
  try {
    const approvalCutoff = new Date(now.getTime() - APPROVAL_MAX_AGE_DAYS * 24 * 3_600_000).toISOString();
    const jobCutoff = new Date(now.getTime() - JOB_MAX_AGE_HOURS * 3_600_000).toISOString();

    const staleApprovals = await db.query<{ workspace_id: string; id: string; tool: string; summary: string; created_at: string; expires_at: string }>(
      `SELECT workspace_id, id, tool, summary, created_at, expires_at
       FROM assistant_pending
       WHERE status = 'pending' AND (expires_at <= $1::timestamptz OR created_at <= $2::timestamptz)
       ORDER BY created_at ASC LIMIT 200`,
      [now.toISOString(), approvalCutoff],
    );

    const staleJobs = await db.query<{ workspace_id: string; id: string; status: string; goal: string; updated_at: string }>(
      `SELECT workspace_id, id, status, goal, updated_at
       FROM assistant_jobs
       WHERE status IN ('planning','working','waiting_on_owner','blocked') AND updated_at <= $1::timestamptz
       ORDER BY updated_at ASC LIMIT 200`,
      [jobCutoff],
    );

    return { staleApprovals, staleJobs };
  } finally {
    await db.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runStaleReport()
    .then((r) => {
      console.log(`Stale pending approvals (${r.staleApprovals.length}):`);
      for (const a of r.staleApprovals) console.log(`  [${a.workspace_id}] ${a.id} ${a.tool} "${a.summary}" created=${a.created_at}`);
      console.log(`Stale open jobs (${r.staleJobs.length}):`);
      for (const j of r.staleJobs) console.log(`  [${j.workspace_id}] ${j.id} [${j.status}] "${j.goal}" updated=${j.updated_at}`);
    })
    .catch((e) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    });
}
