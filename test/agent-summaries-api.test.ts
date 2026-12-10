/** Unit 8.2: GET /agents served from the stored summaries (shape, paging, search, state filter, query count), inline refresh after edits, and tenant isolation. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { buildWorld, type Tenant, type World } from './helpers-isolation.js';
import { scoped } from '../src/tenancy/scope.js';
import { listAgentSummaries, refreshByIds } from '../src/agents/summaries.js';
import { defaultPolicy } from '../src/policy.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let w: World; let A: Tenant; let B: Tenant;
const WS = (t: Tenant, p = '') => `/api/v1/workspaces/${t.wsId}${p}`;
const call = async (t: Tenant, m: string, p: string, body?: unknown) => { const r = await w.call(m, WS(t, p), t.users.member, body); return { status: r.status, body: (await r.json()) as any }; };
const rows = (t: Tenant) => w.app.db.query<any>(`SELECT * FROM agent_summaries WHERE workspace_id=$1 ORDER BY agent_id`, [t.wsId]);
const mk = async (t: Tenant, name: string, extra: Record<string, unknown> = {}) => (await call(t, 'POST', '/agents', { name, template: 'custom', steps: ['Send a WhatsApp hello to {{first_name}}'], ...extra })).body.agent;

beforeAll(async () => { w = await buildWorld(); A = w.A; B = w.B; });
afterAll(async () => { await w?.close(); });

describe('GET /agents from the stored summaries', () => {
  it('keeps the shape: every listed agent equals its live single-agent GET, and the old callers still work with no parameters', async () => {
    await mk(A, 'Shape one'); await mk(A, 'Shape two', { template: 'lead_outreach' });
    await w.app.summaries.tick(); // a change made by direct SQL (the seed's enrolment) shows up within one runner tick
    const list = await call(A, 'GET', '/agents');
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body.agents)).toBe(true);
    expect(list.body.agents.length).toBeGreaterThanOrEqual(3);
    expect(list.body).toMatchObject({ total: list.body.agents.length, limit: 50, offset: 0 });
    for (const a of list.body.agents) {
      const { replies: _singleOnly, ...single } = (await call(A, 'GET', `/agents/${a.id}`)).body.agent; // how it answers is not in the list
      expect(single, a.name).toEqual(a);
    }
    // the seeded person who was enrolled by direct SQL is counted (the trigger marked the row and the list refreshed or the runner did)
    const seeded = list.body.agents.find((a: any) => a.id === A.agentId);
    expect(seeded.people).toMatchObject({ inFlow: 1, ever: 1 });
  });

  it('pages, searches and filters on the server', async () => {
    for (let i = 1; i <= 5; i++) await mk(A, `Pager ${i}`, { goal: i === 2 ? 'Chase the QUOTE requests' : 'plain goal' });
    const all = (await call(A, 'GET', '/agents?limit=200')).body;
    const p1 = (await call(A, 'GET', '/agents?limit=2')).body; const p2 = (await call(A, 'GET', '/agents?limit=2&offset=2')).body;
    expect(p1.agents).toHaveLength(2); expect(p2.agents).toHaveLength(2);
    expect(p1.total).toBe(all.total); expect(p2.offset).toBe(2);
    expect([...p1.agents, ...p2.agents].map((a: any) => a.id)).toEqual(all.agents.slice(0, 4).map((a: any) => a.id)); // same order, no overlap
    expect((await call(A, 'GET', `/agents?limit=2&offset=${all.total}`)).body).toMatchObject({ agents: [], total: all.total });
    expect((await call(A, 'GET', '/agents?limit=9999')).body.limit).toBe(200);
    expect((await call(A, 'GET', '/agents?limit=0')).body.limit).toBe(50);
    expect((await call(A, 'GET', '/agents?limit=-5')).body.limit).toBe(1);
    // search: name or goal, any case, wildcard characters are literal
    expect((await call(A, 'GET', '/agents?q=pager%203')).body.agents.map((a: any) => a.name)).toEqual(['Pager 3']);
    expect((await call(A, 'GET', '/agents?q=quote')).body.agents.map((a: any) => a.name)).toEqual(['Pager 2']);
    expect((await call(A, 'GET', '/agents?q=%25')).body).toMatchObject({ agents: [], total: 0 });
    expect((await call(A, 'GET', '/agents?q=pager')).body.total).toBe(5);
    // state: the same words the web derives. Drafts first, then pause one and archive another.
    expect((await call(A, 'GET', '/agents?state=draft&q=pager')).body.total).toBe(5);
    expect((await call(A, 'GET', '/agents?state=working&q=pager')).body.total).toBe(0);
    const id = (await call(A, 'GET', '/agents?q=Pager%201')).body.agents[0].id;
    await call(A, 'POST', `/agents/${id}/start`, {});
    expect((await call(A, 'GET', '/agents?state=working&q=pager')).body.agents.map((a: any) => a.name)).toEqual(['Pager 1']);
    await call(A, 'POST', `/agents/${id}/pause`, {});
    expect((await call(A, 'GET', '/agents?state=paused&q=pager')).body.agents.map((a: any) => a.name)).toEqual(['Pager 1']);
    expect((await call(A, 'GET', '/agents?state=draft&q=pager&limit=2&offset=3')).body).toMatchObject({ total: 4 });
    expect((await call(A, 'GET', '/agents?state=bogus')).status).toBe(400);
    expect((await call(A, 'GET', '/agents?limit=abc')).status).toBe(400);
    // archived agents stay in the plain list (back compatible) and can be hidden
    await w.app.db.query(`UPDATE agents SET stop_rules = stop_rules || '{"archived":true}'::jsonb WHERE workspace_id=$1 AND id=$2`, [A.wsId, id]);
    expect((await call(A, 'GET', '/agents?q=Pager%201')).body.agents[0].archived).toBe(true);
    expect((await call(A, 'GET', '/agents?q=Pager%201&archived=hide')).body.total).toBe(0);
  });

  it('answers with a constant number of database queries however many agents there are', async () => {
    const counter = async () => {
      let n = 0; const db = w.app.db as any; const orig = db.query.bind(db);
      db.query = (s: string, p?: unknown[]) => { n++; return orig(s, p); };
      const r = await call(A, 'GET', '/agents');
      db.query = orig;
      return { n, agents: r.body.agents.length };
    };
    await counter(); // settle: any row that is not yet fresh is recomputed once
    await w.app.summaries.tick();
    const few = await counter();
    for (let i = 0; i < 30; i++) await mk(A, `Many ${i}`);
    await w.app.summaries.tick();
    await w.app.summaries.tick();
    const many = await counter();
    expect(many.agents).toBeGreaterThanOrEqual(few.agents + 30);
    expect(many.n).toBe(few.n);
    console.info(`[query counts] GET /agents: ${few.n} queries for ${few.agents} agents, ${many.n} for ${many.agents} (the single list query plus the request's own auth and workspace lookups)`);
    expect(many.n).toBeLessThanOrEqual(13); // 13: the channel registry also looks for a connected mailbox (unit 19)
  });
});

describe('an edit through the API refreshes the row before it answers', () => {
  it('create, patch, steps, start and pause leave a clean, current row; the next list read needs no recompute', async () => {
    const a = await mk(A, 'Inline agent');
    const row = async () => (await rows(A)).find((r) => r.agent_id === a.id);
    expect(await row()).toMatchObject({ dirty_at: null, status: 'draft' });
    const r1 = await call(A, 'PUT', `/agents/${a.id}/steps`, { steps: ['Send a WhatsApp hello', 'If no reply in 2 days, send an email'] });
    expect((await row()).flow).toHaveLength(4); // trigger, two steps, end
    expect(r1.body.agent.flow).toHaveLength(4);
    await call(A, 'PATCH', `/agents/${a.id}`, { window: { days: 'weekdays', from: '09:00', to: '12:00' }, budget: 77 });
    await call(A, 'POST', `/agents/${a.id}/start`, {});
    expect(await row()).toMatchObject({ status: 'running', dirty_at: null });
    expect((await row()).next_enrolled).toBe(0);
    await call(A, 'POST', `/agents/${a.id}/pause`, {});
    expect(await row()).toMatchObject({ status: 'paused', dirty_at: null, next_enrolled: null });
    // a read straight after the edit is served from the row (the list is one query plus the request overhead; nothing is recomputed)
    let recomputed = 0; const db = w.app.db as any; const orig = db.query.bind(db);
    db.query = (s: string, p?: unknown[]) => { if (/INSERT INTO agent_summaries/.test(s)) recomputed++; return orig(s, p); };
    const list = await call(A, 'GET', `/agents?q=Inline`);
    db.query = orig;
    expect(recomputed).toBe(0);
    expect(list.body.agents[0]).toMatchObject({ status: 'paused', schedule: 'Weekdays, 9 am to 12 pm IST', budget: { limitInr: 77 } });
    expect(list.body.agents[0].steps).toHaveLength(2);
  });

  it('a change made outside the API (here: an owner action by Nimbus-style SQL) is picked up by the runner tick', async () => {
    const a = await mk(A, 'Tick agent');
    await w.app.db.query(`UPDATE agents SET status='paused', updated_at=now() WHERE workspace_id=$1 AND id=$2`, [A.wsId, a.id]);
    expect((await rows(A)).find((r) => r.agent_id === a.id).dirty_at).not.toBeNull();
    await w.app.summaries.tick();
    expect((await rows(A)).find((r) => r.agent_id === a.id)).toMatchObject({ dirty_at: null, status: 'paused' });
  });
});

describe('isolation of summaries between workspaces', () => {
  it('workspace A never lists, refreshes or marks workspace B\'s summaries', async () => {
    await w.app.summaries.reconcile();
    const bBefore = JSON.stringify(await rows(B));
    expect((await rows(B)).some((r) => r.agent_id === B.agentId)).toBe(true);
    // the list of A has none of B's agents, with or without searching for them
    const listA = (await call(A, 'GET', '/agents?limit=200')).body.agents.map((a: any) => a.id);
    expect(listA).not.toContain(B.agentId);
    expect((await call(A, 'GET', `/agents?q=${encodeURIComponent(B.marker)}`)).body).toMatchObject({ agents: [], total: 0 });
    expect((await call(A, 'GET', `/agents/${B.agentId}`)).status).toBe(404);
    // refreshing "B's id" inside A's scope touches nothing; listing in A's scope never returns B's rows
    const sa = scoped(w.app.db, A.wsId);
    expect(await refreshByIds(sa, [B.agentId], new Date(), defaultPolicy)).toBe(0);
    expect((await listAgentSummaries(sa, new Date(), defaultPolicy, { limit: 200 })).agents.map((a) => a.id)).not.toContain(B.agentId);
    expect((await sa.query(`SELECT agent_id FROM agent_summaries WHERE workspace_id=$WS AND agent_id=$1`, [B.agentId]))).toHaveLength(0);
    // events and edits in A mark only A's rows
    await w.app.db.query(`INSERT INTO events (workspace_id, lead_id, ts, kind, channel, direction, payload) VALUES ($1,$2,now(),'message_sent','whatsapp','out',$3::jsonb)`, [A.wsId, A.leads[0]!.id, JSON.stringify({ tag: `agent:${B.agentId}`, agentId: B.agentId })]);
    await call(A, 'PATCH', `/agents/${A.agentId}`, { goal: 'A only' });
    await w.app.summaries.tick();
    expect(JSON.stringify(await rows(B))).toBe(bBefore);
    // A cannot write a summary row that points at B's agent (composite foreign key)
    await expect(w.app.db.query(`INSERT INTO agent_summaries (workspace_id, agent_id, computed_at) VALUES ($1,$2,now())`, [A.wsId, B.agentId])).rejects.toThrow();
    // the tick refreshes dirty rows per workspace: B's is refreshed in B's scope only
    await w.app.db.query(`UPDATE agent_summaries SET dirty_at=clock_timestamp(), people_ever=42 WHERE workspace_id=$1 AND agent_id=$2`, [B.wsId, B.agentId]);
    await w.app.summaries.tick();
    const b = (await rows(B)).find((r) => r.agent_id === B.agentId);
    expect(b).toMatchObject({ dirty_at: null, people_ever: 1 });
    expect((await rows(A)).every((r) => r.workspace_id === A.wsId)).toBe(true);
  });
});
