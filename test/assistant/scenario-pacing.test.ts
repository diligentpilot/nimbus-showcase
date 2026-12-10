import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { RateLimiter } from '../../src/auth/rate-limit.js';
import { buildWorld, type Tenant, type U, type World } from '../helpers-isolation.js';
import type { ModelResolution } from '../../src/assistant/engine/provider.js';
import { scoped } from '../../src/tenancy/scope.js';
import { insertAgent, getAgent } from '../../src/agents/store.js';
import { enrollLeads } from '../../src/agents/runner.js';
import { DEFAULT_SCHEDULE, normalizeSteps, AGENT_DEFAULTS_VERSION } from '../../src/agents/model.js';
import { specHash, type DraftSpec } from '../../src/assistant/tools/agent-builder.js';
import { call, resolved, step, text, type Chunk } from './helpers.js';

// Plan-driven and account-level pacing end to end: 8 people for a WhatsApp number that can safely send 5 today, through the REAL tools and routes, the fake
// channel adapters and a clock that moves. The model is scripted but reads what the tools returned, as a real model does.

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let w: World; let A: Tenant;
let model: MockLanguageModelV4 = new MockLanguageModelV4({ provider: 'mock', modelId: 'gemini-test', doStream: async () => ({ stream: simulateReadableStream({ chunks: step(text('ok')) as any, chunkDelayInMs: null }) }) });
const rm = (): ModelResolution => ({ ok: true, value: resolved(model) });
let rl = 0; const tick = () => { rl += 61_000; };
const MIN = 60_000;
const AS = (p: string) => `/api/v1/workspaces/${A.wsId}/assistant/${p}`;
const DAY = 86_400_000;
// Each story runs on its own day at 10:30 IST (the account's WhatsApp limit is per rolling 24 hours, and the clock only moves forward).
let BASE = Date.parse('2026-11-02T05:00:00Z');
const T0 = () => BASE;
const newDay = (k: number) => { BASE = Date.parse('2026-11-02T05:00:00Z') + k * DAY; w.setNow(BASE); };

beforeAll(async () => {
  w = await buildWorld({ app: { assistant: { resolveModel: rm, limiter: new RateLimiter(() => rl) } } }); A = w.A;
  // the world seeds one waiting message for the owner: settle it, so "exactly one thing is waiting" is about this story only
  expect(await (await w.app.runtime.get(A.wsId)).engine.reject(A.approvalId)).toBe(true);
});
afterAll(async () => { await w?.close(); });

const rows = (sql: string, p: unknown[] = []) => w.app.db.query<any>(sql, p);
const count = async (sql: string, p: unknown[] = []) => Number((await rows(sql, p))[0].n);
const engine = async () => (await w.app.runtime.get(A.wsId)).engine;

function dynamic(fn: (n: number, seen: string) => Chunk[]) {
  let n = 0;
  const m = new MockLanguageModelV4({ provider: 'mock', modelId: 'gemini-test', doStream: async (o: any) => ({ stream: simulateReadableStream({ chunks: fn(n++, JSON.stringify(o.prompt)) as any, chunkDelayInMs: null }) }) });
  return Object.assign(m, { steps: () => n });
}
const grab = (seen: string, re: RegExp) => { const m = re.exec(seen.replace(/\\"/g, '"')); if (!m) throw new Error(`not in what the model saw: ${re}`); return m[1]!; };

async function say(who: U, message: string, m: MockLanguageModelV4) {
  tick(); model = m;
  const r = await w.call('POST', AS('stream'), who, { message });
  expect(r.status).toBe(200);
  const body = await r.text();
  const chunks = body.split('\n\n').filter(Boolean).map((f) => f.replace(/^data: /, '')).filter((f) => f !== '[DONE]').map((f) => JSON.parse(f) as any);
  return { chunks, words: chunks.filter((c) => c.type === 'text-delta').map((c) => c.delta).join(''), body, model: m };
}
const toolNames = (m: any) => (m.doStreamCalls[0]?.tools ?? []).map((t: any) => t.name);
const planOf = (name: string, leadId: string, steps: string[] = ['hi', 'hi', 'hi']) => ({
  name, template: 'custom', goal: 'Send hi on WhatsApp three times, five minutes apart.', audienceLeadIds: [leadId],
  steps: steps.map((t, i) => ({ text: t, kind: 'whatsapp', delayMinutes: i === 0 ? 0 : 5 })), // "send hi" -> the server writes "Hi {first_name}"
});
const agentIdOf = async (name: string) => (await rows(`SELECT id FROM agents WHERE workspace_id=$1 AND name=$2`, [A.wsId, name]))[0].id as string;
const getAgentApi = async (who: U, id: string) => ((await (await w.call('GET', `/api/v1/workspaces/${A.wsId}/agents/${id}`, who)).json()) as any).agent;
const sentBodies = async (leadId: string) => (await rows(`SELECT payload FROM events WHERE workspace_id=$1 AND lead_id=$2 AND kind='message_sent' ORDER BY id`, [A.wsId, leadId])).map((r) => r.payload.body as string);


const planOf8 = (name: string, ids: string[]) => ({ name, template: 'custom', goal: 'Say hi on WhatsApp.', audienceLeadIds: ids, steps: [{ text: 'Hi {first_name}', kind: 'whatsapp', delayMinutes: 0 }] });

describe('8 people, a number that can safely send 5 today', () => {
  beforeAll(() => newDay(0));
  it('the start card says how it will be spread; 5 go out with spacing; the rest are shown with the real reason and time; Nimbus sees the capacity and never the old rule', async () => {
    const who = A.users.member; const eng = await engine();
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) ids.push((await eng.createLead({ name: `Spread ${i}`, phone: `+91987650${String(2000 + i)}`, consent: 'existing_contact', attrs: {}, wakeAt: null })).id);
    let seenSnapshot = '';
    const t1 = dynamic((n, seen) => { seenSnapshot = seenSnapshot || seen; return n === 0 ? step([call('pp8', 'propose_agent', planOf8('Spread hi', ids))], 'tool-calls') : step(text('Here is the plan.')); });
    await say(who, 'say hi on WhatsApp to these 8 people', t1);
    const t2 = dynamic((n, seen) => (n === 0 ? step([call('ll8', 'launch_agent', { draftId: grab(seen, /draft (draft_[a-f0-9]+)/), overrideBlockers: ['channel_not_connected_whatsapp'] })], 'tool-calls') : step(text('Ready.'))));
    const s2 = await say(who, 'looks good', t2);
    const card = s2.chunks.find((c) => c.type === 'data-start_card')!.data;
    const notes = (card.notes ?? []).join(' ');
    expect(notes).toMatch(/8 people: 5 start today, the rest over the next 1 day/); // said BEFORE launch, with how it is spread
    expect(notes).not.toMatch(/20 hours|once a day|held by your sending rules/);
    expect(await count(`SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1 AND name='Spread hi'`, [A.wsId])).toBe(0);
    await say(who, 'yes', dynamic(() => step(text('Started.'))));
    const id = await agentIdOf('Spread hi');

    for (let t = 0; t < 40; t++) { await w.app.runtime.tick(); w.setNow(w.nowMs() + 30_000); }
    const sent = await rows(`SELECT lead_id, ts FROM events WHERE workspace_id=$1 AND kind='message_sent' AND payload->>'agentId'=$2 ORDER BY id`, [A.wsId, id]);
    expect(sent).toHaveLength(5);
    const at = sent.map((r) => new Date(r.ts).getTime());
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(120_000); // the number's minimum gap holds between any two sends

    const api = await getAgentApi(who, id);
    expect(api.next.holds.length).toBeGreaterThan(0);
    expect(api.next.holds[0].text).toMatch(/is waiting until tomorrow \d\d:\d\d: your WhatsApp number can safely send 5 WhatsApp messages a day right now/);
    expect(api.next.holds[0].fix).toBeUndefined();
    const ch = (await (await w.call('GET', `/api/v1/workspaces/${A.wsId}/channels`, who)).json()) as any;
    expect(ch.whatsapp.safeToday).toMatchObject({ cap: 5, sent: 5, remaining: 0 });

    // Nimbus: the snapshot carries the capacity, and the answer about timing comes from get_agent, not from the old rule
    const g = dynamic((n, seen) => { if (n === 0) { seenSnapshot = seen; return step([call('g8', 'get_agent', { agentId: id })], 'tool-calls'); } return step(text(`${grab(seen, /"text":"([^"]*is waiting until tomorrow[^"]*)"/)}.`)); });
    const sg = await say(who, 'when do the rest go out?', g);
    expect(seenSnapshot).toMatch(/Sending capacity: your WhatsApp number can safely send 0 more today/);
    expect(sg.words).toMatch(/spread over the next days/);
    expect(sg.words).not.toMatch(/20 hours|once a day/);
    // tomorrow the next ones go, in order
    w.setNow(BASE + DAY - 2 * MIN);
    for (let t = 0; t < 60; t++) { await w.app.runtime.tick(); w.setNow(w.nowMs() + 30_000); }
    const again = await rows(`SELECT lead_id FROM events WHERE workspace_id=$1 AND kind='message_sent' AND payload->>'agentId'=$2 ORDER BY id`, [A.wsId, id]);
    expect(again).toHaveLength(8); // all 8 people were reached; none dropped
    expect(new Set(again.map((r) => r.lead_id)).size).toBe(8);
  });
});
