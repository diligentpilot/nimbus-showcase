import { describe, expect, it, vi } from 'vitest';
import { IncidentStore } from '../src/assistant/incidents.js';
import { InMemoryUsageMeter } from '../src/assistant/usage.js';
import { FakeAdapter } from '../src/channels/fake.js';
import { runCredits } from '../src/cli/credits.js';
import { bundled, noteLlmUsage, withCredits } from '../src/credits/context.js';
import { reconcile } from '../src/credits/reconcile.js';
import { drainMetering, findRate, grant, meter, price, summary } from '../src/credits/service.js';
import { skuOf, SKUS } from '../src/credits/skus.js';
import { MeteredUsageMeter } from '../src/credits/usage-meter.js';
import { ApprovalGuard, buildTurnTools } from '../src/assistant/tools/registry.js';
import { composePacks } from '../src/assistant/packs/index.js';
import { GtmRepo } from '../src/assistant/repo.js';
import { openDb, type Db } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { enrichLead, FakeEnrichmentProvider } from '../src/enrichment/index.js';
import { GeminiLLM } from '../src/llm/gemini.js';
import { scoped, TENANT_TABLES } from '../src/tenancy/scope.js';
import type { Channel, ChannelAdapter } from '../src/types.js';

const NOW = new Date('2026-11-02T05:00:00Z'); // Monday 10:30 IST
const RANGE = { from: '2026-11-01', to: '2026-11-30' };

async function world(ids = ['ws_a', 'ws_b']) {
  const db = await openDb();
  for (const id of ids) await db.query(`INSERT INTO workspaces (id, name, slug) VALUES ($1, $1, $1) ON CONFLICT DO NOTHING`, [id]);
  return db;
}
const events = (db: Db, ws: string) => scoped(db, ws).query<any>(`SELECT * FROM usage_events WHERE workspace_id = $WS ORDER BY occurred_at, sku`);
const one = { sku: 'email.send', quantity: 1, sourceType: 'event', sourceRef: '1', at: NOW };

/** An adapter that behaves like a real one (not a dry run) without any network. */
function liveAdapter(channel: Channel, o: { fail?: boolean; meterSku?: string } = {}): ChannelAdapter {
  return { channel, ...(o.meterSku ? { meterSku: o.meterSku } : {}), send: async () => (o.fail ? { ok: false, error: 'refused' } : { ok: true, externalId: 'x' }) };
}
async function engineFor(db: Db, ws: string, adapters: Partial<Record<Channel, ChannelAdapter>>) {
  const engine = new Engine({ db, workspaceId: ws, adapters: { email: new FakeAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice'), ...adapters }, now: () => NOW });
  const lead = await engine.createLead({ name: 'Asha', company: 'Acme', email: `asha@${ws.replace('_', '-')}.example`, phone: ws === 'ws_a' ? '+910000000011' : '+910000000012', consent: 'inbound' });
  await drainMetering();
  await scoped(db, ws).query(`DELETE FROM usage_events WHERE workspace_id = $WS`); // only what the test itself does
  return { engine, lead };
}

describe('rates and arithmetic', () => {
  it('falls back from a variant to its parent and uses the rate in force at the time', async () => {
    const db = await world();
    expect((await findRate(db, 'whatsapp.cloud.marketing', NOW))!.id).toBe('rate_whatsapp_cloud_1');
    await db.query(`INSERT INTO credit_rates (id, sku, mode, millicredits_per_unit, effective_from) VALUES ('r2', 'email.send', 'per_unit', 3000, '2026-12-01T00:00:00Z')`);
    expect((await findRate(db, 'email.send', NOW))!.id).toBe('rate_email_send_1');
    expect((await findRate(db, 'email.send', new Date('2026-12-02T00:00:00Z')))!.id).toBe('r2');
    expect((await findRate(db, 'email.send', NOW, 'founding'))!.id).toBe('rate_email_send_1'); // a card without its own rate uses the standard one
    await db.close();
  });

  it('charges calls per second and keeps tiny AI calls exact', async () => {
    const db = await world();
    expect(price((await findRate(db, 'voice.call', NOW))!, 60)!.charge).toBe(50_000);
    for (let i = 0; i < 100; i++) await meter(db, 'ws_a', { sku: 'ai.llm', quantity: 100, actualUsd: 0.00001, sourceType: 'llm', sourceRef: `c${i}`, at: NOW });
    // 0.00001 USD x 90 = Rs 0.0009 = 0.009 credits, x 1.1 = 9.9 millicredits, rounded to 10 per call (not 1 credit per call)
    expect((await summary(db, 'ws_a', RANGE)).used).toBe(1);
    await db.close();
  });

  it('a brand new SKU needs only a registry entry and a rate', async () => {
    const db = await world();
    SKUS.push({ code: 'sms.send', unit: 'message', label: 'SMS sent', group: 'messages' });
    await db.query(`INSERT INTO credit_rates (id, sku, mode, millicredits_per_unit) VALUES ('rate_sms', 'sms.send', 'per_unit', 4000)`);
    const r = await meter(db, 'ws_a', { sku: 'sms.send.india', quantity: 2, sourceType: 'event', sourceRef: '9' });
    expect(r!.millicredits).toBe(8000);
    expect(skuOf('sms.send.india')!.unit).toBe('message');
    SKUS.pop();
    await db.close();
  });

  it('records an action without a rate at no charge and reports it', async () => {
    const db = await world();
    await meter(db, 'ws_a', { ...one, sku: 'fax.send' });
    const s = await summary(db, 'ws_a', RANGE);
    expect(s.unpriced).toEqual([{ sku: 'fax.send', events: 1 }]);
    expect(s.used).toBe(0);
    await db.close();
  });
});

describe('recording', () => {
  it('is idempotent, also under concurrent repeats', async () => {
    const db = await world();
    await Promise.all(Array.from({ length: 8 }, () => meter(db, 'ws_a', one)));
    const s = await summary(db, 'ws_a', RANGE);
    expect(s.bySku).toEqual([{ sku: 'email.send', payer: 'platform', events: 1, quantity: 1, costInr: 0.2, credits: 2 }]);
    expect(s.used).toBe(2);
    expect(s.balance).toBe(-2); // nothing is blocked: the balance may be negative
    await db.close();
  });

  it('keeps workspaces apart', async () => {
    const db = await world();
    await grant(db, 'ws_a', { source: 'manual', credits: 100, reason: 'start' });
    await meter(db, 'ws_a', one);
    await meter(db, 'ws_b', one);
    expect((await summary(db, 'ws_a', RANGE)).balance).toBe(98);
    expect((await summary(db, 'ws_b', RANGE)).balance).toBe(-2);
    for (const t of ['usage_events', 'credit_grants', 'credit_ledger', 'credit_usage_daily']) {
      expect(TENANT_TABLES).toContain(t);
      await expect(scoped(db, 'ws_a').query(`SELECT * FROM ${t}`)).rejects.toThrow(/unscoped/);
    }
    await db.close();
  });

  it('charges nothing when the customer pays the provider, and nothing for the canary', async () => {
    const db = await world(['ws_a', 'ws_canary']);
    await runCredits(db, 'payer', ['--workspace', 'ws_a', '--provider', 'email', '--payer', 'customer']);
    expect(await meter(db, 'ws_a', { ...one, provider: 'email' })).toMatchObject({ payer: 'customer', millicredits: 0 });
    expect(await meter(db, 'ws_canary', one)).toMatchObject({ payer: 'internal', millicredits: 0 });
    expect((await summary(db, 'ws_a', RANGE)).bySku[0]!.costInr).toBe(0.2); // the cost is still visible
    await db.close();
  });

  it('never throws: a failure becomes an incident', async () => {
    const db = await world();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(meter(db, 'ws_a', { ...one, quantity: Number.NaN })).resolves.toBeNull();
    expect((await new IncidentStore(db, 'ws_a').list()).map((i) => i.kind)).toEqual(['metering_failed']);
    quiet.mockRestore();
    await db.close();
  });
});

describe('hooks', () => {
  it('meters an accepted message once; not a dry run or a refused send; a broken meter does not stop the send', async () => {
    const db = await world();
    const live = await engineFor(db, 'ws_a', { email: liveAdapter('email'), whatsapp: liveAdapter('whatsapp', { meterSku: 'whatsapp.linked' }) });
    expect((await live.engine.humanReply(live.lead.id, 'email', { body: 'hello' })).ok).toBe(true);
    expect((await live.engine.humanReply(live.lead.id, 'whatsapp', { body: 'hello' })).ok).toBe(true);
    await drainMetering();
    expect((await events(db, 'ws_a')).map((e) => e.sku).sort()).toEqual(['email.send', 'whatsapp.linked']);

    live.engine.setAdapters({ email: liveAdapter('email', { fail: true }), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') });
    await live.engine.humanReply(live.lead.id, 'email', { body: 'again' });
    await live.engine.humanReply(live.lead.id, 'whatsapp', { body: 'again' });
    await drainMetering();
    expect((await events(db, 'ws_a')).length).toBe(2);

    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await db.exec('DROP TABLE credit_usage_daily');
    live.engine.setAdapters({ email: liveAdapter('email'), whatsapp: new FakeAdapter('whatsapp'), voice: new FakeAdapter('voice') });
    expect((await live.engine.humanReply(live.lead.id, 'email', { body: 'still goes' })).ok).toBe(true);
    await drainMetering();
    quiet.mockRestore();
    await db.close();
  });

  it('meters an agent step through the same path', async () => {
    const db = await world();
    const { engine, lead } = await engineFor(db, 'ws_a', { email: liveAdapter('email') });
    const out = await engine.agentSend(lead, { type: 'send_message', channel: 'email', intent: 'hello', body: 'hello', tag: 'agent:ag_1' }, { forceApproval: false, useWriter: false, extra: { agentId: 'ag_1' } });
    expect(out.result).toBe('sent');
    await drainMetering();
    expect((await events(db, 'ws_a')).map((e) => [e.sku, e.agent_id])).toEqual([['email.send', 'ag_1']]);
    await db.close();
  });

  it('meters a business search and its result check, and charges no search on the customer\'s own key', async () => {
    const db = await world();
    const { engine } = await engineFor(db, 'ws_a', {});
    const candidate = { name: 'Studio One', address: '1 MG Road, Pune', city: 'Pune', state: 'Maharashtra', phone: null, website: null, sourceId: 'place_1', sourceUrl: null, categories: ['architect'], rawMatchHints: { fetchedAt: NOW.toISOString(), durableIdOnly: true, expiresAt: '2026-11-03T05:00:00Z' } };
    const source = { name: 'fake', source: 'google_places' as const, search: async () => ({ candidates: [candidate], nextPageToken: null, costInr: 6, pagesFetched: 2, source: 'google_places' as const }) };
    const llm = { generate: async () => { noteLlmUsage('gemini-flash', 500, 50); return { text: JSON.stringify({ match: 'yes', reason: 'Architecture studio.', confidence: 'high' }), toolCalls: [] }; } };
    const services = { guard: new ApprovalGuard(), prospecting: { resolveSource: async () => ({ source, sourceKind: source.source, keySource: 'workspace' as const }), llm, fetchSiteFn: async () => [] } };
    const repo = new GtmRepo(db, 'ws_a');
    const base = { db, repo, services, workspaceId: 'ws_a', userId: 'user_1', role: 'owner' as const, signal: new AbortController().signal, conversationId: 'conv_1', now: () => NOW };
    const tools = buildTurnTools(composePacks().registry, { ...base, guard: services.guard, getEngine: async () => engine, getRuntime: async () => ({ workspaceId: 'ws_a', engine, policy: engine.policy, approval: 'off', channels: { dryRun: { whatsapp: false, email: false, voice: true } } }) as any, onBlock: () => undefined } as any);
    await (tools.find((t) => t.name === 'find_prospects') as any).execute({ query: 'architects', location: 'Pune', count: 25 }, base);
    await drainMetering();
    expect((await events(db, 'ws_a')).map((e) => [e.sku, e.payer, Number(e.quantity), Number(e.millicredits)]).sort())
      .toEqual([['search.places', 'customer', 2, 0], ['search.relevance', 'platform', 1, 500]]);
    await db.close();
  });

  it('meters connected call time once per call; nothing when unanswered', async () => {
    const db = await world();
    const { engine, lead } = await engineFor(db, 'ws_a', {});
    const call = { leadId: lead.id, transcript: 'hi there', answered: true, durationSec: 90, callId: 'exec-1' };
    await engine.handleCallEnded(call);
    await engine.handleCallEnded(call); // redelivered
    await engine.handleCallEnded({ leadId: lead.id, transcript: '', answered: false, durationSec: 0, callId: 'exec-2' });
    await drainMetering();
    const got = await events(db, 'ws_a');
    expect(got.map((e) => [e.sku, Number(e.quantity), Number(e.millicredits)])).toEqual([['voice.call', 90, 75_000]]);
    await db.close();
  });

  it('meters a completed lookup once per method and does not also charge its AI calls', async () => {
    const db = await world();
    const { engine, lead } = await engineFor(db, 'ws_a', {});
    const provider = new FakeEnrichmentProvider({ method: 'website', estimatedCostInr: 0.1, handler: () => { noteLlmUsage('gemini-flash', 1000, 100); return { facts: [], costInr: 0.1 }; } });
    await withCredits(db, 'ws_a', () => enrichLead(db, 'ws_a', (lead as any), [provider], { now: NOW }));
    await drainMetering();
    const got = await events(db, 'ws_a');
    expect(got.map((e) => e.sku)).toEqual(['enrich.website']);
    expect(got[0].meta.ai).toMatchObject({ calls: 1, inputTokens: 1000, outputTokens: 100 });
    expect(engine.workspaceId).toBe('ws_a');
    await db.close();
  });

  it('meters model calls from the Gemini client against the workspace in context, previews free', async () => {
    const db = await world();
    const llm = new GeminiLLM({
      apiKey: 'test-key', model: 'gemini-flash-latest',
      fetchImpl: (async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 50, thoughtsTokenCount: 50 } }))) as typeof fetch,
    });
    const req = { system: 's', messages: [{ role: 'user' as const, content: 'u' }] };
    expect((await llm.generate(req)).usage).toEqual({ inputTokens: 1000, outputTokens: 100 }); // no workspace: nothing recorded
    await withCredits(db, 'ws_a', () => llm.generate(req));
    await withCredits(db, 'ws_b', () => llm.generate(req), { payer: 'internal' });
    const inside = await withCredits(db, 'ws_a', () => bundled(() => llm.generate(req)));
    await drainMetering();
    expect(inside.tokens.calls).toBe(1);
    expect((await events(db, 'ws_a')).map((e) => [e.sku, Number(e.quantity)])).toEqual([['ai.llm', 1100]]);
    expect(Number((await events(db, 'ws_b'))[0].millicredits)).toBe(0);
    await db.close();
  });

  it('meters every Nimbus model step and keeps the daily usage totals', async () => {
    const db = await world();
    const m = new MeteredUsageMeter(new InMemoryUsageMeter(), db, () => NOW);
    expect((await m.record('ws_a', 'claude-sonnet-5', 10_000, 500)).requests).toBe(1);
    await drainMetering();
    expect(Number((await events(db, 'ws_a'))[0].millicredits)).toBe(24_750); // (0.02 + 0.005) USD x 90 x 10 x 1.1
    await db.close();
  });
});

describe('operator tools', () => {
  it('grants once per payment reference, corrects with new rows and reports', async () => {
    const db = await world();
    const args = ['--workspace', 'ws_a', '--credits', '25000', '--source', 'topup', '--reason', 'December', '--ref', 'pay_1'];
    await runCredits(db, 'grant', args, NOW);
    expect(await runCredits(db, 'grant', args, NOW)).toContain('nothing changed');
    await runCredits(db, 'adjust', ['--workspace', 'ws_a', '--credits', '-1000', '--reason', 'typo'], NOW);
    expect((await summary(db, 'ws_a', RANGE)).balance).toBe(24_000);
    expect(await runCredits(db, 'report', ['--workspace', 'ws_a'], NOW)).toContain('balance 24,000');
    await expect(runCredits(db, 'grant', ['--workspace', 'nope', '--credits', '1', '--reason', 'x'], NOW)).rejects.toThrow(/no workspace/);
    await db.close();
  });

  it('reconcile lists missing records first and writes them only with apply, once', async () => {
    const db = await world();
    const { engine, lead } = await engineFor(db, 'ws_a', { email: liveAdapter('email') });
    await engine.humanReply(lead.id, 'email', { body: 'hello' });
    await engine.handleCallEnded({ leadId: lead.id, transcript: 'hi', answered: true, durationSec: 30, callId: 'exec-9' });
    await drainMetering();
    await scoped(db, 'ws_a').query(`DELETE FROM usage_events WHERE workspace_id = $WS`);
    const range = { from: new Date('2026-11-01T00:00:00Z'), to: new Date('2026-11-03T00:00:00Z'), workspaceId: 'ws_a' };
    const dry = await reconcile(db, range);
    expect(dry.missing.map((m) => m.input.sku).sort()).toEqual(['email.send', 'voice.call']);
    expect((await events(db, 'ws_a')).length).toBe(0);
    expect((await reconcile(db, { ...range, apply: true })).recorded).toBe(2);
    expect((await reconcile(db, { ...range, apply: true })).missing).toEqual([]);
    await db.close();
  });
});
