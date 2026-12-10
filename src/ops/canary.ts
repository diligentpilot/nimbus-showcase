import type { Db } from '../db.js';
import { Engine } from '../engine.js';
import { FakeAdapter } from '../channels/fake.js';
import { defaultPolicy } from '../policy.js';
import { runAgents } from '../agents/runner.js';
import { deleteAgent, listAgents } from '../agents/store.js';
import { IncidentStore } from '../assistant/incidents.js';
import { GtmRepo } from '../assistant/repo.js';
import { ApprovalGuard, type ToolContext } from '../assistant/tools/registry.js';
import { AGENT_BUILDER_TOOLS } from '../assistant/tools/agent-builder.js';
import { recordAck } from '../sending.js';
import { scoped } from '../tenancy/scope.js';

// THE PRODUCTION CANARY (unit 6.11): "is it really working?", checked every hour on the live database in a dedicated workspace that can never
// reach a real person. It uses a FAKE channel adapter (an in-memory recorder, never a real send) and goes through the REAL tools and the REAL
// runner: create an agent with propose_agent and launch_agent, enrol a canary lead, run the runner, and verify that a send was recorded and the
// next step is scheduled. A failure writes a `canary_failed` incident. The last result is stored in the canary workspace (settings CANARY_LAST)
// and shown, with no secrets, at GET /health/canary. `npm run canary:setup` creates the workspace; `npm run canary -- run` runs one check.

export const CANARY_WS = 'ws_canary';
const LAST_KEY = 'CANARY_LAST';
export const CANARY_EVERY_MS = 3_600_000;

export interface CanaryCheck { name: string; ok: boolean; detail?: string }
export interface CanaryResult { ok: boolean; at: string; durationMs: number; checks: CanaryCheck[] }

const q = (db: Db, sql: string, p: unknown[] = []) => db.query(sql, p);

/** Creates the canary workspace, its lead and its one-time acknowledgement. Safe to run again. */
export async function setupCanary(db: Db, now: Date = new Date()): Promise<{ created: boolean }> {
  const had = (await q(db, `SELECT 1 FROM workspaces WHERE id=$1`, [CANARY_WS])).length > 0;
  if (!had) await q(db, `INSERT INTO workspaces (id, name, slug) VALUES ($1,'Canary (never sends)','canary')`, [CANARY_WS]);
  const s = scoped(db, CANARY_WS);
  if (!(await s.query(`SELECT 1 FROM leads WHERE workspace_id=$WS AND id='canary_lead'`)).length) {
    await s.query(`INSERT INTO leads (id, workspace_id, name, company, email, phone, status, consent, attrs) VALUES ('canary_lead', $WS, 'Canary Lead', 'Canary', 'canary@example.invalid', '+910000000001', 'NEW', 'owner_provided', '{"test_contact":true}'::jsonb)`);
  }
  await recordAck(db, CANARY_WS, { userId: 'canary', role: 'owner', at: now });
  return { created: !had };
}

export async function canaryExists(db: Db): Promise<boolean> { return (await q(db, `SELECT 1 FROM workspaces WHERE id=$1`, [CANARY_WS])).length > 0; }

export async function lastCanary(db: Db): Promise<CanaryResult | null> {
  try {
    const r = (await scoped(db, CANARY_WS).query(`SELECT value FROM settings WHERE workspace_id=$WS AND key=$1`, [LAST_KEY]))[0];
    return r ? (JSON.parse(r.value) as CanaryResult) : null;
  } catch { return null; }
}

async function save(db: Db, r: CanaryResult) {
  await scoped(db, CANARY_WS).query(`INSERT INTO settings (workspace_id, key, value, is_secret, updated_at) VALUES ($WS,$1,$2,false,now()) ON CONFLICT (workspace_id, key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [LAST_KEY, JSON.stringify(r)]);
}

/** Runs one canary check. Never throws; the result says what failed. */
export async function runCanary(db: Db, o: { now?: () => Date } = {}): Promise<CanaryResult> {
  const t0 = Date.now();
  const now = o.now ?? (() => new Date());
  const checks: CanaryCheck[] = [];
  const check = (name: string, ok: boolean, detail?: string) => { checks.push({ name, ok, ...(detail ? { detail } : {}) }); return ok; };
  const s = scoped(db, CANARY_WS);
  try {
    if (!(await canaryExists(db))) throw new Error('the canary workspace does not exist: run npm run canary:setup');
    // clean up the last run: no canary agent is left, and old canary events are pruned
    for (const a of await listAgents(s)) await deleteAgent(s, a.id);
    await s.query(`DELETE FROM assistant_agent_drafts WHERE workspace_id=$WS`);
    await s.query(`DELETE FROM events WHERE workspace_id=$WS AND ts < $1::timestamptz`, [new Date(now().getTime() - 2 * 86_400_000).toISOString()]);
    await s.query(`UPDATE leads SET status='NEW', attrs='{"test_contact":true}'::jsonb WHERE workspace_id=$WS AND id='canary_lead'`);

    const fake = { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') };
    const engine = new Engine({ db, workspaceId: CANARY_WS, adapters: fake, policy: defaultPolicy, approval: 'off', sendingMode: 'free', paceBursts: false, honorOptOuts: true, now });
    const rt = { workspaceId: CANARY_WS, engine, config: undefined, env: {}, policy: defaultPolicy, approval: 'off', channels: { dryRun: { email: false, whatsapp: false, voice: false } }, seen: { ea: new Set(), sarvam: new Set() } } as unknown as Awaited<ReturnType<ToolContext['runtime']>>;
    const ctx: ToolContext = {
      db, workspaceId: CANARY_WS, userId: 'canary', role: 'owner', signal: new AbortController().signal, conversationId: 'canary', now,
      repo: new GtmRepo(db, CANARY_WS), services: { whatsappPairing: () => 'connected' } as ToolContext['services'], engine: async () => engine, runtime: async () => rt,
      emitBlock: () => undefined, turn: { createdApprovals: new Set() }, guard: new ApprovalGuard(),
    };
    const tool = (name: string) => AGENT_BUILDER_TOOLS.find((t) => t.name === name)!;

    // 1. the real tools: plan, then launch
    const plan = await tool('propose_agent').execute({ name: 'Canary hello', template: 'custom', goal: 'Check that sending works', audienceLeadIds: ['canary_lead'], window: { days: 'every_day', from: '00:00', to: '23:59' }, steps: [{ text: 'Canary hello {first_name}', kind: 'whatsapp' }, { text: 'Canary again', kind: 'whatsapp', delayMinutes: 5 }] } as never, ctx) as { draftId: string };
    check('plan created through the real tool', !!plan?.draftId);
    const launched = await tool('launch_agent').execute({ draftId: plan.draftId } as never, ctx) as { agentId: string; started: boolean; enrolled: number };
    check('agent launched and the canary lead is in it', launched.started === true && launched.enrolled === 1, `started=${launched.started} enrolled=${launched.enrolled}`);

    // 2. the real runner: a send is recorded and the next step is scheduled
    await runAgents(engine, { rng: () => 0.5 });
    const sent = Number((await s.query(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$WS AND kind='message_sent' AND payload->>'tag'=$1`, [`agent:${launched.agentId}`]))[0].n);
    check('a send was recorded', sent === 1 && fake.whatsapp.sent.length === 1, `events=${sent} adapter=${fake.whatsapp.sent.length}`);
    const enr = (await s.query(`SELECT current_step, state, next_run_at FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1`, [launched.agentId]))[0];
    const wait = enr?.next_run_at ? new Date(enr.next_run_at).getTime() - now().getTime() : -1;
    check('the next step is scheduled', !!enr && enr.state === 'active' && Number(enr.current_step) === 1 && wait > 3 * 60_000 && wait < 7 * 60_000, enr ? `step=${enr.current_step} state=${enr.state} in ${Math.round(wait / 1000)}s` : 'no enrolment');
    await deleteAgent(s, launched.agentId);
  } catch (e) {
    check('the check ran to the end', false, e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200));
  }
  const result: CanaryResult = { ok: checks.length > 0 && checks.every((c) => c.ok), at: now().toISOString(), durationMs: Date.now() - t0, checks };
  try {
    if (await canaryExists(db)) {
      await save(db, result);
      if (!result.ok) {
        const bad = checks.filter((c) => !c.ok);
        await new IncidentStore(db, CANARY_WS, now).record({ kind: 'canary_failed', conversationId: 'canary', blocker: bad[0]?.name ?? 'unknown', context: { steps: [], tools: [], turn: { reason: 'canary', steps: 0, textChars: 0, model: 'scripted' }, messages: [], note: bad.map((c) => `${c.name}${c.detail ? ` (${c.detail})` : ''}`).join('; ').slice(0, 600) } });
      }
    }
  } catch { /* recording is best effort */ }
  return result;
}

/** Called from the runner loop: runs the canary when the last one is more than an hour old. Cheap when nothing is due. */
export function canaryScheduler(db: Db, o: { everyMs?: number; now?: () => Date } = {}) {
  let running = false;
  return async function maybeRun(): Promise<CanaryResult | null> {
    if (running) return null;
    running = true;
    try {
      if (!(await canaryExists(db))) return null;
      const last = await lastCanary(db);
      if (last && (o.now?.() ?? new Date()).getTime() - new Date(last.at).getTime() < (o.everyMs ?? CANARY_EVERY_MS)) return null;
      return await runCanary(db, o.now ? { now: o.now } : {});
    } finally { running = false; }
  };
}
