import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { buildWorld, type Tenant, type World } from '../helpers-isolation.js';
import { GtmRepo } from '../../src/assistant/repo.js';
import { composePacks } from '../../src/assistant/packs/index.js';
import { ApprovalGuard, ToolError, buildTurnTools } from '../../src/assistant/tools/registry.js';
import type { TurnTool } from '../../src/assistant/engine/tools.js';
import type { Block } from '../../src/assistant/blocks.js';
import type { Role } from '../../src/assistant/types.js';
import { MockLLM } from '../../src/llm/mock.js';
import { getSetting } from '../../src/replies/store.js';
import { scoped } from '../../src/tenancy/scope.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let w: World; let A: Tenant; let B: Tenant;
const { registry } = composePacks();
beforeAll(async () => { w = await buildWorld(); A = w.A; B = w.B; });
afterAll(async () => { await w?.close(); });

function kit(t: Tenant, role: Role = 'owner', pairing?: 'connected') {
  const blocks: Block[] = [];
  const guard = new ApprovalGuard();
  const services = { guard, ...(pairing ? { whatsappPairing: () => pairing } : {}) };
  const repo = new GtmRepo(w.app.db, t.wsId);
  const llm = new MockLLM({ text: JSON.stringify({ action: 'reply', body: 'It is Rs 12345' }) });
  const getEngine = async () => { const e = (await w.app.runtime.get(t.wsId)).engine; Object.defineProperty(e, 'replyModel', { value: llm, configurable: true }); return e; };
  const tools = buildTurnTools(registry, { db: w.app.db, workspaceId: t.wsId, userId: 'u1', role, repo, services, guard, getEngine, getRuntime: () => w.app.runtime.get(t.wsId), onBlock: (b) => blocks.push(b) });
  const by = (n: string) => tools.find((x) => x.name === n) as TurnTool;
  const base = { db: w.app.db, repo, services, workspaceId: t.wsId, userId: 'u1', role, signal: new AbortController().signal, conversationId: 'c1', now: () => new Date() };
  const run = (n: string, args: unknown) => by(n).execute(args, base as any) as Promise<any>;
  const card = async (args: unknown) => { blocks.length = 0; await by('set_replies').describe!(args, { ...base, emitBlock: (b: Block) => blocks.push(b) } as any); return JSON.stringify(blocks); };
  return { by, run, card, tools };
}
const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof ToolError ? e.code : `other:${e?.message}`));
const totals = async (ws: string) => (await w.app.db.query<any>(`SELECT (SELECT count(*) FROM events WHERE workspace_id=$1)::int AS e, (SELECT count(*) FROM reply_runs WHERE workspace_id=$1)::int AS r, (SELECT count(*) FROM approvals WHERE workspace_id=$1)::int AS a`, [ws]))[0];

describe('Nimbus sets up replies', () => {
  it('needs approval, and the card says it answers anyone and sends on its own, changing nothing yet', async () => {
    const k = kit(A);
    expect(k.by('set_replies').needsApproval).toBe(true);
    const card = await k.card({ enabled: true });
    expect(card).toContain('Anyone who writes, including people not on your list');
    expect(card).toContain('sends replies on its own');
    expect(card).not.toContain('friends and family');
    expect(await getSetting(scoped(w.app.db, A.wsId), null)).toBeNull();
  });

  it('saves everyone and sending alone unless told otherwise, and keeps what was not mentioned', async () => {
    const k = kit(A);
    await k.run('set_replies', { enabled: true, instructions: 'Be kind' });
    const db = scoped(w.app.db, A.wsId);
    expect(await getSetting(db, null)).toMatchObject({ enabled: true, audience: 'everyone', autonomy: 'acts_alone', channels: ['email', 'whatsapp'], instructions: 'Be kind' });
    await k.run('set_replies', { enabled: true, audience: 'contacts', autonomy: 'asks_first' });
    expect(await getSetting(db, null)).toMatchObject({ audience: 'contacts', autonomy: 'asks_first', instructions: 'Be kind' });
    expect(await k.card({ enabled: true })).toContain('Only people on your list');
    expect(await getSetting(scoped(w.app.db, B.wsId), null)).toBeNull();
    const listed = await k.run('get_reply_settings', {});
    expect(listed.settings[0]).toMatchObject({ name: 'Responder', audience: 'contacts' });
  });

  it('warns on a linked personal phone when it would answer everyone', async () => {
    const card = await kit(B, 'owner', 'connected').card({ enabled: true });
    expect(card).toContain('including friends and family');
  });

  it('tries a message without sending or writing anything', async () => {
    const before = await totals(A.wsId);
    const r = await kit(A).run('try_reply', { message: 'how much?' });
    expect(r.decision.action).toBe('reply');
    expect(r.unverified).toContain('Rs 12345');
    expect(await totals(A.wsId)).toEqual(before);
  });

  it('is not for viewers, and another workspace\'s agent is not found', async () => {
    expect(kit(A, 'viewer').tools.map((t) => t.name)).not.toContain('set_replies');
    await w.app.db.query(`INSERT INTO agents (workspace_id, id, name) VALUES ($1,'only-b','B')`, [B.wsId]);
    expect(await code(kit(A).run('set_replies', { agentId: 'only-b', enabled: true }))).toBe('not_found');
    expect(await code(kit(A).run('try_reply', { agentId: 'only-b', message: 'x' }))).toBe('not_found');
  });
});
