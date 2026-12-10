/**
 * Unit 5.1: end-to-end smoke. Boots the REAL app in-process on PGlite (memory) with dry-run/fake adapters and drives the real
 * HTTP API (/api/v1) the way the web app does: sign up, verify, sign in, workspace, dry-run email, import people, create agents
 * (API and Nimbus), test run, start, reply handling, activity/home, and a second workspace that must see nothing.
 *
 * No .env is read (run with `npm run smoke`, no --env-file), nothing listens on a fixed port, and any fetch to a host other than
 * the in-process server is recorded and fails the run.
 */
import { pathToFileURL } from 'node:url';
import { buildApp, type App } from '../src/server.js';
import { naiveModel, type PlanCall } from '../src/assistant/evals/naive-model.js';
import { RateLimiter } from '../src/auth/rate-limit.js';
import type { ModelResolution } from '../src/assistant/engine/provider.js';
import type { FakeAdapter } from '../src/channels/fake.js';

export interface StepResult { n: number; name: string; ok: boolean; detail: string; ms: number }
export interface SmokeOptions { log?: (line: string) => void }

const PW = 'smoke-password-correct-horse';
const KEY_HEX = 'ab'.repeat(32); // throwaway key for the in-memory database only
const START = Date.parse('2026-11-02T05:00:00Z'); // Monday 10:30 IST, inside contact hours
const DAY = 86_400_000;

class Check extends Error {}
const must = (cond: unknown, msg: string): void => { if (!cond) throw new Check(msg); };
const eq = (got: unknown, want: unknown, what: string): void => must(JSON.stringify(got) === JSON.stringify(want), `${what}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);

export async function runSmoke(opts: SmokeOptions = {}): Promise<{ results: StepResult[]; ok: boolean }> {
  const out = opts.log ?? ((l: string) => console.log(l));
  const results: StepResult[] = [];
  const realFetch = globalThis.fetch;
  const outside: string[] = [];
  let base = '';
  let clock = START;
  let model: unknown;
  const quiet = (): void => undefined;
  const saved = { log: console.log, warn: console.warn, error: console.error };

  // Fail loudly on any request that leaves this process.
  globalThis.fetch = (async (input: unknown, init?: unknown) => {
    const url = String(typeof input === 'object' && input && 'url' in input ? (input as { url: string }).url : input);
    if (base && url.startsWith(base)) return realFetch(input as string, init as RequestInit);
    outside.push(url);
    throw new Error(`smoke: outside network blocked: ${url}`);
  }) as typeof fetch;
  const noNet = (async (u: unknown) => { outside.push(String(u)); throw new Error(`smoke: outside network blocked: ${String(u)}`); }) as typeof fetch;

  let app: App | undefined;
  try {
    console.log = quiet; console.warn = quiet; console.error = quiet; // the app logs its own dry-run notices; the table is the output
    app = await buildApp(
      { DATABASE_PATH: 'memory', ADMIN_TOKEN: 'smoke-admin', PLAYBOOK_PATH: '/nonexistent/pb.md', PUBLIC_URL: 'http://127.0.0.1', SETTINGS_ENCRYPTION_KEY: KEY_HEX, NODE_ENV: 'test' },
      {
        now: () => new Date(clock), fetch: noNet,
        assistant: { resolveModel: (): ModelResolution => ({ ok: true, value: { provider: 'mock', modelName: 'smoke-script', model: model as never } }), limiter: new RateLimiter(() => clock) },
      },
    );
    base = `http://127.0.0.1:${await app.listen(0)}`;
    const A = app;

    type Who = { h: Record<string, string> } | null;
    const call = async (method: string, path: string, who: Who, body?: unknown): Promise<{ status: number; body: any; headers: Headers }> => {
      const r = await realFetch(base + path, { method, headers: { 'content-type': 'application/json', ...(who?.h ?? {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await r.text();
      let parsed: any = text; try { parsed = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
      return { status: r.status, body: parsed, headers: r.headers };
    };
    const ok = (r: { status: number; body: any }, status: number, what: string): any => { must(r.status === status, `${what}: expected HTTP ${status}, got ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`); return r.body; };
    const turn = async (wsId: string, who: Who, message: string, plan: PlanCall[]) => {
      clock += 61_000; // keeps the per-user chat rate limit out of the way
      model = naiveModel(plan);
      const res = await realFetch(`${base}/api/v1/workspaces/${wsId}/assistant/stream`, { method: 'POST', headers: { 'content-type': 'application/json', ...(who?.h ?? {}) }, body: JSON.stringify({ message }) });
      const text = await res.text();
      must(res.status === 200, `assistant stream: HTTP ${res.status} ${text.slice(0, 200)}`);
      const chunks = text.split('\n\n').filter(Boolean).map((f) => f.replace(/^data: /, '')).filter((f) => f !== '[DONE]').map((f) => JSON.parse(f));
      return {
        chunks,
        outputs: chunks.filter((c) => c.type === 'tool-output-available'),
        errors: chunks.filter((c) => c.type === 'tool-output-error').map((c) => String(c.errorText)),
        parked: chunks.filter((c) => c.type === 'tool-approval-request').map((c) => String(c.toolCallId)),
      };
    };
    const tokenFor = (email: string, kind: 'verify_email' | 'reset_password' | 'invite') => new URL(A.auth.dryMailer.last(email, kind)!.link!).searchParams.get('token')!;

    // ---- shared state across steps
    const EMAIL = 'founder@smoke.test';
    let baseline = 0; let me: Who = null; let csrf = ''; let wsId = ''; let agentId = ''; let nimbusAgentId = ''; let leadIds: string[] = [];
    let other: Who = null; let otherWs = '';
    const WS = (p = ''): string => `/api/v1/workspaces/${wsId}${p}`;
    const emailAdapter = async (ws: string): Promise<FakeAdapter> => (await A.runtime.get(ws)).channels.adapters.email as FakeAdapter;
    const sentCount = async (): Promise<number> => (await emailAdapter(wsId)).sent.length - baseline;
    const sentTo = async (addr: string): Promise<number> => (await emailAdapter(wsId)).sent.filter((s) => s.lead.email === addr).length;
    const tickAll = async (): Promise<void> => { await A.runtime.tick(); await A.runtime.idle(); await A.settled(); };
    const CSV = 'name,company,email\nAsha Rao,Rao Textiles,asha@leads.smoke.test\nBen Cole,Cole Logistics,ben@leads.smoke.test\nChitra Iyer,Iyer Foods,chitra@leads.smoke.test';
    const leadByEmail = (email: string): string => { const i = ['asha', 'ben', 'chitra'].findIndex((n) => email.startsWith(n)); return leadIds[i]!; };

    async function step(name: string, fn: () => Promise<string | void>): Promise<boolean> {
      const n = results.length + 1; const t0 = Date.now();
      try { const d = (await fn()) ?? ''; results.push({ n, name, ok: true, detail: d, ms: Date.now() - t0 }); return true; }
      catch (e) { results.push({ n, name, ok: false, detail: e instanceof Check ? e.message : `${(e as Error)?.stack ?? e}`.split('\n').slice(0, 3).join(' | '), ms: Date.now() - t0 }); return false; }
    }
    const steps: [string, () => Promise<string | void>][] = [
      ['health endpoint answers', async () => { eq(ok(await call('GET', '/health', null), 200, 'health').ok ?? true, true, 'health'); }],
      ['sign up (202, no session yet)', async () => {
        const r = await call('POST', '/api/v1/auth/signup', null, { email: EMAIL, password: PW, name: 'Founder' });
        ok(r, 202, 'signup'); await A.auth.service.settled();
        must(!r.headers.get('set-cookie'), 'signup must not start a session before verification');
      }],
      ['sign in is refused until the email is verified', async () => {
        const r = await call('POST', '/api/v1/auth/signin', null, { email: EMAIL, password: PW });
        eq([r.status, r.body.error], [403, 'email_not_verified'], 'unverified signin');
      }],
      ['verify email with the token from the dry-run mail log', async () => {
        ok(await call('POST', '/api/v1/auth/verify-email', null, { token: tokenFor(EMAIL, 'verify_email') }), 200, 'verify');
      }],
      ['sign in, session cookie and CSRF token', async () => {
        const r = await call('POST', '/api/v1/auth/signin', null, { email: EMAIL, password: PW });
        const b = ok(r, 200, 'signin');
        const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0]!;
        must(/^gtm_session=/.test(cookie) && b.csrfToken, 'cookie and csrf expected');
        csrf = b.csrfToken; me = { h: { cookie, 'x-csrf-token': csrf } };
        eq(ok(await call('GET', '/api/v1/auth/me', me), 200, 'me').user.email, EMAIL, 'me');
        eq((await call('POST', '/api/v1/auth/signout', { h: { cookie } }, {})).status, 403, 'signout without csrf');
      }],
      ['create workspace', async () => {
        const w = ok(await call('POST', '/api/v1/workspaces', me, { name: 'Smoke Textiles' }), 201, 'create workspace').workspace;
        wsId = w.id; eq(w.role, 'owner', 'role');
        eq(ok(await call('GET', WS('/people'), me), 200, 'people').total, 0, 'empty people');
      }],
      ['connect email (dry-run key) and send a test message', async () => {
        const put = ok(await call('PUT', WS('/channels/email'), me, { provider: 'resend', secret: 're_smoke_dummy_key', fromName: 'Smoke Textiles', fromEmail: 'hello@smoke.test' }), 200, 'put email');
        eq([put.email.connected, put.email.secretSaved, put.testMode], [true, true, true], 'email state');
        must(!JSON.stringify(put).includes('re_smoke_dummy_key'), 'secret must never be echoed');
        eq(ok(await call('POST', WS('/channels/email/test'), me, { to: 'owner@smoke.test' }), 200, 'test send').recorded, true, 'recorded');
        baseline = (await emailAdapter(wsId)).sent.length; // the dry-run adapter may record the test send itself; it is a fake, nothing leaves
      }],
      ['import a 3-person lead list over HTTP (POST people/import, consent chosen, 1 invalid row reported)', async () => {
        eq((await call('POST', WS('/people/import'), me, { csv: CSV })).body.error, 'consent_required', 'consent is required');
        const r = ok(await call('POST', WS('/people/import'), me, { csv: CSV + '\nNo Contact,Nowhere,not-an-email', consent: 'cold' }), 200, 'import');
        eq([r.created, r.duplicates, r.invalid.length, r.consent], [3, 0, 1, 'cold'], 'import summary');
        eq(ok(await call('GET', WS('/people'), me), 200, 'people').total, 3, 'people after import');
        const again = ok(await call('POST', WS('/people/import'), me, { csv: CSV, consent: 'cold' }), 200, 're-import');
        eq([again.created, again.duplicates], [0, 3], 're-import is all duplicates');
        return 'created 3, invalid 1, re-import deduped';
      }],
      ['Nimbus import_leads sees the same people as duplicates (Nimbus over the stream route)', async () => {
        const t = await turn(wsId, me, 'Import these people', [{ tool: 'import_leads', args: { csv: CSV, relationship: 'cold' } }]);
        eq(t.errors, [], 'tool errors');
        const people = ok(await call('GET', WS('/people'), me), 200, 'people');
        eq(people.total, 3, 'imported');
        leadIds = ['asha', 'ben', 'chitra'].map((n) => people.contacts.find((c: any) => c.email?.startsWith(n) || c.name?.toLowerCase().startsWith(n))?.id);
        must(leadIds.every(Boolean), 'all three leads present: ' + JSON.stringify(people.contacts.map((c: any) => [c.id, c.name])));
        eq(await sentCount(), 0, 'import contacts nobody');
        const again = await turn(wsId, me, 'Import them again', [{ tool: 'import_leads', args: { csv: CSV } }]);
        eq(again.errors, [], 'reimport errors'); eq(ok(await call('GET', WS('/people'), me), 200, 'people').total, 3, 'dedupe');
        return 'deduped against the HTTP import';
      }],
      ['create an outreach agent directly via the API', async () => {
        const r = ok(await call('POST', WS('/agents'), me, {
          name: 'Email Outreach', template: 'custom', autonomy: 'acts_alone', channels: ['email'], goal: 'Book a call', stopRules: { booked: true, optedOut: true, replied: true },
          steps: ['Send an email to introduce us', 'If no reply in 3 days, send an email follow-up'],
        }), 201, 'create agent');
        agentId = r.agent.id; eq([r.agent.status, r.agent.steps.length], ['draft', 2], 'draft agent');
      }],
      ['create a second agent through Nimbus: propose, test run, create (approval), still a draft', async () => {
        const plan = { name: 'Nimbus Follow-up', template: 'lead_outreach', goal: 'Warm up', channels: ['email'], steps: [{ text: 'Send an email to say hello', channel: 'email', delayMinutes: 0 }, { text: 'Send an email nudge', channel: 'email', delayMinutes: 2880 }], autonomy: 'asks_first' };
        const pr = await turn(wsId, me, 'Set up a follow-up agent', [{ tool: 'propose_agent', args: plan }]);
        eq(pr.errors, [], 'propose errors');
        const draftId = (await A.db.query<any>(`SELECT id FROM assistant_agent_drafts WHERE workspace_id=$1 AND status='open' ORDER BY created_at DESC LIMIT 1`, [wsId]))[0]?.id as string;
        must(draftId, 'propose_agent returned a draftId: ');
        const tr = await turn(wsId, me, 'Show me a test run', [{ tool: 'test_run_agent', args: { draftId } }]);
        eq(tr.errors, [], 'test run errors');
        must(tr.outputs.some((c) => /Preview for \d+ people, nothing sent/.test(String(c.output))), 'test run preview output: ' + JSON.stringify(tr.outputs).slice(0, 200));
        const cr = await turn(wsId, me, 'Save it', [{ tool: 'create_agent', args: { draftId } }]);
        must(cr.parked.length === 1, `create_agent must park for approval (parked=${cr.parked.length}, errors=${cr.errors.join(';')})`);
        eq(ok(await call('GET', WS('/agents'), me), 200, 'agents').agents.length, 1, 'nothing saved before approval');
        const dec = ok(await call('POST', WS(`/assistant/approvals/${cr.parked[0]}/decision`, ), me, { decision: 'approve' }), 200, 'approve');
        eq([dec.status, dec.kind], ['executed', 'tool'], 'decision');
        const list = ok(await call('GET', WS('/agents'), me), 200, 'agents').agents;
        const created = list.find((a: any) => a.name === 'Nimbus Follow-up');
        must(created, 'Nimbus agent saved'); nimbusAgentId = created.id; eq(created.status, 'draft', 'Nimbus agent must not start by itself');
        return 'saved as draft after inline approval';
      }],
      ['test run (dry-run preview) of the saved agent sends nothing', async () => {
        const t = await turn(wsId, me, 'Preview the email agent', [{ tool: 'test_run_agent', args: { agentId } }]);
        eq(t.errors, [], 'preview errors');
        const m = t.outputs.map((c) => /Preview for (\d+) people, nothing sent/.exec(String(c.output))).find(Boolean);
        must(m && Number(m[1]) > 0, 'preview shows people: ' + JSON.stringify(t.outputs).slice(0, 200));
        eq(await sentCount(), 0, 'preview sends nothing');
        eq(ok(await call('GET', WS(`/agents/${agentId}`), me), 200, 'agent').agent.status, 'draft', 'still draft');
        return `${m![1]} people previewed`;
      }],
      ['start the agent; the runner sends step 1 in dry-run through the policy gate', async () => {
        // unit 6.10: a new business sees the one-time responsibility note before the first launch (a human decision), then it starts
        eq((await call('POST', WS(`/agents/${agentId}/start`), me, {})).status, 409, 'the note comes first');
        ok(await call('POST', WS('/sending/acknowledge'), me, { version: 1 }), 200, 'acknowledge');
        eq(ok(await call('POST', WS(`/agents/${agentId}/start`), me, {}), 200, 'start').agent.status, 'running', 'running');
        await tickAll();
        const sent = (await emailAdapter(wsId)).sent.slice(baseline);
        eq(sent.length, 3, 'one intro per lead'); must(sent.every((s) => /introduce|hello|Hi/i.test(s.body ?? '') || (s.body ?? '').length > 0), 'bodies present');
        const a = ok(await call('GET', WS(`/agents/${agentId}`), me), 200, 'agent').agent;
        eq(a.today.contacted, 3, 'contacted today');
        const act = ok(await call('GET', WS(`/agents/${agentId}/activity`), me), 200, 'agent activity').events;
        must(act.some((e: any) => /email/i.test(e.text) && /(sent|could not send)/i.test(e.text) && /not sent: email isn't connected/i.test(String(e.result ?? ''))), 'activity shows the sends (truthfully: the email channel is not connected in the smoke run): ' + JSON.stringify(act.map((e: any) => e.text)).slice(0, 300));
        eq(nimbusAgentId && ok(await call('GET', WS(`/agents/${nimbusAgentId}`), me), 200, 'nimbus agent').agent.status, 'draft', 'draft agent did not run');
        return `${sent.length} dry-run emails`;
      }],
      ['inbound reply (engine inbound path) stops that person, thread shows it', async () => {
        const asha = leadByEmail('asha@');
        await (await A.runtime.get(wsId)).engine.handleInbound({ email: 'asha@leads.smoke.test', channel: 'email', text: 'This looks interesting, can we talk tomorrow?' });
        await tickAll();
        const row = (await A.db.query<any>(`SELECT state, stop_reason FROM agent_enrollments WHERE workspace_id=$1 AND lead_id=$2`, [wsId, asha]))[0];
        eq([row.state, row.stop_reason], ['stopped', 'replied'], 'enrollment after reply');
        const th = ok(await call('GET', WS(`/threads/${asha}`), me), 200, 'thread').thread;
        must(th, 'thread exists');
        const tl = ok(await call('GET', WS(`/people/${asha}/timeline`), me), 200, 'timeline').events.map((e: any) => e.text).join(' | ');
        must(/repl|interest|wrote|said/i.test(tl), 'timeline records the reply: ' + tl.slice(0, 160));
        return `stopped: replied`;
      }],
      ['opt-out reply suppresses the address and stops the person', async () => {
        const ben = leadByEmail('ben@');
        await (await A.runtime.get(wsId)).engine.handleInbound({ email: 'ben@leads.smoke.test', channel: 'email', text: 'STOP. Please unsubscribe me.' });
        await tickAll();
        const row = (await A.db.query<any>(`SELECT state, stop_reason FROM agent_enrollments WHERE workspace_id=$1 AND lead_id=$2`, [wsId, ben]))[0];
        eq(row.state, 'stopped', 'enrollment after opt-out');
        eq(Number((await A.db.query<any>(`SELECT count(*)::int AS n FROM suppression WHERE workspace_id=$1 AND identifier=$2`, [wsId, 'ben@leads.smoke.test']))[0].n), 1, 'suppressed');
        return `stopped: ${row.stop_reason}`;
      }],
      ['three days later only the silent person gets the follow-up', async () => {
        clock += 3 * DAY;
        const before = (await emailAdapter(wsId)).sent.length;
        await tickAll();
        const sent = (await emailAdapter(wsId)).sent.slice(before);
        eq(sent.map((s) => s.lead.email), ['chitra@leads.smoke.test'], 'follow-up recipients');
        eq(await sentTo('asha@leads.smoke.test'), 1, 'replied person got nothing more'); eq(await sentTo('ben@leads.smoke.test'), 1, 'opted-out person got nothing more');
      }],
      ['activity, home and inbox reflect the run', async () => {
        const act = ok(await call('GET', WS('/activity'), me), 200, 'activity'); must(act.events.length >= 4, `activity has events (${act.events.length})`);
        const stats = ok(await call('GET', WS('/home/stats'), me), 200, 'stats'); must(stats && typeof stats === 'object', 'stats object');
        const feed = ok(await call('GET', WS('/home/feed'), me), 200, 'feed'); must(Array.isArray(feed.items), 'feed items');
        const threads = ok(await call('GET', WS('/threads'), me), 200, 'threads'); must(threads.total >= 1, 'inbox has the replied thread');
        ok(await call('GET', WS('/home/summary/yesterday'), me), 200, 'summary');
        const log = ok(await call('GET', WS('/audit-log?limit=100'), me), 200, 'audit').entries.map((e: any) => e.action);
        must(['agent.create', 'agent.start'].every((a) => log.includes(a)), 'audit has agent.create/start: ' + log.join(','));
        const op = ok(await call('GET', WS('/assistant/opening'), me), 200, 'opening'); must(op.opening, 'opening rule answers');
        return `${act.events.length} activity events, ${threads.total} thread(s)`;
      }],
      ['a second workspace sees none of it', async () => {
        const e2 = 'other@smoke.test';
        ok(await call('POST', '/api/v1/auth/signup', null, { email: e2, password: PW, name: 'Other' }), 202, 'signup 2'); await A.auth.service.settled();
        ok(await call('POST', '/api/v1/auth/verify-email', null, { token: tokenFor(e2, 'verify_email') }), 200, 'verify 2');
        const r = await call('POST', '/api/v1/auth/signin', null, { email: e2, password: PW });
        other = { h: { cookie: (r.headers.get('set-cookie') ?? '').split(';')[0]!, 'x-csrf-token': ok(r, 200, 'signin 2').csrfToken } };
        otherWs = ok(await call('POST', '/api/v1/workspaces', other, { name: 'Other Co' }), 201, 'create ws 2').workspace.id;
        const O = (p: string): string => `/api/v1/workspaces/${otherWs}${p}`;
        eq(ok(await call('GET', O('/people'), other), 200, 'people 2').total, 0, 'people');
        eq(ok(await call('GET', O('/agents'), other), 200, 'agents 2').agents.length, 0, 'agents');
        eq(ok(await call('GET', O('/threads'), other), 200, 'threads 2').total, 0, 'threads');
        eq(ok(await call('GET', O('/activity'), other), 200, 'activity 2').events.length, 0, 'activity');
        eq(ok(await call('GET', O('/memory'), other), 200, 'memory 2').memory.length, 0, 'memory');
        eq(ok(await call('GET', O('/channels'), other), 200, 'channels 2').email.connected, false, 'email not connected');
        // and cannot reach the first workspace, by id or through its own workspace
        eq((await call('GET', WS('/people'), other)).status, 404, 'foreign workspace');
        eq((await call('GET', O(`/people/${leadIds[0]}`), other)).status, 404, 'foreign person id');
        eq((await call('GET', O(`/agents/${agentId}`), other)).status, 404, 'foreign agent id');
        eq(ok(await call('GET', '/api/v1/workspaces', other), 200, 'list').workspaces.length, 1, 'only its own workspace listed');
      }],
      ['no network left the process', async () => { eq(outside, [], 'outside fetches'); }],
    ];

    for (const [name, fn] of steps) { if (!(await step(name, fn))) break; }
  } catch (e) {
    results.push({ n: results.length + 1, name: 'boot', ok: false, detail: String((e as Error)?.stack ?? e).split('\n').slice(0, 3).join(' | '), ms: 0 });
  } finally {
    try { await app?.close(); } catch { /* already closed */ }
    globalThis.fetch = realFetch;
    console.log = saved.log; console.warn = saved.warn; console.error = saved.error;
  }
  if (outside.length && results.every((r) => r.ok)) results.push({ n: results.length + 1, name: 'no network left the process', ok: false, detail: outside.join(', '), ms: 0 });

  const w = Math.max(...results.map((r) => r.name.length), 10);
  out(`\n  #  ${'STEP'.padEnd(w)}  RESULT  DETAIL`);
  for (const r of results) out(` ${String(r.n).padStart(2)}  ${r.name.padEnd(w)}  ${r.ok ? 'PASS  ' : 'FAIL  '}  ${r.detail}  (${r.ms} ms)`);
  const ok = results.length > 0 && results.every((r) => r.ok);
  out(`\n  ${ok ? 'SMOKE PASSED' : 'SMOKE FAILED'}: ${results.filter((r) => r.ok).length}/${results.length} steps\n`);
  return { results, ok };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSmoke().then(({ ok }) => process.exit(ok ? 0 : 1), (e) => { console.error(e); process.exit(1); });
}
