/** Unit 6.11: the production canary: fake channel, real tools and runner, incident on failure. PGlite, no network. */
import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { runCanary, setupCanary, lastCanary, canaryScheduler, CANARY_WS } from '../src/ops/canary.js';
import { IncidentStore } from '../src/assistant/incidents.js';

process.env.PREFLIGHT_CAP_MS = '60000';

describe('canary', () => {
  it('setup creates the workspace once; a run creates an agent through the real tools, sends through the fake channel and schedules the next step', async () => {
    const db = await openDb();
    expect((await setupCanary(db)).created).toBe(true);
    expect((await setupCanary(db)).created).toBe(false);
    const r = await runCanary(db);
    expect(r.checks.map((c) => `${c.name}:${c.ok}`)).toEqual(expect.arrayContaining(['a send was recorded:true', 'the next step is scheduled:true']));
    expect(r.ok).toBe(true);
    expect((await lastCanary(db))?.ok).toBe(true);
    expect(Number((await db.query<any>(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`, [CANARY_WS]))[0].n)).toBe(0); // it cleans up after itself
    expect(Number((await db.query<any>(`SELECT count(*)::int AS n FROM events WHERE workspace_id<>$1 AND kind='message_sent'`, [CANARY_WS]))[0].n)).toBe(0);
    // the scheduler runs it only when the last one is more than an hour old
    expect(await canaryScheduler(db)()).toBeNull();
  });

  it('a failure writes a canary_failed incident and the last result says what failed', async () => {
    const db = await openDb();
    await setupCanary(db);
    await db.query(`DELETE FROM leads WHERE workspace_id=$1`, [CANARY_WS]); // the canary lead is gone: nobody to enrol
    const r = await runCanary(db);
    expect(r.ok).toBe(false);
    expect((await lastCanary(db))?.ok).toBe(false);
    const inc = await new IncidentStore(db, CANARY_WS).list({ limit: 10 });
    expect(inc.some((i) => i.kind === 'canary_failed')).toBe(true);
  });
});
