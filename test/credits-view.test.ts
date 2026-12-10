/** Unit 11.3: the credits a workspace can see. Real app, PGlite, no network. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { buildWorld, type Tenant, type World } from './helpers-isolation.js';
import { adjust, drainMetering, grant, meter } from '../src/credits/service.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let w: World; let A: Tenant; let B: Tenant;
const get = async (t: Tenant, q = '', who: any = t.users.owner) => { const r = await w.call('GET', `/api/v1/workspaces/${t.wsId}/credits${q}`, who); return { status: r.status, body: (await r.json()) as any }; };
const db = () => w.app.engine.db;

beforeAll(async () => {
  w = await buildWorld(); A = w.A; B = w.B;
  await w.app.settled(); await drainMetering();
  for (const t of [A, B]) for (const table of ['credit_ledger', 'credit_grants', 'usage_events', 'credit_usage_daily']) await db().query(`DELETE FROM ${table} WHERE workspace_id = $1`, [t.wsId]);
  const now = (await w.app.runtime.get(A.wsId)).engine.now();
  const old = new Date(now.getTime() - 60 * 86_400_000);
  const agent = (await db().query<{ id: string; name: string }>(`SELECT id, name FROM agents WHERE workspace_id = $1 ORDER BY id LIMIT 1`, [A.wsId]))[0]!;
  await grant(db(), A.wsId, { source: 'manual', credits: 1000, reason: 'Welcome credits', at: now });
  await adjust(db(), A.wsId, { credits: -5, reason: 'Correction', at: now });
  await meter(db(), A.wsId, { sku: 'email.send', quantity: 1, sourceType: 'event', sourceRef: '1', at: now, agentId: agent.id });
  await meter(db(), A.wsId, { sku: 'email.send', quantity: 1, sourceType: 'event', sourceRef: '2', at: now, agentId: 'ag_gone' });
  await meter(db(), A.wsId, { sku: 'voice.call', quantity: 60, sourceType: 'event', sourceRef: '3', at: now });
  await meter(db(), A.wsId, { sku: 'email.send', quantity: 1, sourceType: 'event', sourceRef: '4', at: old });
  await meter(db(), A.wsId, { sku: 'brand.new', quantity: 2, sourceType: 'event', sourceRef: '5', at: now });
  await grant(db(), B.wsId, { source: 'manual', credits: 77, reason: 'Secret of B', at: now });
});
afterAll(async () => { await w?.close(); });

describe('credits a workspace can see', () => {
  it('shows the balance and what used it in the period, in plain names, with no rupee costs', async () => {
    const r = await get(A);
    expect(r.status).toBe(200);
    // 1000 - 5 - (2 + 2 + 50 + 2 older)
    expect(r.body).toMatchObject({ balance: 939, added: 1000, corrected: -5, usedEver: 56, usedInPeriod: 54, days: 30, notPriced: 1 });
    expect(r.body.items.find((i: any) => i.label === 'Email sent')).toMatchObject({ count: 2, credits: 4, paidBy: 'credits' });
    expect(r.body.items.find((i: any) => i.label === 'Call time')).toMatchObject({ quantity: 60, unit: 'second', credits: 50 });
    const names = r.body.agents.map((a: any) => a.name);
    expect(names).toContain('A deleted agent');
    expect(names).toContain('Not from an agent');
    expect(r.body.agents.reduce((s: number, a: any) => s + a.credits, 0)).toBe(54);
    expect(r.body.daily.reduce((s: number, d: any) => s + d.credits, 0)).toBe(54);
    expect(r.body.history.map((h: any) => [h.kind, h.credits, h.note])).toEqual(expect.arrayContaining([['added', 1000, 'Welcome credits'], ['correction', -5, 'Correction']]));
    expect(JSON.stringify(r.body)).not.toMatch(/inr|costInr|Secret of B/i);
  });

  it('takes a longer period', async () => {
    expect((await get(A, '?days=90')).body).toMatchObject({ days: 90, usedInPeriod: 56 });
    for (const q of ['?days=0', '?days=367', '?days=x']) expect((await get(A, q)).status).toBe(400);
  });

  it('is for owners and admins only, read only, and each business sees its own', async () => {
    expect((await get(A, '', A.users.admin)).status).toBe(200);
    for (const u of [A.users.member, A.users.viewer]) expect((await get(A, '', u)).status).toBe(403);
    expect([403, 404]).toContain((await get(A, '', B.users.owner)).status);
    expect((await w.call('POST', `/api/v1/workspaces/${A.wsId}/credits`, A.users.owner, {})).status).toBe(405);
    const b = (await get(B)).body;
    expect(b).toMatchObject({ balance: 77, usedEver: 0, items: [], agents: [] });
    expect(JSON.stringify(b)).not.toContain('Welcome credits');
  });
});
