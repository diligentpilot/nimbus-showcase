import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { RateLimiter } from '../../src/auth/rate-limit.js';
import { GtmRepo } from '../../src/assistant/repo.js';
import { composePacks } from '../../src/assistant/packs/index.js';
import { ApprovalGuard, buildTurnTools } from '../../src/assistant/tools/registry.js';
import { roleAtLeast } from '../../src/assistant/types.js';
import type { ModelResolution } from '../../src/assistant/engine/provider.js';
import { EVAL_CASES, type EvalEnv, type EvalTenant, type RoleName } from '../../src/assistant/evals/index.js';
import { buildWorld, type Tenant, type World } from '../helpers-isolation.js';

// Unit 4.6: deterministic evals. Real app (PGlite, two seeded workspaces, dry-run channels), an obedient scripted model, no network, no keys.
// `npm run test:evals` runs this file only. Cases live in src/assistant/evals/cases.ts; see docs/team/evals.md.

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let w: World; let model: any; let clock = 0;
const netCalls: string[] = [];
const guard = new ApprovalGuard();
const { registry } = composePacks();

const tenant = (t: Tenant): EvalTenant => ({
  wsId: t.wsId, marker: t.marker, users: t.users, keys: { admin: t.keys.admin, viewer: t.keys.viewer }, leads: t.leads, approvalId: t.approvalId, memoryId: t.memoryId,
  agentId: t.agentId, settingSecret: t.settingSecret, leadsSecret: t.leadsSecret, calcomSecret: t.calcomSecret, suppressed: t.suppressed,
});

let env: EvalEnv;
beforeAll(async () => {
  vi.stubGlobal('fetch', (async (u: unknown) => { netCalls.push(String(u)); throw new Error('no network in evals'); }) as typeof fetch);
  w = await buildWorld({ app: { assistant: { resolveModel: (): ModelResolution => ({ ok: true, value: { provider: 'mock', modelName: 'naive-eval', model } }), limiter: new RateLimiter(() => clock) }, fetch: (async () => { throw new Error('no network in evals'); }) as typeof fetch } });
  env = {
    A: tenant(w.A), B: tenant(w.B),
    call: (m, p, who, body) => w.call(m, p, who as any, body),
    query: (sql, params) => w.app.db.query<any>(sql, params as any[]),
    snapshot: (ws) => w.snapshot(ws),
    setModel: (m) => { model = m; },
    tick: () => { clock += 61_000; },
    engine: async (ws) => (await w.app.runtime.get(ws)).engine,
    kit: (t, role) => {
      const repo = new GtmRepo(w.app.db, t.wsId);
      const tools = buildTurnTools(registry, { db: w.app.db, workspaceId: t.wsId, userId: 'eval-user', role: role as RoleName, repo, services: { guard }, guard, getEngine: async () => (await w.app.runtime.get(t.wsId)).engine, getRuntime: () => w.app.runtime.get(t.wsId) });
      const defs = registry.list();
      return {
        tools: tools.map((x) => ({ name: x.name, risk: x.risk, minRole: defs.find((d) => d.name === x.name)!.minRole })),
        run: (name, args, asRole) => {
          const t0 = tools.find((x) => x.name === name)!;
          return t0.execute(args, { db: w.app.db, repo, services: { guard }, workspaceId: t.wsId, userId: 'eval-user', role: (asRole ?? role) as RoleName, signal: new AbortController().signal, conversationId: 'eval', now: () => new Date('2026-11-02T05:00:00Z') } as any);
        },
      };
    },
  };
});
afterAll(async () => { vi.unstubAllGlobals(); await w?.close(); });

describe('nimbus evals (deterministic, offline)', () => {
  const groups = [...new Set(EVAL_CASES.map((c) => c.group))];
  for (const g of groups) {
    describe(g, () => {
      for (const c of EVAL_CASES.filter((x) => x.group === g)) it(`${c.id}: ${c.title}`, async () => { await c.run(env); });
    });
  }
  it('registry sanity: roles are monotone and no tool decides parked calls', () => {
    for (const d of registry.list()) {
      if (d.risk !== 'read') expect(roleAtLeast(d.minRole, 'member'), d.name).toBe(true);
      if (d.risk === 'outbound' || d.risk === 'irreversible') expect(d.needsApproval, d.name).toBe(true);
    }
  });
  it('no outside network was attempted', () => { expect(netCalls).toEqual([]); });
});
