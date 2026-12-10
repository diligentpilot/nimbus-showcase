import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSarvamAdapter, parseSarvamWebhook } from '../src/channels/sarvam.js';
import { buildCampaignPayload, runCreate, runUpload, selectCohort } from '../src/voice/sarvam-campaign.js';
import { renderSarvamSetup, sarvamInputVariables, sarvamToolDefinitions } from '../src/voice/sarvam-prompt.js';
import { sarvamConfig } from '../src/channels/sarvam.js';
import { buildApp, type App } from '../src/server.js';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import type { Lead, LeadContext } from '../src/types.js';

const lead: Lead = { id: 'L1', name: 'Asha', company: 'Acme', email: null, phone: '+919876543210', status: 'ACTIVE', attrs: {}, consent: 'cold', createdAt: '2026-01-01T00:00:00Z' };
const ctx: LeadContext = { lead, timeline: [], now: '2026-10-31T10:00:00Z', stepsDone: { email: 0, whatsapp: 0, voice: 0 }, channelsAvailable: ['voice'], playbook: 'We sell widgets.' };
const env = {
  SARVAM_API_KEY: 'key-1', SARVAM_ORG_ID: 'org1', SARVAM_WORKSPACE_ID: 'ws1', SARVAM_APP_ID: 'app1', SARVAM_APP_VERSION: '3',
  SARVAM_CONNECTION_ID: 'conn1', SARVAM_AGENT_PHONE_NUMBER: '+918041234567', SARVAM_WEBHOOK_SECRET: 'sek',
  SARVAM_WEBHOOK_URL: 'https://x.test/webhooks/sarvam?secret=sek', FOUNDER_NAME: 'Ravi', COMPANY_NAME: 'Widgets Co',
};

afterEach(() => vi.unstubAllGlobals());

describe('sarvam adapter', () => {
  it('is null unless all required env is set', () => {
    expect(createSarvamAdapter({})).toBeNull();
    for (const k of ['SARVAM_API_KEY', 'SARVAM_ORG_ID', 'SARVAM_WORKSPACE_ID', 'SARVAM_APP_ID', 'SARVAM_CONNECTION_ID', 'SARVAM_AGENT_PHONE_NUMBER']) {
      expect(createSarvamAdapter({ ...env, [k]: '' })).toBeNull();
    }
    expect(sarvamConfig({ ...env, SARVAM_APP_VERSION: undefined })!.appVersion).toBe(1);
  });

  it('send is unsupported', async () => {
    expect((await createSarvamAdapter(env)!.send(lead, { body: 'x' })).ok).toBe(false);
  });

  it('places an instant outbound call with the documented shape', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ attempt_id: 'att-1' }), { status: 200 }));
    vi.stubGlobal('fetch', f);
    const r = await createSarvamAdapter(env)!.placeCall!(lead, 'book a demo', ctx);
    expect(r).toEqual({ ok: true, externalId: 'att-1' });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://apps.sarvam.ai/api/outbounds/v1/orgs/org1/workspaces/ws1/outbounds');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['X-API-Key']).toBe('key-1');
    const body = JSON.parse(init.body as string);
    expect(body.app_config).toMatchObject({ app_id: 'app1', app_version: 3, connection_config: { connection_id: 'conn1', agent_phone_number: '+918041234567' } });
    expect(body.app_config.agent_variables).toMatchObject({ lead_id: 'L1', lead_name: 'Asha', company: 'Acme', objective: 'book a demo', founder_name: 'Ravi' });
    expect(Object.values(body.app_config.agent_variables).every((v) => typeof v === 'string')).toBe(true);
    expect(body.user_config).toEqual({ user_phone_number: '+919876543210' });
    expect(body.webhook_config).toEqual({ url: env.SARVAM_WEBHOOK_URL, metadata: { lead_id: 'L1' } });
  });

  it('maps errors without throwing', async () => {
    const a = createSarvamAdapter(env)!;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 'invalid_phone', message: 'bad number' } }), { status: 422 })));
    expect(await a.placeCall!(lead, 'o', ctx)).toEqual({ ok: false, error: 'sarvam 422 [invalid_phone]: bad number' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('slow down', { status: 429, headers: { 'retry-after': '7' } })));
    const rl = await a.placeCall!(lead, 'o', ctx);
    expect(rl.ok).toBe(false);
    expect(rl.error).toContain('429');
    expect(rl.error).toContain('retry after 7s');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>bad gateway</html>', { status: 502 })));
    expect((await a.placeCall!(lead, 'o', ctx)).error).toContain('sarvam 502');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('boom'); }));
    expect((await a.placeCall!(lead, 'o', ctx)).error).toContain('boom');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    expect((await a.placeCall!(lead, 'o', ctx)).error).toContain('attempt_id');
    expect((await a.placeCall!({ ...lead, phone: null }, 'o', ctx)).ok).toBe(false);
  });

  it('refuses to dial when no webhook url is configured (outcomes would be lost)', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    const r = await createSarvamAdapter({ ...env, SARVAM_WEBHOOK_URL: '' })!.placeCall!(lead, 'o', ctx);
    expect(r.ok).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });
});

const q = (secret = 'sek') => new URLSearchParams(secret ? { secret } : {});
const instant = (o: Record<string, unknown> = {}) => JSON.stringify({
  attempt_id: 'att-1', status: 'connected', duration: 61, interaction_id: 'i1',
  channel_info: { channel_type: 'v2v', channel_provider: 'exotel', agent_phone_number: '+918041234567' },
  webhook_config: { url: 'u', metadata: { lead_id: 'L1' } },
  final_agent_variables: { lead_id: 'L1', do_not_contact: 'no', booked_at: '' },
  interaction_transcript: [{ role: 'agent', en_text: 'Hello Asha' }, { role: 'user', en_text: 'Yes tell me' }],
  ...o,
});
const campaign = (o: Record<string, unknown> = {}) => JSON.stringify({
  app_id: 'app1', app_version: 3, attempt_id: 'att-2', campaign_id: 'c1', cohort_id: 'co1', completion_status: 'completed', connectivity_status: 'connected',
  user_identifier: 'L1', user_phone_number: '+919876543210', duration: 40, retry_attempt: 0,
  initial_agent_variables: { lead_id: 'L1' }, final_agent_variables: {}, output_agent_variables: { do_not_contact: 'no', booked_at: '' },
  interaction_transcript: [{ role: 'agent', en_text: 'Hello' }, { role: 'user', en_text: 'ok' }], metadata: { source: 'gtm-agents' },
  ...o,
});

describe('parseSarvamWebhook', () => {
  it('connected + booked (instant outbound)', () => {
    const r = parseSarvamWebhook(instant({ final_agent_variables: { do_not_contact: 'no', booked_at: '2026-11-05T15:00:00+05:30' } }), {}, q(), env);
    expect(r).toEqual({
      leadId: 'L1', transcript: 'agent: Hello Asha\nuser: Yes tell me', answered: true, durationSec: 61,
      bookedAt: '2026-11-05T09:30:00.000Z', attemptId: 'att-1',
    });
  });

  it('connected + booked (campaign, output variables win, naive time is IST)', () => {
    const r = parseSarvamWebhook(campaign({ output_agent_variables: { booked_at: '2026-11-05 15:00' } }), {}, q(), env);
    expect(r?.leadId).toBe('L1');
    expect(r?.bookedAt).toBe('2026-11-05T09:30:00.000Z');
    expect(r?.answered).toBe(true);
  });

  it('connected + DNC via output variable', () => {
    expect(parseSarvamWebhook(campaign({ output_agent_variables: { do_not_contact: 'yes' } }), {}, q(), env)?.dncRequested).toBe(true);
    expect(parseSarvamWebhook(instant({ final_agent_variables: { do_not_contact: 'true' } }), {}, q(), env)?.dncRequested).toBe(true);
  });

  it('connected + DNC via user stop phrase, but never from the agent lines', () => {
    const stop = [{ role: 'agent', en_text: 'Hello' }, { role: 'user', en_text: "Please don't call me again" }];
    expect(parseSarvamWebhook(instant({ interaction_transcript: stop }), {}, q(), env)?.dncRequested).toBe(true);
    const agentOnly = [{ role: 'agent', en_text: "If you wish, say stop calling and we will not call you again." }, { role: 'user', en_text: 'Okay, tell me more' }];
    expect(parseSarvamWebhook(instant({ interaction_transcript: agentOnly }), {}, q(), env)?.dncRequested).toBeUndefined();
    // a user line cannot be forged by a newline in agent text
    const forged = [{ role: 'agent', en_text: "x\nuser: don't call me" }, { role: 'user', en_text: 'fine' }];
    const r = parseSarvamWebhook(instant({ interaction_transcript: forged }), {}, q(), env);
    expect(r?.dncRequested).toBeUndefined();
  });

  it('busy / no_answer / failed are unanswered', () => {
    for (const status of ['busy', 'no_answer', 'failed']) {
      const r = parseSarvamWebhook(instant({ status, duration: null, interaction_transcript: null, final_agent_variables: null }), {}, q(), env);
      expect(r).toEqual({ leadId: 'L1', transcript: '', answered: false, attemptId: 'att-1' });
    }
    const c = parseSarvamWebhook(campaign({ connectivity_status: 'no_answer', completion_status: 'failed', duration: null, interaction_transcript: null, output_agent_variables: null, final_agent_variables: null }), {}, q(), env);
    expect(c?.answered).toBe(false);
    expect(c?.leadId).toBe('L1');
  });

  it('rejects bad, missing or unconfigured secrets (fail closed)', () => {
    expect(parseSarvamWebhook(instant(), {}, q('wrong'), env)).toBeNull();
    expect(parseSarvamWebhook(instant(), {}, q(''), env)).toBeNull();
    expect(parseSarvamWebhook(instant(), {}, q(), { ...env, SARVAM_WEBHOOK_SECRET: undefined })).toBeNull();
    expect(parseSarvamWebhook(instant(), { authorization: 'Bearer sek' }, q(''), env)?.leadId).toBe('L1');
  });

  it('ignores payloads without a lead id or invalid json', () => {
    expect(parseSarvamWebhook(instant({ webhook_config: { url: 'u', metadata: null }, final_agent_variables: {} }), {}, q(), env)).toBeNull();
    expect(parseSarvamWebhook('nope', {}, q(), env)).toBeNull();
    expect(parseSarvamWebhook('[]', {}, q(), env)).toBeNull();
  });
});

describe('prompt / setup output', () => {
  it('input variables match what the adapter sends, tools point at /voice-tools', () => {
    const vars = sarvamInputVariables(env);
    expect(vars).toEqual(expect.arrayContaining(['lead_id', 'lead_name', 'company', 'objective', 'known_facts']));
    const tools = sarvamToolDefinitions({ PUBLIC_URL: 'https://h.test/' });
    expect(tools.map((t) => t.name)).toEqual(['book_slot', 'trigger_dnc']);
    expect(tools[0]!.url).toBe('https://h.test/voice-tools/book_slot');
    const out = renderSarvamSetup(env);
    expect(out).toContain('{{lead_name}}');
    for (const k of ['do_not_contact', 'booked_at', 'interest', 'notes']) expect(out).toContain(k);
  });
});

describe('campaign payload', () => {
  const cfg = sarvamConfig(env)!;
  const opts = { name: 'Nov', start: '2026-11-02T09:00:00+05:30', end: '2026-11-06T18:00:00+05:30' };
  it('uses conservative defaults', () => {
    const p = buildCampaignPayload(opts, { ...env, CONTACT_WINDOW_START: '10', CONTACT_WINDOW_END: '19' }, cfg) as any;
    expect(p.app_config).toMatchObject({
      app_id: 'app1', app_version: 3, attempts_per_second: 0.5,
      retry_config: { max_retries: 1, retry_on: { busy: { enabled: true }, no_answer: { enabled: true } } },
      webhook_config: { url: env.SARVAM_WEBHOOK_URL },
    });
    expect(p.app_config.connection_configs[0]).toMatchObject({ connection_id: 'conn1', agent_phone_number: '+918041234567' });
    expect(p.allowed_schedule).toEqual({
      allowed_start_time: '10:00', allowed_end_time: '19:00', timezone: 'Asia/Kolkata',
      allowed_days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
    });
    expect(p.start_timestamp).toBe('2026-11-02T03:30:00.000Z');
  });
  it('validates input', () => {
    expect(() => buildCampaignPayload({ ...opts, end: opts.start }, env, cfg)).toThrow(/after/);
    expect(() => buildCampaignPayload({ ...opts, rate: 0 }, env, cfg)).toThrow(/rate/);
    expect(() => buildCampaignPayload({ ...opts, start: 'x' }, env, cfg)).toThrow(/ISO/);
  });
  it('create is a dry run unless --yes', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ campaign_id: 'c9', status: 'scheduled' }), { status: 200 }));
    vi.stubGlobal('fetch', f);
    const logs: string[] = [];
    expect(await runCreate(env, { ...opts, yes: false, dryRun: false }, (s) => logs.push(s))).toEqual({});
    expect(await runCreate(env, { ...opts, yes: true, dryRun: true }, (s) => logs.push(s))).toEqual({});
    expect(f).not.toHaveBeenCalled();
    expect(logs.join('\n')).toContain('DRY RUN');
    expect(await runCreate(env, { ...opts, yes: true, dryRun: false }, () => {})).toEqual({ campaignId: 'c9' });
    const [url] = f.mock.calls[0] as unknown as [string];
    expect(url).toBe('https://apps.sarvam.ai/api/scheduling/v1/orgs/org1/workspaces/ws1/campaigns');
  });
});

async function seed() {
  const db = await openDb();
  const engine = new Engine({ db, adapters: {}, approval: 'all' });
  const mk = (id: string, phone: string | undefined, consent: Lead['consent'], name = id) => engine.createLead({ id, name, phone, consent });
  await mk('ok-existing', '+919000000001', 'existing_contact');
  await mk('ok-inbound', '+919000000002', 'inbound');
  await mk('cold', '+919000000003', 'cold');
  await engine.createLead({ id: 'nophone', name: 'nophone', email: 'np@x.test', consent: 'inbound' });
  await mk('suppressed', '+919000000005', 'inbound');
  await db.query(`INSERT INTO suppression (identifier, kind) VALUES ('+919000000005','phone')`);
  await mk('dnd', '+919000000006', 'inbound');
  await db.query(`INSERT INTO dnd_numbers (phone) VALUES ('+919000000006')`);
  await mk('badphone', '98765', 'inbound');
  await mk('booked', '+919000000008', 'inbound');
  await db.query(`UPDATE leads SET status='BOOKED' WHERE id='booked'`);
  return { db, engine };
}

describe('cohort filter', () => {
  it('excludes suppressed, DND, cold-without-consent, missing/bad phone and non-active leads', async () => {
    const { db } = await seed();
    const sel = await selectCohort(db, { ...env });
    expect(sel.included.map((l) => l.id).sort()).toEqual(['ok-existing', 'ok-inbound']);
    const why = Object.fromEntries(sel.excluded.map((e) => [e.lead.id, e.reason]));
    expect(why.cold).toMatch(/ALLOW_COLD_CALLS/);
    expect(why.nophone).toBe('no phone');
    expect(why.suppressed).toBe('suppressed');
    expect(why.dnd).toBe('on DND list');
    expect(why.badphone).toBe('phone not E.164');
    expect(why.booked).toBe('status BOOKED');
    await db.close();
  });

  it('cold leads are included only with ALLOW_COLD_CALLS=true; recent calls and duplicate phones are excluded', async () => {
    const { db, engine } = await seed();
    const on = await selectCohort(db, { ...env, ALLOW_COLD_CALLS: 'true' });
    expect(on.included.map((l) => l.id)).toContain('cold');
    await engine.log('ok-inbound', 'call_placed', 'voice', 'out', {});
    await engine.createLead({ id: 'dup', name: 'dup', phone: '+919000000001', consent: 'inbound' });
    const sel = await selectCohort(db, { ...env });
    expect(sel.excluded.find((e) => e.lead.id === 'ok-inbound')?.reason).toMatch(/20h/);
    expect(sel.excluded.find((e) => e.lead.id === 'dup')?.reason).toBe('duplicate phone in batch');
    expect(sel.included.map((l) => l.id)).toEqual(['ok-existing']);
    await db.close();
  });

  it('upload is a dry run by default: no network, no events', async () => {
    const { db } = await seed();
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    const logs: string[] = [];
    const r = await runUpload(db, env, { campaignId: 'c1', yes: false, dryRun: false }, (s) => logs.push(s));
    expect(r.uploaded).toBe(0);
    expect(r.selection.included).toHaveLength(2);
    expect(f).not.toHaveBeenCalled();
    expect(logs.join('\n')).toContain('Included: 2');
    expect(logs.join('\n')).toContain('DRY RUN');
    await runUpload(db, env, { campaignId: 'c1', yes: true, dryRun: true }, () => {});
    expect(f).not.toHaveBeenCalled();
    expect(await db.query(`SELECT 1 FROM events WHERE kind='call_placed'`)).toHaveLength(0);
    await db.close();
  });

  it('with --yes it streams the cohort and records call_placed events', async () => {
    const { db } = await seed();
    const f = vi.fn(async () => new Response(JSON.stringify({ cohort_id: 'co1', status: 'processing' }), { status: 200 }));
    vi.stubGlobal('fetch', f);
    const r = await runUpload(db, env, { campaignId: 'c1', yes: true, dryRun: false, objective: 'demo' }, () => {});
    expect(r.uploaded).toBe(2);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://apps.sarvam.ai/api/scheduling/v1/orgs/org1/workspaces/ws1/campaigns/c1/cohorts/stream');
    const body = JSON.parse(init.body as string);
    expect(body.users).toHaveLength(2);
    expect(body.users[0]).toMatchObject({ user_phone_number: '+919000000001', user_identifier: 'ok-existing', app_variables: { lead_id: 'ok-existing', objective: 'demo' } });
    expect(body.name).toMatch(/^[\w\- ]{1,50}$/);
    const ev = await db.query(`SELECT lead_id, payload FROM events WHERE kind='call_placed' ORDER BY lead_id`);
    expect(ev.map((e) => e.lead_id)).toEqual(['ok-existing', 'ok-inbound']);
    expect(ev[0].payload).toMatchObject({ objective: 'sarvam campaign', campaignId: 'c1' });
    await db.close();
  });

  it('a failed upload records nothing', async () => {
    const { db } = await seed();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 'x', message: 'nope' } }), { status: 422 })));
    await expect(runUpload(db, env, { campaignId: 'c1', yes: true, dryRun: false }, () => {})).rejects.toThrow(/nope/);
    expect(await db.query(`SELECT 1 FROM events WHERE kind='call_placed'`)).toHaveLength(0);
    await db.close();
  });
});

describe('server: /webhooks/sarvam', () => {
  const ENV = { DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', APPROVAL_MODE: 'off', VOICE_PROVIDER: 'sarvam', SARVAM_WEBHOOK_SECRET: 'sek' };
  let app: App;
  let base: string;
  const setup = async (e: Record<string, string> = ENV) => {
    app = await buildApp(e);
    base = `http://127.0.0.1:${await app.listen(0)}`;
  };
  afterEach(async () => { await app?.close(); });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const status = async (id: string) => (await app.engine.getLead(id))!.status;

  it('is dry-run for voice when sarvam keys are missing', async () => {
    await setup();
    expect(app.dryRun.voice).toBe(true);
  });

  it('DNC from output variable marks the lead DNC; bad secret does nothing', async () => {
    await setup();
    const lead = await app.engine.createLead({ name: 'A', phone: '+919811111111', consent: 'inbound' });
    const payload = JSON.parse(instant({ webhook_config: { url: 'u', metadata: { lead_id: lead.id } }, final_agent_variables: { do_not_contact: 'yes' }, attempt_id: 'a-dnc' }));
    expect((await post('/webhooks/sarvam?secret=wrong', payload)).status).toBe(200);
    await app.settled();
    expect(await status(lead.id)).not.toBe('DNC');
    expect((await post('/webhooks/sarvam?secret=sek', payload)).status).toBe(200);
    await app.settled();
    expect(await status(lead.id)).toBe('DNC');
  });

  it('booking and unanswered calls; redelivery of the same attempt is ignored', async () => {
    await setup();
    const a = await app.engine.createLead({ name: 'B', phone: '+919822222222', consent: 'inbound' });
    const b = await app.engine.createLead({ name: 'C', phone: '+919833333333', consent: 'inbound' });
    const booked = JSON.parse(instant({ attempt_id: 'a-b', webhook_config: { url: 'u', metadata: { lead_id: a.id } }, final_agent_variables: { booked_at: '2026-11-05T15:00:00+05:30' } }));
    await post('/webhooks/sarvam?secret=sek', booked);
    await post('/webhooks/sarvam?secret=sek', booked);
    const none = JSON.parse(instant({ attempt_id: 'a-n', status: 'no_answer', duration: null, interaction_transcript: null, final_agent_variables: null, webhook_config: { url: 'u', metadata: { lead_id: b.id } } }));
    await post('/webhooks/sarvam?secret=sek', none);
    await app.settled();
    expect(await status(a.id)).toBe('BOOKED');
    expect(await app.db.query(`SELECT 1 FROM bookings WHERE lead_id=$1`, [a.id])).toHaveLength(1);
    const ev = await app.db.query(`SELECT payload FROM events WHERE lead_id=$1 AND kind='call_ended'`, [b.id]);
    expect(ev).toHaveLength(1);
    expect(ev[0].payload.answered).toBe(false);
  });

  it('voice tools accept the Sarvam secret as bearer; unauthenticated is refused', async () => {
    await setup();
    const lead = await app.engine.createLead({ name: 'D', phone: '+919844444444', consent: 'inbound' });
    expect((await post('/voice-tools/trigger_dnc', { lead_id: lead.id })).status).toBe(401);
    expect((await post('/voice-tools/trigger_dnc', { lead_id: lead.id }, { authorization: 'Bearer sek' })).status).toBe(200);
    expect(await status(lead.id)).toBe('DNC');
    const l2 = await app.engine.createLead({ name: 'E', phone: '+919855555555', consent: 'inbound' });
    expect((await post('/voice-tools/sek/book_slot', { lead_id: l2.id, booked_at: '2026-11-05T15:00:00+05:30' })).status).toBe(200);
    expect(await status(l2.id)).toBe('BOOKED');
  });

  it('the route does not exist when VOICE_PROVIDER is bolna', async () => {
    await setup({ ...ENV, VOICE_PROVIDER: 'bolna' });
    expect((await post('/webhooks/sarvam?secret=sek', {})).status).toBe(404);
  });
});
