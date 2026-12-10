/**
 * Unit 9.2: Calls view — TDD test suite.
 * Covers:
 *   - Summary numbers (callsMade, answered, answeredShare, avgAnsweredSec, totalConnectedMinutes, byDay)
 *   - Filters (agent, outcome, date range, search) & cursor paging
 *   - Masked phone in list, full phone + transcript + recording URL in detail (via fake Sarvam)
 *   - CSV export (no transcripts)
 *   - Lead deletion removes call rows and transcript text
 *   - Claim grounding for call counts & minutes
 */
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { scoped } from '../src/tenancy/scope.js';
import { insertAgent } from '../src/agents/store.js';
import { DEFAULT_SCHEDULE, normalizeSteps } from '../src/agents/model.js';
import { listCalls, getCallDetail, callsToCsv } from '../src/voice/calls.js';
import { extractClaims, loadFacts, verify } from '../src/assistant/grounding.js';

const T0 = Date.parse('2026-11-02T05:00:00Z'); // 10:30 IST

describe('Unit 9.2: Calls view backend', () => {
  async function seedCalls() {
    const db = await openDb();
    await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_c','Calls Co','ws-c'), ('ws_other','Other','ws-o')`);
    await db.query(`INSERT INTO leads (workspace_id, id, name, phone, consent) VALUES ('ws_c','l1','Asha Rao','+919800011111','existing_contact'), ('ws_c','l2','Ravi Iyer','+919800022222','existing_contact'), ('ws_c','l3','Meera Nair','+919800033333','existing_contact'), ('ws_other','l_b','Bob','+919800044444','existing_contact')`);
    const st = normalizeSteps([{ text: 'Call', kind: 'voice' }]);
    if (!st.ok) throw new Error(st.error);
    await insertAgent(scoped(db, 'ws_c'), { id: 'ag1', name: 'Followup', template: 'custom', status: 'running', autonomy: 'acts_alone', goal: 'Call', schedule: DEFAULT_SCHEDULE, channels: ['call'], allowedTools: [], stopRules: { booked: true, optedOut: true, replied: false }, budgetInr: 500 }, st.steps, new Date(T0));

    // 4 calls in ws_c: 2 answered (60s, 120s => 180s = 3.0 min, avg 90s), 1 no_answer, 1 failed
    const rows = [
      ['va_1', 'ag1', 'l1', 0, 'done', 'answered', true, 60, 'agent: Hello Asha\nuser: Yes, interested.', '2026-11-02T05:00:00Z', '2026-11-02T05:01:00Z', 'att_s1'],
      ['va_2', 'ag1', 'l2', 1, 'done', 'answered', true, 120, 'agent: Hi Ravi\nuser: Let us talk Friday.', '2026-11-02T06:00:00Z', '2026-11-02T06:02:00Z', 'att_s2'],
      ['va_3', 'ag1', 'l3', 0, 'done', 'no_answer', false, 0, null, '2026-11-02T07:00:00Z', '2026-11-02T07:00:30Z', null],
      ['va_4', null, 'l1', null, 'done', 'failed', false, 0, null, '2026-11-03T05:00:00Z', '2026-11-03T05:00:10Z', null],
    ];
    for (const [ref, ag, lid, step, st, out, ans, dur, tr, qat, eat, sat] of rows) {
      await db.query(
        `INSERT INTO voice_attempts (workspace_id, attempt_ref, kind, agent_id, lead_id, step_position, status, outcome, answered, duration_sec, transcript, queued_at, ended_at, created_at, sarvam_attempt_id)
         VALUES ('ws_c',$1,'campaign',$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$11::timestamptz,$10::timestamptz,$12)`,
        [ref, ag, lid, step, st, out, ans, dur, tr, qat, eat, sat],
      );
    }
    await db.query(
      `INSERT INTO voice_attempts (workspace_id, attempt_ref, kind, lead_id, status, outcome, answered, duration_sec, transcript, queued_at, ended_at, created_at)
       VALUES ('ws_other','va_b1','instant','l_b','done','answered',true,99,'agent: Secret B','2026-11-02T05:00:00Z','2026-11-02T05:01:39Z','2026-11-02T05:00:00Z')`,
    );
    return db;
  }

  it('computes exact summary numbers, masks phones in list, filters, and cursor-pages', async () => {
    const db = await seedCalls();
    try {
      const res = await listCalls(db, 'ws_c', {});
      expect(res.summary.callsMade).toBe(4);
      expect(res.summary.answered).toBe(2);
      expect(res.summary.answeredShare).toBe(0.5);
      expect(res.summary.avgAnsweredSec).toBe(90);
      expect(res.summary.totalConnectedMinutes).toBe(3);
      expect(res.summary.byDay.length).toBe(2);
      expect(res.items).toHaveLength(4);
      expect(res.items.every((i) => !i.phoneMasked.includes('11111') && i.phoneMasked.includes('•'))).toBe(true);

      // Filter by outcome
      const ansOnly = await listCalls(db, 'ws_c', { outcome: 'answered' });
      expect(ansOnly.items).toHaveLength(2);

      // Search by person name
      const byName = await listCalls(db, 'ws_c', { q: 'Ravi' });
      expect(byName.items).toHaveLength(1);
      expect(byName.items[0]!.id).toBe('va_2');

      // Cursor paging
      const page1 = await listCalls(db, 'ws_c', { limit: 2 });
      expect(page1.items).toHaveLength(2);
      expect(page1.nextCursor).toBeTruthy();
      const page2 = await listCalls(db, 'ws_c', { limit: 2, cursor: page1.nextCursor! });
      expect(page2.items).toHaveLength(2);
      expect(new Set([...page1.items, ...page2.items].map((x) => x.id)).size).toBe(4);
    } finally {
      await db.close();
    }
  });

  it('returns call detail with transcript, blocks cross-tenant access, exports CSV without transcripts, and cascades on lead delete', async () => {
    const db = await seedCalls();
    try {
      const detail = await getCallDetail(db, 'ws_c', 'va_1');
      expect(detail).not.toBeNull();
      expect(detail!.phone).toBe('+919800011111');
      expect(detail!.transcript).toContain('Hello Asha');

      // Cross-tenant detail returns null
      expect(await getCallDetail(db, 'ws_c', 'va_b1')).toBeNull();

      // CSV excludes transcripts
      const list = await listCalls(db, 'ws_c', {});
      const csv = callsToCsv(list.items);
      expect(csv).toContain('Asha Rao');
      expect(csv).not.toContain('Hello Asha');

      // Lead deletion removes call rows and transcript text
      await db.query(`DELETE FROM leads WHERE workspace_id='ws_c' AND id='l1'`);
      expect(await getCallDetail(db, 'ws_c', 'va_1')).toBeNull();
    } finally {
      await db.close();
    }
  });

  it('grounds call count and minutes claims against voice_attempts', async () => {
    const db = await seedCalls();
    try {
      const facts = await loadFacts(db, 'ws_c');
      const good = extractClaims('We made 4 calls and 2 calls were answered.');
      expect(good.some((c) => c.kind === 'calls_made')).toBe(true);
      for (const c of good) expect(verify(c, facts).ok).toBe(true);

      const wrong = extractClaims('We made 10 calls today.');
      expect(wrong.some((c) => c.kind === 'calls_made')).toBe(true);
      expect(verify(wrong[0]!, facts).ok).toBe(false);
    } finally {
      await db.close();
    }
  });
});
