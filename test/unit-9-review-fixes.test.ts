/** Fixes from the review of units 9.1 to 9.3: each test reproduces a problem found there. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { checkPlanAgainstRequest, extractRequestIntent, intentFromMessages } from '../src/agents/plan-check.js';
import { DEFAULT_SCHEDULE, normalizeSteps } from '../src/agents/model.js';
import { exportCallsCsv, listCalls } from '../src/voice/calls.js';

async function seed() {
  const db = await openDb();
  await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_r','R','ws-r')`);
  await db.query(`INSERT INTO leads (workspace_id, id, name, phone, consent) VALUES ('ws_r','l1','=HYPERLINK("x")','+919800011111','existing_contact')`);
  return db;
}

describe('plan check hears the owner', () => {
  const growing = (() => { const s = normalizeSteps([0, 5, 10, 15].map((d) => ({ text: 'Call', kind: 'voice' as const, delayMinutes: d }))); if (!s.ok) throw new Error(s.error); return s.steps; })();

  it('understands "10 times in the gap of 5 minutes" and "10 test calls at 5 minute intervals"', () => {
    expect(extractRequestIntent('The calls will happen 10 times in the gap of 5 minutes')).toMatchObject({ cadenceMinutes: 5, stepCount: 10 });
    expect(extractRequestIntent('run 10 test call at 5 minute intervals')).toMatchObject({ cadenceMinutes: 5, stepCount: 10 });
  });

  it('keeps what was asked after a later "yes, go ahead", and lets a later correction win', () => {
    expect(intentFromMessages(['call 4 times in the gap of 5 minutes', 'yes, go ahead'])).toMatchObject({ cadenceMinutes: 5, stepCount: 4 });
    expect(intentFromMessages(['every 5 minutes', 'make it every 10 minutes'])).toMatchObject({ cadenceMinutes: 10 });
    const res = checkPlanAgainstRequest(intentFromMessages(['call 4 times in the gap of 5 minutes', 'yes']), { steps: growing, schedule: DEFAULT_SCHEDULE, channels: ['call'] });
    expect(res.mismatches.map((m) => m.code)).toContain('cadence_mismatch');
  });
});

describe('calls export and history', () => {
  it('exports more than 100 calls, treats a formula-like name as text, and a date range covers whole India days', async () => {
    const db = await seed();
    try {
      for (let i = 0; i < 130; i++) {
        await db.query(`INSERT INTO voice_attempts (workspace_id, attempt_ref, kind, lead_id, status, outcome, queued_at, created_at) VALUES ('ws_r',$1,'instant','l1','done','no_answer','2026-11-02T20:00:00Z','2026-11-02T20:00:00Z')`, [`va_${i}`]);
      }
      const csv = await exportCallsCsv(db, 'ws_r', {});
      expect(csv.split('\n')).toHaveLength(131);
      expect(csv).toContain(`'=HYPERLINK`);
      expect((await exportCallsCsv(db, 'ws_r', {}, 100)).split('\n').at(-1)).toMatch(/Only the newest 100 calls/);
      // 20:00 UTC on 2 Nov is 01:30 on 3 Nov in India
      expect((await listCalls(db, 'ws_r', { from: '2026-11-03', to: '2026-11-03' })).summary.callsMade).toBe(130);
      expect((await listCalls(db, 'ws_r', { to: '2026-11-02' })).summary.callsMade).toBe(0);
    } finally { await db.close(); }
  });

  it('migration 022 copies length and transcript of old calls from the history', async () => {
    const db = await seed();
    try {
      await db.query(`INSERT INTO voice_attempts (workspace_id, attempt_ref, kind, lead_id, status, outcome) VALUES ('ws_r','va_old','instant','l1','done','answered')`);
      await db.query(`INSERT INTO events (workspace_id, lead_id, kind, channel, direction, payload) VALUES ('ws_r','l1','call_ended','voice','in',$1::jsonb)`, [JSON.stringify({ attemptRef: 'va_old', durationSec: 80.6, answered: true, transcript: 'agent: hi' })]);
      const sql = readFileSync(new URL('../src/migrations/022_calls_view.sql', import.meta.url), 'utf8');
      await db.query(sql.slice(sql.indexOf('UPDATE voice_attempts v SET')).trim().replace(/;$/, ''));
      expect((await db.query<any>(`SELECT duration_sec, answered, transcript FROM voice_attempts WHERE attempt_ref='va_old'`))[0]).toMatchObject({ duration_sec: 81, answered: true, transcript: 'agent: hi' });
    } finally { await db.close(); }
  });
});
