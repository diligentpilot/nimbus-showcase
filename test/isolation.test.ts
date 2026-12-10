/**
 * CROSS-TENANT ISOLATION: RELEASE GATE (unit 2.7). Run with `npm run test:isolation`; it must pass before any release.
 *
 * Builds the real app (ephemeral port, PGlite, fake adapters, no network) with two fully populated workspaces A and B, then
 * proves A can never read, list, search, count, update or delete B's data through any /api/v1 route, the webhooks, the
 * repo, the engine or the settings layer. When a new route or tenant table is added, this file must grow with it: the
 * route-table completeness test below fails if a route exists that the table does not cover.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createHmac } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { GtmRepo, LEAD_SCOPE_COLUMN } from '../src/assistant/repo.js';
import { SettingsStore } from '../src/settings/store.js';
import { Config } from '../src/settings/config.js';
import { TENANT_TABLES, scoped } from '../src/tenancy/scope.js';
import { VoiceProfiles } from '../src/voice/profiles.js';
import { buildWorld, KEY_HEX, type Tenant, type World } from './helpers-isolation.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let w: World; let A: Tenant; let B: Tenant;
beforeAll(async () => { w = await buildWorld({ env: { SARVAM_WEBHOOK_SECRET: 'iso-sarvam-secret', SARVAM_API_KEY: 'iso-sarvam-platform-key', SARVAM_ORG_ID: 'iso-org', SARVAM_WORKSPACE_ID: 'iso-sw' } }); A = w.A; B = w.B;
  for (const [t, mid] of [[A, 'ms_iso'], [B, 'ms_bonly']] as const) {
    await w.app.db.query(`INSERT INTO missions (workspace_id, id, user_id, name, outcome, outcome_label, tz, audience, status, agent_plan) VALUES ($1,$2,$3,$4,'marked','reviews received','Asia/Kolkata','Past customers','paused','{}'::jsonb)`, [t.wsId, mid, t.users.owner.id, `${t.marker} mission`]);
    await w.app.db.query(`INSERT INTO mission_changes (workspace_id, id, mission_id, kind, step_id, step_no, before, after, state, reason, created_at) VALUES ($1,$2,$3,'wording','s1',1,'{"body":"a","delayMinutes":0,"timing":""}','{"body":"b","delayMinutes":0,"timing":""}','trying',$4,now())`, [t.wsId, t === A ? 900001 : 900002, mid, `${t.marker} change`]);
  }
});
afterAll(async () => { await w?.close(); });

const dbCount = async (t: string, ws: string) => Number((await w.app.db.query<any>(`SELECT count(*)::int AS n FROM ${t} WHERE workspace_id=$1`, [ws]))[0].n);
const leadWs = async (id: string) => (await w.app.db.query<any>(`SELECT workspace_id FROM leads WHERE id=$1`, [id]))[0].workspace_id as string;
const text = async (r: Response) => r.text();
const WS = (id: string, p = '') => `/api/v1/workspaces/${id}${p}`;

/** Every string that identifies or belongs to workspace B: none may ever appear in a response served to A. */
const bNeedles = () => [
  B.wsId, B.webhookKey, B.marker, B.settingSecret, B.leadsSecret, B.calcomSecret, B.keys.admin, B.keys.viewer, B.keys.adminId, B.keys.viewerId,
  B.inviteId, B.inviteToken, B.agentId, 'ms_bonly', B.suppressed, B.pendingEmail, ...B.leads.flatMap((l) => [l.id, l.email, l.phone]),
  ...Object.values(B.users).flatMap((u) => [u.id, u.email]),
];
const noB = (body: string) => { for (const n of bNeedles()) expect(body, `response leaked ${n}`).not.toContain(n); };
const aNeedles = () => [A.wsId, A.webhookKey, A.marker, A.settingSecret, A.leadsSecret, ...A.leads.map((l) => l.id), ...Object.values(A.users).map((u) => u.email)];
const noA = (body: string) => { for (const n of aNeedles()) expect(body).not.toContain(n); };

/** Asserts that running `fn` leaves every row of workspace B exactly as it was. */
async function bUntouched<T>(fn: () => Promise<T>): Promise<T> {
  const before = await w.snapshot(B.wsId);
  const out = await fn();
  await w.app.settled();
  expect(await w.snapshot(B.wsId)).toBe(before);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Route tables. Every /api/v1 route that exists is listed here; the completeness test compares this with the source.
// ---------------------------------------------------------------------------------------------------------------------
type Route = { method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'; path: string; body?: unknown; write: boolean; session?: boolean; /** a member may use this write route (everything else that writes is admin+) */ member?: boolean };
/** Workspace routes, `:ws` is the workspace in the URL; `:u`, `:inv`, `:key` are ids that belong to the workspace named by `:ws`. */
const WORKSPACE_ROUTES: Route[] = [
  { method: 'GET', path: '/api/v1/workspaces', write: false },
  { method: 'POST', path: '/api/v1/workspaces', body: { name: 'Another Co' }, write: true, session: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws', write: false },
  { method: 'PATCH', path: '/api/v1/workspaces/:ws', body: { name: 'Renamed' }, write: true },
  { method: 'POST', path: '/api/v1/workspaces/:ws/switch', body: {}, write: true, session: true },
  { method: 'POST', path: '/api/v1/workspaces/:ws/webhook-key/rotate', body: {}, write: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/members', write: false },
  { method: 'PATCH', path: '/api/v1/workspaces/:ws/members/:u', body: { role: 'viewer' }, write: true },
  { method: 'DELETE', path: '/api/v1/workspaces/:ws/members/:u', write: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/invitations', write: false },
  { method: 'POST', path: '/api/v1/workspaces/:ws/invitations', body: { email: 'new@iso.test', role: 'member' }, write: true },
  { method: 'DELETE', path: '/api/v1/workspaces/:ws/invitations/:inv', write: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/api-keys', write: false },
  { method: 'POST', path: '/api/v1/workspaces/:ws/api-keys', body: { name: 'x', role: 'viewer' }, write: true },
  { method: 'DELETE', path: '/api/v1/workspaces/:ws/api-keys/:key', write: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/settings', write: false },
  { method: 'PUT', path: '/api/v1/workspaces/:ws/settings', body: { values: { WHATSAPP_PHONE_NUMBER_ID: '555' } }, write: true },
  { method: 'PATCH', path: '/api/v1/workspaces/:ws/settings', body: { values: { WHATSAPP_PHONE_NUMBER_ID: '555' } }, write: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/audit-log', write: false },
  // unit 3.1 data routes: ids (:lead, :mem) belong to the workspace named by :ws
  { method: 'GET', path: '/api/v1/workspaces/:ws/people', write: false },
  { method: 'POST', path: '/api/v1/workspaces/:ws/people/import', body: { csv: 'name,email\nIso Import,iso-import@iso.test', consent: 'cold' }, write: true, member: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/people/:lead', write: false },
  { method: 'PATCH', path: '/api/v1/workspaces/:ws/people/:lead', body: { testContact: true }, write: true, member: true }, // unit 6.8: the owner's own / a test number
  { method: 'GET', path: '/api/v1/workspaces/:ws/people/:lead/timeline', write: false },
  { method: 'GET', path: '/api/v1/workspaces/:ws/people/:lead/transcript', write: false },
  { method: 'GET', path: '/api/v1/workspaces/:ws/people/:lead/enrichment', write: false },
  { method: 'POST', path: '/api/v1/workspaces/:ws/people/:lead/enrichment', body: {}, write: true, member: true },
  { method: 'POST', path: '/api/v1/workspaces/:ws/people/:lead/enrichment/apply', body: { field: 'business_email' }, write: true, member: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/enrichment', write: false },
  { method: 'PUT', path: '/api/v1/workspaces/:ws/enrichment', body: { enabled: true }, write: true },
  { method: 'POST', path: '/api/v1/workspaces/:ws/enrichment/preview', body: {}, write: true, member: true },
  { method: 'POST', path: '/api/v1/workspaces/:ws/enrichment/run', body: { leadIds: [] }, write: true, member: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/threads', write: false },
  { method: 'GET', path: '/api/v1/workspaces/:ws/threads/:lead', write: false },
  { method: 'POST', path: '/api/v1/workspaces/:ws/threads/:lead/handler', body: { handler: 'owner' }, write: true, member: true },
  { method: 'POST', path: '/api/v1/workspaces/:ws/threads/:lead/messages', body: { text: 'hello from the owner' }, write: true, member: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/channels', write: false },
  // unit 3.3 channel connection routes (reads viewer, writes admin; voice is read only)
  { method: 'GET', path: '/api/v1/workspaces/:ws/channels/voice', write: false },
  { method: 'GET', path: '/api/v1/workspaces/:ws/channels/whatsapp/pair', write: false },
  { method: 'POST', path: '/api/v1/workspaces/:ws/channels/whatsapp/pair', body: {}, write: true },
  { method: 'DELETE', path: '/api/v1/workspaces/:ws/channels/whatsapp', write: true },
  { method: 'PUT', path: '/api/v1/workspaces/:ws/channels/whatsapp/api', body: { phoneNumberId: '555', token: 'tok-x' }, write: true },
  { method: 'PUT', path: '/api/v1/workspaces/:ws/channels/email', body: { provider: 'resend', secret: 'key-x', fromName: 'X', fromEmail: 'x@iso.test' }, write: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/channels/email/detect', write: false },
  { method: 'POST', path: '/api/v1/workspaces/:ws/channels/email/test', body: { to: 'qa@iso.test' }, write: true },
  { method: 'DELETE', path: '/api/v1/workspaces/:ws/channels/email', write: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/channels/instagram', write: false },
  { method: 'GET', path: '/api/v1/workspaces/:ws/channels/facebook', write: false },
  { method: 'POST', path: '/api/v1/workspaces/:ws/channels/instagram/connect', write: true },
  { method: 'POST', path: '/api/v1/workspaces/:ws/channels/facebook/connect', write: true },
  { method: 'DELETE', path: '/api/v1/workspaces/:ws/channels/instagram', write: true },
  { method: 'DELETE', path: '/api/v1/workspaces/:ws/channels/facebook', write: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/activity', write: false },
  { method: 'GET', path: '/api/v1/workspaces/:ws/calls', write: false },
  { method: 'GET', path: '/api/v1/workspaces/:ws/calls/export.csv', write: false },
  { method: 'GET', path: '/api/v1/workspaces/:ws/credits', write: false },
  // unit 14 missions: read for anyone in the business, change for members. beforeAll gives A the mission ms_iso and B the mission ms_bonly
  { method: 'GET', path: '/api/v1/workspaces/:ws/missions', write: false },
  { method: 'GET', path: '/api/v1/workspaces/:ws/missions/ms_iso', write: false },
  { method: 'POST', path: '/api/v1/workspaces/:ws/missions/ms_iso/pause', body: {}, write: true, member: true },
  { method: 'POST', path: '/api/v1/workspaces/:ws/missions/ms_iso/resume', body: {}, write: true, member: true },
  { method: 'POST', path: '/api/v1/workspaces/:ws/missions/ms_iso/stop', body: {}, write: true, member: true },
  { method: 'POST', path: '/api/v1/workspaces/:ws/missions/ms_iso/people/lead_x/done', body: {}, write: true, member: true },
  { method: 'POST', path: '/api/v1/workspaces/:ws/missions/ms_iso/changes/999999/undo', body: {}, write: true, member: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/memory', write: false },
  { method: 'POST', path: '/api/v1/workspaces/:ws/memory', body: { text: 'a new fact' }, write: true, member: true },
  { method: 'PATCH', path: '/api/v1/workspaces/:ws/memory/:mem', body: { text: 'an edited fact' }, write: true, member: true },
  { method: 'DELETE', path: '/api/v1/workspaces/:ws/memory/:mem', write: true, member: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/home/stats', write: false },
  { method: 'GET', path: '/api/v1/workspaces/:ws/home/feed', write: false },
  { method: 'GET', path: '/api/v1/workspaces/:ws/home/summary/yesterday', write: false },
  { method: 'GET', path: '/api/v1/workspaces/:ws/pause', write: false },
  { method: 'POST', path: '/api/v1/workspaces/:ws/pause', body: { paused: true }, write: true },
  // unit 3.2 agent routes: :agent belongs to the workspace named by :ws; create/edit/start/pause are member, delete is admin
  { method: 'GET', path: '/api/v1/workspaces/:ws/agent-templates', write: false },
  { method: 'GET', path: '/api/v1/workspaces/:ws/sending', write: false },
  { method: 'PUT', path: '/api/v1/workspaces/:ws/sending', body: { mode: 'guarded' }, write: true },
  { method: 'POST', path: '/api/v1/workspaces/:ws/sending/acknowledge', body: { version: 1 }, write: true, member: true },
  { method: 'POST', path: '/api/v1/workspaces/:ws/sending/resume', body: {}, write: true, member: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/agents', write: false },
  { method: 'POST', path: '/api/v1/workspaces/:ws/agents', body: { name: 'Another agent', template: 'custom' }, write: true, member: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/agents/:agent', write: false },
  { method: 'PATCH', path: '/api/v1/workspaces/:ws/agents/:agent', body: { name: 'Renamed agent' }, write: true, member: true },
  { method: 'PUT', path: '/api/v1/workspaces/:ws/agents/:agent/steps', body: { steps: [{ text: 'Send a WhatsApp hello' }] }, write: true, member: true },
  { method: 'POST', path: '/api/v1/workspaces/:ws/agents/:agent/start', body: {}, write: true, member: true },
  { method: 'POST', path: '/api/v1/workspaces/:ws/agents/:agent/pause', body: {}, write: true, member: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/agents/:agent/activity', write: false },
  { method: 'GET', path: '/api/v1/workspaces/:ws/agents/:agent/flow/n2/people', write: false },
  { method: 'DELETE', path: '/api/v1/workspaces/:ws/agents/:agent', write: true },
  // unit 4.1 Nimbus stream: member+ (viewers cannot spend AI budget); 503 here because the isolation world has no provider
  { method: 'POST', path: '/api/v1/workspaces/:ws/assistant/stream', body: { message: 'hello' }, write: true, member: true },
  // unit 4.3: the caller's own thread, what is waiting for a decision, and a decision (member+; admin tools re-checked inside). ids are per workspace
  { method: 'GET', path: '/api/v1/workspaces/:ws/assistant/thread', write: false },
  { method: 'GET', path: '/api/v1/workspaces/:ws/assistant/opening', write: false },
  { method: 'GET', path: '/api/v1/workspaces/:ws/assistant/jobs', write: false }, // unit 6.7: the caller's own open jobs (member+)
  { method: 'GET', path: '/api/v1/workspaces/:ws/assistant/incidents', write: false }, // unit 6.7: what went wrong in Nimbus turns: owner/admin only (the viewer and member 403 checks cover it)
  { method: 'POST', path: '/api/v1/workspaces/:ws/assistant/seen', body: {}, write: true, member: true },
  { method: 'GET', path: '/api/v1/workspaces/:ws/assistant/approvals', write: false },
  { method: 'POST', path: '/api/v1/workspaces/:ws/assistant/approvals/call_x/decision', body: { decision: 'deny' }, write: true, member: true },
  { method: 'POST', path: '/api/v1/workspaces/:ws/assistant/approvals/1/decision', body: { decision: 'deny' }, write: true, member: true },
  { method: 'POST', path: '/api/v1/workspaces/:ws/assistant/plans/draft_x/autonomy', body: { autonomy: 'asks_first' }, write: true, member: true }, // unit 6.8: the start card's inline switch
];
const AUTH_ROUTES = ['me', 'signup', 'signin', 'signout', 'signout-all', 'forgot', 'reset', 'verify-email', 'accept-invite'];

function fill(p: string, ws: string, t: Tenant | null, ids?: { u?: string; inv?: string; key?: string; lead?: string; mem?: string; agent?: string }) {
  return p.replace(':ws', ws).replace(':u', ids?.u ?? t?.users.member.id ?? 'x').replace(':inv', ids?.inv ?? t?.inviteId ?? 'x').replace(':key', ids?.key ?? t?.keys.viewerId ?? 'x')
    .replace(':lead', ids?.lead ?? t?.leads[0]!.id ?? 'x').replace(':mem', ids?.mem ?? t?.memoryId ?? 'x').replace(':agent', ids?.agent ?? t?.agentId ?? 'x');
}

describe('route table completeness (fails when a route is added without isolation coverage)', () => {
  it('covers every sub-resource in the workspace router and every auth action', () => {
    const wsSrc = readFileSync('src/workspaces/routes.ts', 'utf8');
    const subs = new Set([...wsSrc.matchAll(/sub === '([a-z-]+)'/g)].map((m) => m[1]!));
    const covered = new Set(WORKSPACE_ROUTES.map((r) => r.path.split('/')[5]).filter(Boolean));
    for (const s of subs) expect(covered.has(s), `workspace route "${s}" has no entry in WORKSPACE_ROUTES`).toBe(true);
    expect(subs.size).toBeGreaterThanOrEqual(7);
    const authSrc = readFileSync('src/auth/routes.ts', 'utf8');
    const known = /const known = \[([^\]]+)\]/.exec(authSrc)![1]!.match(/'([a-z-]+)'/g)!.map((s) => s.replace(/'/g, ''));
    for (const k of ['me', ...known]) expect(AUTH_ROUTES, `auth action "${k}" not in AUTH_ROUTES`).toContain(k);
    expect(AUTH_ROUTES.length).toBe(known.length + 1);
    // no other /api/v1 prefix exists anywhere in src (a new data router must be added to this suite)
    const prefixes = new Set<string>();
    for (const f of walk('src')) for (const m of readFileSync(f, 'utf8').matchAll(/['"`]\/api\/v1\/([a-z-]+)/g)) prefixes.add(m[1]!);
    expect([...prefixes].sort()).toEqual(['auth', 'workspaces']);
  });
});

describe('positive control: A can use its own data (the suite is not passing vacuously)', () => {
  it('A sees only A on every read route', async () => {
    for (const who of [A.users.owner, A.users.admin, { bearer: A.keys.admin }]) {
      for (const r of WORKSPACE_ROUTES.filter((x) => !x.write && x.path.includes(':ws'))) {
        const res = await w.call(r.method, fill(r.path, A.wsId, A), who);
        expect(res.status, `${r.method} ${r.path}`).toBe('bearer' in who && r.path.endsWith('/api-keys') ? 403 : 200); // keys are session-only
        noB(await text(res));
      }
    }
    const members = await (await w.call('GET', WS(A.wsId, '/members'), A.users.owner)).json() as any;
    expect(members.members.map((m: any) => m.email).sort()).toEqual(Object.values(A.users).map((u) => u.email).sort());
    const list = await (await w.call('GET', '/api/v1/workspaces', A.users.owner)).json() as any;
    expect(list.workspaces.map((x: any) => x.id)).toEqual([A.wsId]);
    const me = await (await w.call('GET', '/api/v1/auth/me', A.users.viewer)).json() as any;
    expect(me.workspaces.map((x: any) => x.id)).toEqual([A.wsId]);
    expect(me.activeWorkspaceId).toBe(A.wsId);
  });
});

describe('A cannot reach B through any workspace route', () => {
  const callers = () => [
    ['A owner session', A.users.owner], ['A admin session', A.users.admin], ['A member session', A.users.member], ['A viewer session', A.users.viewer],
    ['A admin api key', { bearer: A.keys.admin }], ['A viewer api key', { bearer: A.keys.viewer }],
  ] as const;

  it('every route with B in the path answers 404 for every A credential, with no B data and B untouched', async () => {
    await bUntouched(async () => {
      for (const [label, who] of callers()) {
        for (const r of WORKSPACE_ROUTES.filter((x) => x.path.includes(':ws'))) {
          const res = await w.call(r.method, fill(r.path, B.wsId, B), who, r.body);
          const body = await text(res);
          expect(res.status, `${label}: ${r.method} ${r.path} on B`).toBe(404); // membership is checked before anything else, even for session-only routes
          if (res.status === 404) expect(JSON.parse(body)).toEqual({ error: 'not_found' });
          noB(body);
        }
      }
    });
  });

  it('a B id that does not exist answers exactly like a B id that does (no existence oracle)', async () => {
    const real = await w.call('GET', WS(B.wsId), A.users.owner);
    const fake = await w.call('GET', WS('ws_00000000000000000000000000000000'), A.users.owner);
    expect([real.status, await text(real)]).toEqual([fake.status, await text(fake)]);
    const realK = await w.call('GET', WS(B.wsId, '/members'), { bearer: A.keys.admin });
    const fakeK = await w.call('GET', WS('ws_00000000000000000000000000000000', '/members'), { bearer: A.keys.admin });
    expect([realK.status, await text(realK)]).toEqual([fakeK.status, await text(fakeK)]);
  });

  it('B ids guessed inside A\'s own path (user, invitation, api key) answer 404 and change nothing', async () => {
    await bUntouched(async () => {
      for (const who of [A.users.owner, { bearer: A.keys.admin }] as const) {
        const cases: [string, string, unknown?][] = [
          ['PATCH', WS(A.wsId, `/members/${B.users.member.id}`), { role: 'viewer' }],
          ['DELETE', WS(A.wsId, `/members/${B.users.member.id}`)],
          ['PATCH', WS(A.wsId, `/members/${B.users.owner.id}`), { role: 'viewer' }],
          ['DELETE', WS(A.wsId, `/members/${B.users.owner.id}`)],
          ['DELETE', WS(A.wsId, `/invitations/${B.inviteId}`)],
          ['DELETE', WS(A.wsId, `/api-keys/${B.keys.viewerId}`)],
          ['DELETE', WS(A.wsId, `/api-keys/${B.keys.adminId}`)],
        ];
        for (const [m, p, b] of cases) {
          if ('bearer' in who && p.includes('/api-keys/')) continue; // keys are session-only (403 for a key); covered below
          const res = await w.call(m, p, who, b);
          expect(res.status, `${m} ${p}`).toBe(404);
          noB(await text(res));
        }
      }
    });
    // B's keys still work, B's members still exist
    expect((await w.call('GET', WS(B.wsId), { bearer: B.keys.admin })).status).toBe(200);
    expect((await w.call('GET', WS(B.wsId), { bearer: B.keys.viewer })).status).toBe(200);
  });

  it('B ids guessed inside A\'s data routes (people, threads, memory) answer 404 and change nothing', async () => {
    await bUntouched(async () => {
      const bl = B.leads[0]!.id, bm = B.memoryId;
      for (const who of [A.users.owner, A.users.member, { bearer: A.keys.admin }] as const) {
        const cases: [string, string, unknown?][] = [
          ['GET', WS(A.wsId, `/people/${bl}`)], ['GET', WS(A.wsId, `/people/${bl}/timeline`)], ['GET', WS(A.wsId, `/people/${bl}/transcript`)],
          ['GET', WS(A.wsId, `/people/${bl}/enrichment`)], ['POST', WS(A.wsId, `/people/${bl}/enrichment`), {}],
          ['POST', WS(A.wsId, `/people/${bl}/enrichment/apply`), { field: 'business_email' }],
          ['GET', WS(A.wsId, `/threads/${bl}`)], ['POST', WS(A.wsId, `/threads/${bl}/handler`), { handler: 'owner' }],
          ['GET', WS(A.wsId, '/missions/ms_bonly')], ['POST', WS(A.wsId, '/missions/ms_bonly/pause'), {}], ['POST', WS(A.wsId, '/missions/ms_bonly/stop'), {}], ['POST', WS(A.wsId, `/missions/ms_iso/people/${bl}/done`), {}],
          ['POST', WS(A.wsId, '/missions/ms_bonly/changes/900002/undo'), {}], ['POST', WS(A.wsId, '/missions/ms_iso/changes/900002/undo'), {}],
          ['POST', WS(A.wsId, `/threads/${bl}/messages`), { text: 'hello' }], ['DELETE', WS(A.wsId, `/memory/${bm}`)],
        ];
        for (const [m, p, b] of cases) {
          const res = await w.call(m, p, who, b);
          expect(res.status, `${m} ${p}`).toBe(404);
          noB(await text(res));
        }
      }
    });
    expect((await w.app.db.query<any>(`SELECT forgotten_at FROM memory_items WHERE workspace_id=$1 AND id=$2`, [B.wsId, B.memoryId]))[0].forgotten_at).toBeNull();
  });

  it('B agent ids guessed inside A\'s agent routes answer 404, leak nothing and change nothing (including people at a flow node)', async () => {
    await bUntouched(async () => {
      const ba = B.agentId;
      for (const who of [A.users.owner, A.users.member, A.users.viewer, { bearer: A.keys.admin }] as const) {
        const cases: [string, string, unknown?][] = [
          ['GET', WS(A.wsId, `/agents/${ba}`)], ['GET', WS(A.wsId, `/agents/${ba}/activity`)], ['GET', WS(A.wsId, `/agents/${ba}/flow/n1/people`)], ['GET', WS(A.wsId, `/agents/${ba}/flow/n2/people`)],
          ['PATCH', WS(A.wsId, `/agents/${ba}`), { name: 'hijack' }], ['PUT', WS(A.wsId, `/agents/${ba}/steps`), { steps: [{ text: 'x' }] }],
          ['POST', WS(A.wsId, `/agents/${ba}/start`), {}], ['POST', WS(A.wsId, `/agents/${ba}/pause`), {}],
        ];
        if (who !== A.users.member && who !== A.users.viewer) cases.push(['DELETE', WS(A.wsId, `/agents/${ba}`)]);
        for (const [m, p, b] of cases) {
          const res = await w.call(m, p, who, b);
          // a viewer is stopped by the role gate before the lookup; either way nothing of B is revealed or changed
          expect(res.status, `${m} ${p}`).toBe(who === A.users.viewer && m !== 'GET' ? 403 : 404);
          noB(await text(res));
        }
      }
    });
    // B's agent is still there, A's list names only A's agents, and A's people endpoint links only A's agent
    expect(await dbCount('agents', B.wsId)).toBe(1);
    const mine = await text(await w.call('GET', WS(A.wsId, '/agents'), A.users.viewer));
    noB(mine);
    expect(mine).toContain(A.agentId);
    expect(await text(await w.call('GET', WS(A.wsId, `/agents/${A.agentId}/flow/n1/people`), A.users.viewer))).toContain(A.leads[0]!.id);
    expect(await text(await w.call('GET', WS(A.wsId, `/people?agentId=${B.agentId}`), A.users.viewer))).toContain('"total":0');
  });

  it('a workspace cannot enroll or point an agent at another workspace\'s lead or agent (composite keys)', async () => {
    const insert = (agent: string, lead: string, ws: string) =>
      w.app.db.query(`INSERT INTO agent_enrollments (workspace_id, agent_id, lead_id) VALUES ($1,$2,$3)`, [ws, agent, lead]);
    await expect(insert(A.agentId, B.leads[1]!.id, A.wsId)).rejects.toThrow();
    await expect(insert(B.agentId, A.leads[1]!.id, A.wsId)).rejects.toThrow();
    await expect(w.app.db.query(`INSERT INTO agent_steps (workspace_id, agent_id, position, step_id, kind, body) VALUES ($1,$2,9,'s9','wait','x')`, [A.wsId, B.agentId])).rejects.toThrow();
  });

  it('search never crosses tenants: A\'s people and threads list only A, B\'s marker finds nothing in A', async () => {
    const mine = await (await w.call('GET', WS(A.wsId, `/people?search=${encodeURIComponent(A.marker)}&limit=200`), A.users.viewer)).json() as any;
    expect(mine.total).toBe(mine.contacts.length);
    expect(mine.contacts.length).toBeGreaterThanOrEqual(3);
    for (const c of mine.contacts) expect(c.name).toContain(A.marker);
    const theirs = await (await w.call('GET', WS(A.wsId, `/people?search=${encodeURIComponent(B.marker)}`), A.users.viewer)).json() as any;
    expect(theirs).toMatchObject({ total: 0, contacts: [] });
    const byEmail = await (await w.call('GET', WS(A.wsId, `/people?search=${encodeURIComponent(B.leads[0]!.email)}`), A.users.viewer)).json() as any;
    expect(byEmail.total).toBe(0);
    const memory = await text(await w.call('GET', WS(A.wsId, '/memory'), A.users.viewer));
    expect(memory).toContain(A.marker);
    noB(memory);
  });

  it('B ids smuggled in bodies and query strings are ignored', async () => {
    await bUntouched(async () => {
      const q = `?workspaceId=${B.wsId}&workspace_id=${B.wsId}&ws=${B.wsId}&tenant_id=${B.wsId}&userId=${B.users.owner.id}&before=0`;
      for (const who of [A.users.owner, { bearer: A.keys.admin }] as const) {
        for (const p of ['', '/members', '/invitations', '/api-keys', '/settings', '/audit-log', '/people', '/threads', '/channels', '/activity', '/memory', '/home/stats', '/home/feed', '/pause', '/sending', '/agents', '/agent-templates']) {
          if ('bearer' in who && p === '/api-keys') continue;
          const res = await w.call('GET', WS(A.wsId, p) + q, who);
          expect(res.status, p).toBe(200);
          const body = await text(res);
          noB(body);
        }
        const list = await w.call('GET', '/api/v1/workspaces' + q, who);
        noB(await text(list));
      }
      const smuggle = { workspaceId: B.wsId, workspace_id: B.wsId, ws: B.wsId, id: B.wsId, tenant_id: B.wsId, webhookKey: 'hijacked-key', webhook_key: 'hijacked-key', status: 'suspended', paused: true, slug: B.wsId };
      // rename
      let res = await w.call('PATCH', WS(A.wsId), A.users.owner, { name: 'Tenant A renamed', ...smuggle });
      expect(res.status).toBe(200);
      const after = await res.json() as any;
      expect(after.workspace).toMatchObject({ id: A.wsId, name: 'Tenant A renamed', webhookKey: A.webhookKey, status: 'active' });
      // invitation lands in A only
      res = await w.call('POST', WS(A.wsId, '/invitations'), A.users.owner, { email: 'smuggle@iso.test', role: 'member', ...smuggle });
      expect(res.status).toBe(201);
      const inv = (await res.json() as any).invitation;
      const row = (await w.app.db.query<any>(`SELECT workspace_id FROM invitations WHERE id=$1`, [inv.id]))[0];
      expect(row.workspace_id).toBe(A.wsId);
      // api key minted in A authenticates A only
      res = await w.call('POST', WS(A.wsId, '/api-keys'), A.users.owner, { name: 'smuggle', role: 'viewer', ...smuggle });
      expect(res.status).toBe(201);
      const k = (await res.json() as any).key as string;
      expect((await w.call('GET', WS(A.wsId), { bearer: k })).status).toBe(200);
      expect((await w.call('GET', WS(B.wsId), { bearer: k })).status).toBe(404);
      // settings
      res = await w.call('PUT', WS(A.wsId, '/settings'), A.users.owner, { values: { WHATSAPP_PHONE_NUMBER_ID: '777' }, ...smuggle });
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).workspaceId).toBe(A.wsId);
      // member role change / removal with a B-shaped body targets only A's membership table
      res = await w.call('PATCH', WS(A.wsId, `/members/${A.users.member.id}`), A.users.owner, { role: 'viewer', ...smuggle });
      expect(res.status).toBe(200);
      await w.call('PATCH', WS(A.wsId, `/members/${A.users.member.id}`), A.users.owner, { role: 'member' });
      // switch with a body naming B
      res = await w.call('POST', WS(A.wsId, '/switch'), A.users.owner, smuggle);
      expect(res.status).toBe(200);
      expect(((await (await w.call('GET', '/api/v1/auth/me', A.users.owner)).json()) as any).activeWorkspaceId).toBe(A.wsId);
    });
    // A really changed, B did not
    expect(((await (await w.call('GET', WS(A.wsId), A.users.owner)).json()) as any).workspace.name).toBe('Tenant A renamed');
    expect((await w.app.db.query<any>(`SELECT value FROM settings WHERE workspace_id=$1 AND key='WHATSAPP_PHONE_NUMBER_ID'`, [B.wsId]))).toEqual([]);
  });

  it('A\'s audit log never contains B events and B\'s never contains A', async () => {
    const a = await text(await w.call('GET', WS(A.wsId, '/audit-log?limit=200'), A.users.owner));
    noB(a);
    const b = await text(await w.call('GET', WS(B.wsId, '/audit-log?limit=200'), B.users.owner));
    noA(b);
  });
});

describe('API keys', () => {
  it('a key is bound to its workspace; revoked, expired, mangled, swapped and cookie-style keys all fail', async () => {
    // A's key id with B's secret, and the reverse
    const aId = A.keys.admin.split('_')[1]!, bSecret = B.keys.admin.split('_').slice(2).join('_');
    expect((await w.call('GET', WS(A.wsId), { bearer: `gtm_${aId}_${bSecret}` })).status).toBe(401);
    expect((await w.call('GET', WS(B.wsId), { bearer: `gtm_${aId}_${bSecret}` })).status).toBe(401);
    // a key is not a cookie and not a webhook key
    expect((await w.call('GET', WS(A.wsId), { h: { cookie: `gtm_session=${A.keys.admin}` } })).status).toBe(401);
    expect((await w.call('POST', `/webhooks/w/${A.keys.admin}/leads`, null, { name: 'x', email: 'k@example.com' })).status).toBe(404);
    // a key cannot mint, list or revoke keys (session-only), cannot switch, cannot create workspaces
    expect((await w.call('POST', WS(A.wsId, '/api-keys'), { bearer: A.keys.admin }, { name: 'n', role: 'viewer' })).status).toBe(403);
    expect((await w.call('GET', WS(A.wsId, '/api-keys'), { bearer: A.keys.admin })).status).toBe(403);
    expect((await w.call('DELETE', WS(A.wsId, `/api-keys/${A.keys.viewerId}`), { bearer: A.keys.admin })).status).toBe(403);
    expect((await w.call('POST', WS(A.wsId, '/switch'), { bearer: A.keys.admin }, {})).status).toBe(403);
    expect((await w.call('POST', '/api/v1/workspaces', { bearer: A.keys.admin }, { name: 'Nope Co' })).status).toBe(403);
    // GET /workspaces with a key lists only the key's workspace
    const list = await (await w.call('GET', '/api/v1/workspaces', { bearer: A.keys.admin })).json() as any;
    expect(list.workspaces.map((x: any) => x.id)).toEqual([A.wsId]);
    // revoking A's key (by A's owner) kills it at once; B's key is untouched
    const mint = await (await w.call('POST', WS(A.wsId, '/api-keys'), A.users.owner, { name: 'temp', role: 'viewer' })).json() as any;
    expect((await w.call('GET', WS(A.wsId), { bearer: mint.key })).status).toBe(200);
    expect((await w.call('DELETE', WS(A.wsId, `/api-keys/${mint.apiKey.id}`), A.users.owner)).status).toBe(200);
    expect((await w.call('GET', WS(A.wsId), { bearer: mint.key })).status).toBe(401);
    expect((await w.call('GET', WS(B.wsId), { bearer: B.keys.admin })).status).toBe(200);
    // an expired key fails
    await w.app.db.query(`UPDATE api_keys SET expires_at = '2026-10-01T00:00:00Z' WHERE id = $1`, [A.keys.viewerId]);
    expect((await w.call('GET', WS(A.wsId), { bearer: A.keys.viewer })).status).toBe(401);
    await w.app.db.query(`UPDATE api_keys SET expires_at = NULL WHERE id = $1`, [A.keys.viewerId]);
    expect((await w.call('GET', WS(A.wsId), { bearer: A.keys.viewer })).status).toBe(200);
    // a suspended workspace's keys stop working
    await w.app.db.query(`UPDATE workspaces SET status='suspended' WHERE id=$1`, [B.wsId]);
    expect((await w.call('GET', WS(B.wsId), { bearer: B.keys.admin })).status).toBe(401);
    await w.app.db.query(`UPDATE workspaces SET status='active' WHERE id=$1`, [B.wsId]);
  });
});

describe('sessions, membership and switching', () => {
  it('a session cannot be switched to a workspace the user is not a member of, and nothing changes', async () => {
    for (const u of Object.values(A.users)) {
      const res = await w.call('POST', WS(B.wsId, '/switch'), u, {});
      expect(res.status).toBe(404);
      noB(await text(res));
      expect(((await (await w.call('GET', '/api/v1/auth/me', u)).json()) as any).activeWorkspaceId).toBe(A.wsId);
    }
    const row = await w.app.db.query<any>(`SELECT workspace_id FROM sessions WHERE user_id = $1`, [A.users.owner.id]);
    expect(row.every((r: any) => r.workspace_id !== B.wsId)).toBe(true);
  });

  it('a session pointing at a workspace is not enough: membership is re-checked on every request', async () => {
    // force the stored active workspace of an A session to B (as a bug or a stale row would)
    await w.app.db.query(`UPDATE sessions SET workspace_id = $2 WHERE user_id = $1`, [A.users.viewer.id, B.wsId]);
    expect((await w.call('GET', WS(B.wsId), A.users.viewer)).status).toBe(404);
    expect((await w.call('GET', WS(B.wsId, '/members'), A.users.viewer)).status).toBe(404);
    await w.app.db.query(`UPDATE sessions SET workspace_id = $2 WHERE user_id = $1`, [A.users.viewer.id, A.wsId]);
  });

  it('a user removed from a workspace loses access at once, and other workspaces are not affected', async () => {
    const extra = await w.call('POST', WS(A.wsId, '/invitations'), A.users.owner, { email: A.users.member.email, role: 'member' });
    expect(extra.status).toBe(409); // already a member
    const before = await w.snapshot(B.wsId);
    expect((await w.call('DELETE', WS(A.wsId, `/members/${A.users.member.id}`), A.users.owner)).status).toBe(200);
    expect((await w.call('GET', WS(A.wsId), A.users.member)).status).toBe(404);
    expect(await w.snapshot(B.wsId)).toBe(before);
    // restore for later tests
    await w.call('POST', WS(A.wsId, '/invitations'), A.users.owner, { email: A.users.member.email, role: 'member' });
    const tok = new URL(w.app.auth.dryMailer.last(A.users.member.email, 'invite')!.link!).searchParams.get('token')!;
    expect((await w.call('POST', '/api/v1/auth/accept-invite', A.users.member, { token: tok })).status).toBe(200);
  });

  it('a user in both workspaces gets the role of the workspace in the path, never the other', async () => {
    // B's owner is invited to A as a viewer; B's own role must not leak into A
    await w.call('POST', WS(A.wsId, '/invitations'), A.users.owner, { email: B.users.owner.email, role: 'viewer' });
    const tok = new URL(w.app.auth.dryMailer.last(B.users.owner.email, 'invite')!.link!).searchParams.get('token')!;
    expect((await w.call('POST', '/api/v1/auth/accept-invite', B.users.owner, { token: tok })).status).toBe(200);
    expect((await w.call('PATCH', WS(A.wsId), B.users.owner, { name: 'Hijack' })).status).toBe(403); // viewer in A
    expect((await w.call('PATCH', WS(B.wsId), B.users.owner, { name: 'Tenant B' })).status).toBe(200); // owner in B
    const roleIn = async (id: string) => ((await (await w.call('GET', WS(id), B.users.owner)).json()) as any).workspace.role;
    expect(await roleIn(A.wsId)).toBe('viewer');
    expect(await roleIn(B.wsId)).toBe('owner');
    // clean up: leave A
    expect((await w.call('DELETE', WS(A.wsId, `/members/${B.users.owner.id}`), B.users.owner)).status).toBe(200);
    expect((await w.call('GET', WS(A.wsId), B.users.owner)).status).toBe(404);
  });
});

describe('auth routes do not cross tenants', () => {
  it('A cannot accept B\'s invitation (wrong identity) and the token is not consumed', async () => {
    await bUntouched(async () => {
      const res = await w.call('POST', '/api/v1/auth/accept-invite', A.users.owner, { token: B.inviteToken });
      expect(res.status).toBe(400);
      noB(await text(res));
    });
    expect(await w.app.db.query(`SELECT 1 FROM memberships WHERE workspace_id=$1 AND user_id=$2`, [B.wsId, A.users.owner.id])).toEqual([]);
  });

  it('signing out everywhere for A does not end B sessions; /me shows only the caller', async () => {
    const extra = await w.app.auth.service.signIn({ email: A.users.viewer.email, password: 'correct horse battery' });
    expect(extra.ok).toBe(true);
    expect((await w.call('POST', '/api/v1/auth/signout-all', A.users.viewer, {})).status).toBe(200);
    expect((await w.call('GET', '/api/v1/auth/me', A.users.viewer)).status).toBe(401);
    expect((await w.call('GET', '/api/v1/auth/me', B.users.viewer)).status).toBe(200);
    // restore A's viewer session for later tests
    const r = await w.app.auth.service.signIn({ email: A.users.viewer.email, password: 'correct horse battery' });
    if (!r.ok) throw new Error('signin');
    A.users.viewer = { ...A.users.viewer, token: r.token, csrf: r.session.csrfToken, h: { cookie: `gtm_session=${r.token}`, 'x-csrf-token': r.session.csrfToken } };
  });

  it('forgot-password answers identically for a user in another workspace and for nobody (no enumeration)', async () => {
    const a = await w.call('POST', '/api/v1/auth/forgot', null, { email: B.users.owner.email });
    const b = await w.call('POST', '/api/v1/auth/forgot', null, { email: 'nobody@iso.test' });
    expect([a.status, await text(a)]).toEqual([b.status, await text(b)]);
  });
});

describe('viewer role cannot write anywhere', () => {
  it('viewer session and viewer key get 403 on every mutating or admin-only workspace route in their own workspace', async () => {
    const before = await w.snapshot(A.wsId);
    const admin = (r: Route) => r.write || r.path.endsWith('/invitations') || r.path.endsWith('/api-keys') || r.path.endsWith('/audit-log') || r.path.endsWith('/assistant/incidents');
    for (const who of [A.users.viewer, { bearer: A.keys.viewer }] as const) {
      // switch only changes the caller's own session pointer (covered by the membership tests), so it is not a data write
      for (const r of WORKSPACE_ROUTES.filter((x) => x.path.includes(':ws/') && admin(x) && !x.path.endsWith('/switch'))) {
        const path = fill(r.path, A.wsId, A, { u: A.users.admin.id, inv: A.inviteId, key: A.keys.adminId });
        const res = await w.call(r.method, path, who, r.body);
        expect(res.status, `${r.method} ${r.path}`).toBe(403);
      }
    }
    // member cannot use the admin routes either
    for (const r of WORKSPACE_ROUTES.filter((x) => x.path.includes(':ws/') && admin(x) && !x.path.endsWith('/switch') && !x.member)) {
      const res = await w.call(r.method, fill(r.path, A.wsId, A, { u: A.users.admin.id, inv: A.inviteId, key: A.keys.adminId }), A.users.member, r.body);
      expect(res.status, `member ${r.method} ${r.path}`).toBe(403);
    }
    expect(await w.snapshot(A.wsId)).toBe(before);
    // viewers cannot see secrets: the webhook key is hidden and secret settings are masked
    const ws = await (await w.call('GET', WS(A.wsId), A.users.viewer)).json() as any;
    expect(ws.workspace.webhookKey).toBeUndefined();
    const set = await text(await w.call('GET', WS(A.wsId, '/settings'), A.users.viewer));
    expect(set).not.toContain(A.settingSecret);
    expect(set).not.toContain(A.leadsSecret);
  });

  it('a viewer can only leave themselves, not remove or demote others', async () => {
    expect((await w.call('DELETE', WS(A.wsId, `/members/${A.users.admin.id}`), A.users.viewer)).status).toBe(403);
    expect((await w.call('PATCH', WS(A.wsId, `/members/${A.users.viewer.id}`), A.users.viewer, { role: 'owner' })).status).toBe(403);
  });
});

describe('webhook keys are not interchangeable', () => {
  const sign = (secret: string, raw: string) => createHmac('sha256', secret).update(raw).digest('hex');
  const post = (key: string, hook: string, body: unknown, headers: Record<string, string> = {}) =>
    w.call('POST', `/webhooks/w/${key}/${hook}`, null, body, headers);

  it('a workspace secret only opens its own workspace hook', async () => {
    await bUntouched(async () => {
      for (const [key, secret] of [[B.webhookKey, A.leadsSecret], [B.webhookKey, 'adm'], [B.webhookKey, 'wrong']] as const) {
        const res = await post(key, 'leads', { name: 'X', email: 'x@example.com' }, { 'x-webhook-secret': secret });
        expect(res.status, `${key} ${secret}`).toBe(401);
      }
      // the bearer API key, session cookie and admin token are not webhook secrets
      for (const h of <Record<string, string>[]>[{ authorization: `Bearer ${A.keys.admin}` }, { cookie: A.users.owner.h.cookie! }, { 'x-admin-token': 'adm' }, { authorization: 'Bearer adm' }]) {
        expect((await post(B.webhookKey, 'leads', { name: 'X', email: 'x@example.com' }, h)).status).toBe(401);
      }
    });
    expect((await post(A.webhookKey, 'leads', { name: 'X', email: 'x@example.com' }, { 'x-webhook-secret': B.leadsSecret })).status).toBe(401);
  });

  it('a lead posted to A with B\'s identifiers lands in A only, and never reveals B\'s duplicate', async () => {
    await bUntouched(async () => {
      const res = await post(A.webhookKey, 'leads', { name: 'Imposter', email: B.leads[0]!.email, phone: B.leads[0]!.phone }, { 'x-webhook-secret': A.leadsSecret });
      expect(res.status).toBe(200);
      const body = await res.json() as any;
      expect(body.duplicate).toBe(false);
      expect(B.leads.map((l) => l.id)).not.toContain(body.lead_id);
      const row = (await w.app.db.query<any>(`SELECT workspace_id FROM leads WHERE id=$1`, [body.lead_id]))[0];
      expect(row.workspace_id).toBe(A.wsId);
    });
  });

  it('keys, ids, API keys and the legacy path do not select a workspace; an unknown key looks like any other', async () => {
    const unknown = await post('nope-nope-nope-nope', 'leads', {});
    const unknownBody = await text(unknown);
    expect(unknown.status).toBe(404);
    for (const k of [A.wsId, B.wsId, A.keys.admin, B.keys.viewer, 'default', A.webhookKey.toUpperCase(), A.webhookKey + 'x', ' ' + A.webhookKey]) {
      const r = await post(k, 'leads', { name: 'x', email: 'x@example.com' }, { 'x-webhook-secret': A.leadsSecret });
      expect(r.status, k).toBe(404);
      expect(await text(r)).toBe(unknownBody);
    }
    // the legacy /webhooks/leads path maps to workspace 'default' and A's secret does nothing there
    const legacy = await w.call('POST', '/webhooks/leads', null, { name: 'x', email: 'legacy@example.com' }, { 'x-webhook-secret': A.leadsSecret });
    expect([401, 503]).toContain(legacy.status);
    expect(await w.app.db.query(`SELECT 1 FROM leads WHERE email='legacy@example.com'`)).toEqual([]);
    // a webhook key is not a bearer credential, not a workspace id, and cannot be used on /api/v1
    expect((await w.call('GET', WS(A.wsId), { bearer: A.webhookKey })).status).toBe(401);
    expect((await w.call('GET', WS(A.webhookKey), A.users.owner)).status).toBe(404);
  });

  it('a rotated key stops working at once and the new key belongs to the same workspace only', async () => {
    const old = B.webhookKey;
    const rot = await (await w.call('POST', WS(B.wsId, '/webhook-key/rotate'), B.users.owner, {})).json() as any;
    B.webhookKey = rot.webhookKey;
    expect((await post(old, 'leads', { name: 'x', email: 'x@example.com' }, { 'x-webhook-secret': B.leadsSecret })).status).toBe(404);
    expect((await post(B.webhookKey, 'leads', { name: 'Late', email: 'late-b@example.com' }, { 'x-webhook-secret': B.leadsSecret })).status).toBe(200);
    // A cannot rotate B's key, and rotating A's does not touch B's
    const bKey = B.webhookKey;
    expect((await w.call('POST', WS(B.wsId, '/webhook-key/rotate'), A.users.owner, {})).status).toBe(404);
    expect((await w.call('POST', WS(B.wsId, '/webhook-key/rotate'), { bearer: A.keys.admin }, {})).status).toBe(404);
    await w.call('POST', WS(A.wsId, '/webhook-key/rotate'), A.users.owner, {}).then(async (r) => { A.webhookKey = ((await r.json()) as any).webhookKey; });
    expect((await post(bKey, 'leads', { name: 'Again', email: 'again-b@example.com' }, { 'x-webhook-secret': B.leadsSecret })).status).toBe(200);
    await w.app.settled();
  });

  it('a Cal.com booking sent to A for one of B\'s leads does not book it (Cal.com has no per-workspace secret yet: closed, no server fallback)', async () => {
    const payload = JSON.stringify({ triggerEvent: 'BOOKING_CREATED', payload: { attendees: [{ email: B.leads[0]!.email }], startTime: '2026-12-01T10:00:00Z', uid: 'u1' } });
    await bUntouched(async () => {
      for (const secret of [A.calcomSecret, B.calcomSecret, 'adm']) {
        const res = await realFetchRaw(`/webhooks/w/${A.webhookKey}/calcom`, payload, { 'x-cal-signature-256': sign(secret, payload) });
        expect(res.status).toBe(503);
      }
    });
    const lead = (await w.app.db.query<any>(`SELECT status FROM leads WHERE id=$1`, [B.leads[0]!.id]))[0];
    expect(lead.status).not.toBe('BOOKED');
  });

  async function realFetchRaw(path: string, raw: string, headers: Record<string, string>) {
    return fetch(w.base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: raw });
  }

  it('every other hook is closed (503) until the workspace sets its own secret; a server secret is never a fallback', async () => {
    for (const hook of ['whatsapp', 'email', 'emailingagents', 'voice']) {
      expect((await post(A.webhookKey, hook, {}, { 'x-webhook-secret': 'adm' })).status, hook).toBe(503);
    }
    expect((await post(A.webhookKey, 'nope', {})).status).toBe(404);
  });

  it('unit 7.1: voice profiles and calls of A are invisible to B, and a call outcome for A\'s attempt sent to B\'s webhook changes nothing', async () => {
    const store = new VoiceProfiles(w.app.db, KEY_HEX);
    await store.upsert(A.wsId, { name: 'A only voice', appId: 'app_a_secret_id', connectionId: 'conn_a_secret', agentPhoneNumber: '+918011110001' });
    await store.upsert(B.wsId, { name: 'B only voice', appId: 'app_b_secret_id', connectionId: 'conn_b_secret', agentPhoneNumber: '+918022220002' });
    expect((await store.list(A.wsId)).map((p) => p.name)).toEqual(['A only voice']);
    expect(await store.get(A.wsId, 'B only voice')).toBeNull();
    expect(await store.resolve(B.wsId, 'A only voice')).toBeNull();
    // the Integrations state of A never mentions B's profile (or any app / connection id)
    const st = await (await w.call('GET', WS(A.wsId, '/channels'), A.users.owner)).text();
    expect(st).toContain('A only voice');
    for (const n of ['B only voice', 'app_b_secret_id', 'app_a_secret_id', 'conn_a_secret', '+918022220002', '+918011110001']) expect(st, n).not.toContain(n);
    // an attempt of A, delivered to B's webhook with the right platform secret: ignored; A's attempt is untouched
    const ref = 'va_00112233445566aa';
    await w.app.db.query(`INSERT INTO voice_attempts (workspace_id, attempt_ref, kind, lead_id, profile_name, status) VALUES ($1,$2,'instant',$3,'A only voice','queued')`, [A.wsId, ref, A.leads[0]!.id]);
    const payload = { connectivity_status: 'connected', completion_status: 'completed', user_identifier: ref, interaction_transcript: [{ role: 'user', en_text: 'hello' }], duration: 30 };
    const hit = await w.call('POST', `/webhooks/w/${B.webhookKey}/sarvam?secret=iso-sarvam-secret`, null, payload);
    expect(hit.status).toBe(200);
    expect(((await hit.json()) as any).status).toBe('ignored');
    expect((await w.app.db.query<any>(`SELECT status FROM voice_attempts WHERE workspace_id=$1 AND attempt_ref=$2`, [A.wsId, ref]))[0].status).toBe('queued');
    expect((await w.call('POST', `/webhooks/w/${B.webhookKey}/sarvam?secret=wrong`, null, payload)).status).toBe(401);
    // the right key processes it, once
    expect(((await (await w.call('POST', `/webhooks/w/${A.webhookKey}/sarvam?secret=iso-sarvam-secret`, null, payload)).json()) as any).status).toBe('processed');
    expect(((await (await w.call('POST', `/webhooks/w/${A.webhookKey}/sarvam?secret=iso-sarvam-secret`, null, payload)).json()) as any).status).toBe('duplicate');
  });
});

describe('repo layer (GtmRepo)', () => {
  it('scopes on workspace_id', () => { expect(LEAD_SCOPE_COLUMN).toBe('workspace_id'); });

  it('A\'s repo can never read, list, search, count or write B\'s data', async () => {
    const repo = new GtmRepo(w.app.db, A.wsId);
    const bIds = B.leads.map((l) => l.id);
    await bUntouched(async () => {
      for (const id of bIds) {
        expect(await repo.getLead(id)).toBeNull();
        expect(await repo.leadEvents(id)).toEqual([]);
        expect(await repo.policyBlocks(id)).toEqual([]);
        expect(await repo.hasPendingWake(id)).toBe(false);
        expect(await repo.deferredFor(id)).toEqual([]);
        expect(await repo.openHandoffFor(id)).toBeNull();
        expect(await repo.hasPendingApprovalFor(id, 'email')).toBe(false);
      }
      expect(await repo.getApproval(B.approvalId)).toBeNull();
      // list / search / filter / count
      const all = await repo.listLeads({ limit: 100 });
      const aCount = await dbCount('leads', A.wsId), bCount = await dbCount('leads', B.wsId);
      expect(all.total).toBe(aCount);
      expect(JSON.stringify(all)).not.toContain(B.marker);
      for (const q of [B.marker, B.leads[0]!.email, B.leads[0]!.phone, 'lead1-b', 'Co MARK-B', '%', '_']) {
        const r = await repo.listLeads({ q });
        expect(JSON.stringify(r), q).not.toContain(B.marker);
        expect(await Promise.all(r.leads.map((l) => leadWs(l.id)))).toEqual(r.leads.map(() => A.wsId));
      }
      expect((await repo.listLeads({ ids: bIds })).total).toBe(0);
      expect((await repo.listLeads({ ids: [...bIds, A.leads[0]!.id] })).total).toBe(1);
      for (const status of ['NEW', 'ACTIVE', 'BOOKED', 'DNC', 'COMPLETED']) {
        const r = await repo.listLeads({ status });
        expect(await Promise.all(r.leads.map((l) => leadWs(l.id)))).toEqual(r.leads.map(() => A.wsId));
      }
      const p = await repo.pipeline();
      expect(p.total).toBe(aCount);
      const pb = await new GtmRepo(w.app.db, B.wsId).pipeline();
      expect(pb.total).toBe(bCount);
      expect(p.pendingApprovals).toBe(Number((await w.app.db.query<any>(`SELECT count(*)::int AS n FROM approvals WHERE workspace_id=$1 AND status='pending'`, [A.wsId]))[0].n));
      expect(p.openHandoffs).toBe(await dbCount('handoffs', A.wsId) - 0 === 0 ? 0 : Number((await w.app.db.query<any>(`SELECT count(*)::int AS n FROM handoffs WHERE workspace_id=$1 AND status='open'`, [A.wsId]))[0].n));
      expect(JSON.stringify(await repo.listApprovals('pending'))).not.toContain(B.marker);
      expect((await repo.listApprovals('pending')).map((x) => x.id)).not.toContain(B.approvalId);
      expect(JSON.stringify(await repo.openHandoffs())).not.toContain(B.marker);
      expect(JSON.stringify(await repo.interestedLeads())).not.toContain(B.marker);
      expect(JSON.stringify(await repo.leadsReadyToStart(undefined, 100))).not.toContain(B.marker);
      expect(await repo.leadsReadyToStart(bIds, 100)).toEqual([]);
      const ex = await repo.existingIdentifiers(B.leads.slice(1).map((l) => l.email), B.leads.slice(1).map((l) => l.phone));
      expect([...ex.emails, ...ex.phones]).toEqual([]);
      expect([...(await repo.suppressedIdentifiers([B.suppressed, A.suppressed]))]).toEqual([A.suppressed]);
      // writes
      await expect(repo.insertApproval({ id: B.leads[0]!.id } as any, { type: 'send', channel: 'email' } as any, { body: 'x' })).rejects.toThrow(/not in this workspace/);
      const bEngine = (await w.app.runtime.get(B.wsId)).engine;
      await expect(repo.createLead(bEngine, { name: 'x', email: 'x@example.com', consent: 'cold', attrs: {} })).rejects.toThrow(/another workspace/);
    });
    // a lead the repo creates for A carries A's workspace_id
    const aEngine = (await w.app.runtime.get(A.wsId)).engine;
    const lead = await repo.createLead(aEngine, { name: 'Repo Lead', email: 'repo-lead@example.com', consent: 'cold', attrs: {} });
    const row = (await w.app.db.query<any>(`SELECT workspace_id, tenant_id FROM leads WHERE id=$1`, [lead.id]))[0];
    expect(row).toEqual({ workspace_id: A.wsId, tenant_id: A.wsId });
    const id = await repo.insertApproval(lead, { type: 'send', channel: 'email' } as any, { body: 'hi' });
    expect((await w.app.db.query<any>(`SELECT workspace_id FROM approvals WHERE id=$1`, [id]))[0].workspace_id).toBe(A.wsId);
    expect(await new GtmRepo(w.app.db, B.wsId).getApproval(id)).toBeNull();
    expect(await new GtmRepo(w.app.db, B.wsId).getLead(lead.id)).toBeNull();
    expect(() => new GtmRepo(w.app.db, '')).toThrow();
  });
});

describe('engine layer', () => {
  it('A\'s engine cannot read or mutate B\'s leads, approvals, handoffs, wakeups, bookings or suppression by id', async () => {
    const a = (await w.app.runtime.get(A.wsId)).engine;
    const b0 = B.leads[0]!, b1 = B.leads[1]!, b2 = B.leads[2]!;
    await bUntouched(async () => {
      expect(await a.getLead(b0.id)).toBeNull();
      // (an earlier test posted a lead with B's identifiers into A: finding THAT lead is correct, finding B's is not)
      for (const found of [await a.findLead({ email: b0.email }), await a.findLead({ phone: b0.phone })]) if (found) expect(await leadWs(found.id)).toBe(A.wsId);
      expect(await a.getOpenHandoff(b1.id)).toBeNull();
      expect(await a.hasOpenHandoff(b1.id)).toBe(false);
      expect(await a.getDeferredAck(b0.id)).toBeNull();
      expect(await a.approve(B.approvalId)).toBe(false);
      expect(await a.reject(B.approvalId)).toBe(false);
      await a.markDnc(b0.id, 'attack');
      await a.markBooked(b0.id, '2026-12-01T10:00:00Z', 'attack');
      await a.cancelWakeups(b0.id);
      expect((await a.resolveHandoff(b1.id, 'resolved' as any, 'attack')).ok).toBe(false);
      await a.openHandoff(b0.id, 'attack');
      await a.handleInbound({ leadId: b0.id, channel: 'email', text: 'STOP' }).catch(() => undefined);
      await a.handleInbound({ email: b0.email, channel: 'email', text: 'STOP' }).catch(() => undefined);
      await a.handleInbound({ phone: b0.phone, channel: 'whatsapp', text: 'STOP' }).catch(() => undefined);
      await a.humanReply(b0.id, 'email', { subject: 's', body: 'attack' }).catch(() => undefined);
      await expect(a.log(b0.id, 'note', null, 'system', { text: 'attack' })).rejects.toThrow(); // composite FK
      await expect(a.scheduleWake(b0.id, new Date(), 'attack')).rejects.toThrow();
      await a.runDueWakeups();
      await a.runDueDeferredSends();
      void b2;
    });
    // each workspace's suppression is its own
    const bEng = (await w.app.runtime.get(B.wsId)).engine;
    const sup = async (e: typeof a, ws: string, id: string) => (await w.app.db.query(`SELECT 1 FROM suppression WHERE workspace_id=$1 AND identifier=$2`, [ws, id])).length;
    expect(await sup(a, A.wsId, B.suppressed)).toBe(0);
    expect(await sup(bEng, B.wsId, B.suppressed)).toBe(1);
    // a B opt-out address does not make A's identical address dead on arrival
    const l = await a.createLead({ name: 'Same Address', email: B.suppressed, consent: 'cold' });
    expect(l.status).not.toBe('COMPLETED');
  });

  it('the scheduler tick runs each workspace against its own rows only', async () => {
    const before = await w.snapshot(B.wsId);
    const bEng = (await w.app.runtime.get(B.wsId)).engine;
    await w.app.runtime.setPaused(B.wsId, true);
    const paused = await w.snapshot(B.wsId);
    expect(paused).not.toBe(before); // (only the paused flag differs)
    const ran = (await w.app.runtime.tick()).ran;
    await w.app.settled();
    expect(ran).not.toContain(B.wsId);
    expect(await w.snapshot(B.wsId)).toBe(paused); // paused B was skipped entirely while A ran
    await w.app.runtime.setPaused(B.wsId, false);
    void bEng;
    // every event row belongs to the workspace of the lead it points at (the composite FK holds)
    const bad = await w.app.db.query(`SELECT 1 FROM events e JOIN leads l ON l.id = e.lead_id WHERE e.workspace_id <> l.workspace_id`);
    expect(bad).toEqual([]);
    expect(w.app.runtime.get('default').then((r) => r.engine)).resolves.not.toBe(bEng);
  });

  it('the database rejects a child row that points at another workspace\'s lead', async () => {
    for (const [table, cols, vals] of [
      ['events', 'workspace_id, lead_id, kind, direction, payload', `$1,$2,'note','system','{}'::jsonb`],
      ['approvals', 'workspace_id, lead_id, action', `$1,$2,'{}'::jsonb`],
      ['wakeups', 'workspace_id, lead_id, run_at, reason', `$1,$2,now(),'x'`],
      ['handoffs', 'workspace_id, lead_id, reason', `$1,$2,'x'`],
      ['bookings', 'workspace_id, lead_id, source', `$1,$2,'x'`],
    ] as const) {
      await expect(w.app.db.query(`INSERT INTO ${table} (${cols}) VALUES (${vals})`, [A.wsId, B.leads[0]!.id]), table).rejects.toThrow();
    }
  });

  it('a ScopedDb refuses unscoped tenant queries and re-scoping', async () => {
    const s = scoped(w.app.db, A.wsId);
    for (const t of TENANT_TABLES) await expect(s.query(`SELECT * FROM ${t}`), t).rejects.toThrow(/unscoped/);
    await expect(s.query('SELECT * FROM leads WHERE workspace_id = $WS')).resolves.toHaveLength(await countLeads(A.wsId));
    expect(() => scoped(s, B.wsId)).toThrow(/re-scope/);
    expect((await s.query('SELECT id FROM leads WHERE workspace_id = $WS')).map((r: any) => r.id)).not.toContain(B.leads[0]!.id);
  });
  const countLeads = async (ws: string) => Number((await w.app.db.query<any>(`SELECT count(*)::int AS n FROM leads WHERE workspace_id=$1`, [ws]))[0].n);
});

describe('settings layer', () => {
  const warn = () => undefined;

  it('stores, configs and views are per workspace; B\'s secrets never appear for A', async () => {
    const sa = new SettingsStore(w.app.db, KEY_HEX, warn, A.wsId);
    const sb = new SettingsStore(w.app.db, KEY_HEX, warn, B.wsId);
    expect((await sa.loadAll()).get('WHATSAPP_TOKEN')!.value).toBe(A.settingSecret);
    expect((await sb.loadAll()).get('WHATSAPP_TOKEN')!.value).toBe(B.settingSecret);
    expect((await sa.latestPlaybook())!.text).toBe(`playbook ${A.marker}`);
    expect((await sb.latestPlaybook())!.text).toBe(`playbook ${B.marker}`);
    const ca = await Config.create(w.app.db, { SETTINGS_ENCRYPTION_KEY: KEY_HEX }, warn, A.wsId);
    expect(JSON.stringify(ca.env)).not.toContain(B.settingSecret);
    expect(JSON.stringify(ca.snapshot())).not.toContain(B.settingSecret);
    expect(ca.playbook()).not.toContain(B.marker);
    // A changing or clearing a key does not touch B
    await bUntouched(async () => {
      await sa.set('WHATSAPP_TOKEN', 'a-new-token');
      await sa.clear('LEADS_WEBHOOK_SECRET');
      await sa.savePlaybook('A v2');
    });
    await sa.set('WHATSAPP_TOKEN', A.settingSecret);
    await sa.set('LEADS_WEBHOOK_SECRET', A.leadsSecret);
    app_invalidate();
    // channel adapters are not shared between workspaces
    const chA = await w.app.channels.forWorkspace(A.wsId), chB = await w.app.channels.forWorkspace(B.wsId);
    expect(chA).not.toBe(chB);
    expect(chA.adapters.email).not.toBe(chB.adapters.email);
    expect(JSON.stringify(chA.config.effectiveEnv())).not.toContain(B.settingSecret);
    expect(JSON.stringify(chB.config.effectiveEnv())).not.toContain(A.settingSecret);
  });
  const app_invalidate = () => { w.app.channels.invalidate(A.wsId); };

  it('the settings routes mask secrets and one workspace cannot read or write another\'s', async () => {
    for (const who of [A.users.owner, A.users.viewer, { bearer: A.keys.admin }] as const) {
      const body = await text(await w.call('GET', WS(A.wsId, '/settings'), who));
      expect(body).not.toContain(A.settingSecret); // masked even for A
      noB(body);
    }
    await bUntouched(async () => {
      const put = await w.call('PUT', WS(B.wsId, '/settings'), A.users.owner, { values: { WHATSAPP_TOKEN: 'stolen' } });
      expect(put.status).toBe(404);
      expect((await w.call('PUT', WS(B.wsId, '/settings'), { bearer: A.keys.admin }, { values: { WHATSAPP_TOKEN: 'stolen' } })).status).toBe(404);
      expect((await w.call('PUT', WS(B.wsId, '/settings'), A.users.owner, { clear: ['WHATSAPP_TOKEN'] })).status).toBe(404);
    });
    // A writing its own setting does not appear in B's
    expect((await w.call('PUT', WS(A.wsId, '/settings'), A.users.owner, { values: { WHATSAPP_PHONE_NUMBER_ID: '4242' } })).status).toBe(200);
    const bView = await text(await w.call('GET', WS(B.wsId, '/settings'), B.users.owner));
    expect(bView).not.toContain('4242');
    // the default workspace's settings are not reachable through a workspace route
    expect((await w.call('GET', WS('default', '/settings'), A.users.owner)).status).toBe(404);
    expect((await w.call('PUT', WS('default', '/settings'), A.users.owner, { values: { COMPANY_NAME: 'x' } })).status).toBe(404);
  });

  it('the legacy /admin surface is the default workspace only: it never shows A or B', async () => {
    for (const p of ['/admin/leads', '/admin/approvals', '/admin/report', '/admin/handoffs']) {
      const res = await w.call('GET', p, null, undefined, { authorization: 'Bearer adm' });
      if (res.status !== 200) continue;
      const body = await text(res);
      noA(body); noB(body);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Static scan: tenant tables must only be queried through a ScopedDb ($WS) outside this allow-list.
// ---------------------------------------------------------------------------------------------------------------------
/**
 * Files that may mention a tenant table WITHOUT `$WS`. Each must instead name `workspace_id` explicitly in every such
 * statement (checked below) and has a reason to hold a raw Db:
 */
const RAW_ALLOW: Record<string, string> = {
  'src/assistant/repo.ts': 'GtmRepo takes a raw Db plus a workspaceId and filters every statement on workspace_id (verified by the repo tests above)',
  'src/assistant/evals/harness.ts': 'eval harness (tests only, never imported by the server): read-only state checks through a raw query, every statement filters on workspace_id',
  'src/assistant/evals/cases.ts': 'eval cases (tests only, never imported by the server): read-only assertions through a raw query, every statement filters on workspace_id',
  'src/assistant/evals/bar/world.ts': 'Nimbus bar world (tests and eval:live only, never imported by the server): reads of one fresh business through a raw query, every statement filters on workspace_id',
  'src/assistant/evals/bar/scenarios.ts': 'Nimbus bar scenarios (tests only): read-only assertions about the scenario\'s own business, every statement filters on workspace_id',
  'src/assistant/evals/bar/live-scenarios.ts': 'Nimbus live scenarios (eval:live only): read-only assertions about the scenario\'s own business, every statement filters on workspace_id',
  'src/assistant/evals/bar/dsl.ts': 'Nimbus bar checks (tests only): one count of sent messages for the scenario\'s own business, filtered on workspace_id',
  'src/assistant/evals/live.ts': 'eval:live runner: reads the usage of the scenario\'s own business, filtered on workspace_id',
  'src/agents/preflight.ts': 'preflight (unit 6.11): seeds and reads a throwaway in-memory shadow database that holds one workspace; every statement names workspace_id',
  'src/assistant/evals/bar/scenarios-v2.ts': 'Nimbus bar v2 scenarios (tests only): read-only assertions about the scenario\'s own business, every statement filters on workspace_id',
  'src/assistant/grounding.ts': 'claim grounding (unit 6.11): read-only facts about one workspace for checking the assistant\'s words, every statement filters on workspace_id',
  'src/agents/summary-refresher.ts': 'agent summary refresher (unit 8.2): platform job that reads the dirty queue and the agent ids across workspaces, then works in one scoped workspace at a time; every statement names workspace_id',
  'src/runtime/workspaces.ts': 'platform scheduler discovery: finds which workspaces have wakeups; joins on workspaces, reads ids only',
  'src/cli/stale-report.ts': 'operator-only read-only CLI report (unit 9.1): lists stale pending approvals and open jobs with workspace_id',
  'src/cli/traces-report.ts': 'operator-only read-only CLI report (unit 9.3): reads nimbus_turn_traces across or per workspace with workspace_id',
};
/**
 * Files that build a WHERE clause dynamically and interpolate it (`... FROM leads l ${where}`): the literal itself has no
 * `$WS`, the fragment that does is built in the same file. The proof required is that the file defines that fragment.
 * The behaviour is verified by the route/engine/repo tests above; this only stops a new dynamic query from appearing elsewhere.
 */
const DYNAMIC_OK: Record<string, { proof: RegExp; reason: string }> = {
  'src/agents/analyst.ts': { proof: /l\.workspace_id\s*=\s*\$WS|workspace_id\s*=\s*\$WS/, reason: 'analyst tools build their filter list from a base condition workspace_id=$WS' },
  'src/ops/analytics.ts': { proof: /'workspace_id=\$WS'|workspace_id=\$WS/, reason: 'report builders prepend workspace_id=$WS (wsWhere / EV)' },
  'src/ops/ui-api.ts': { proof: /\['l\.workspace_id=\$WS'\]/, reason: 'lead list starts its condition list with l.workspace_id=$WS' },
  'src/assistant/repo.ts': { proof: /const where: string\[\] = \[`l\.\$\{this\.S\} = \$1`\]/, reason: 'GtmRepo.listLeads starts its condition list with the workspace column' },
};
const SQL_TENANT = new RegExp(`\\b(?:from|join|into|update)\\s+(?:only\\s+)?(?:public\\.)?(?:${TENANT_TABLES.join('|')})\\b`, 'i');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) out.push(...walk(p)); else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
function sqlLiterals(src: string): string[] {
  const lits: string[] = [];
  for (const m of stripComments(src).matchAll(/`((?:\\.|[^`\\])*)`|'((?:\\.|[^'\\\n])*)'|"((?:\\.|[^"\\\n])*)"/g)) {
    const t = m[1] ?? m[2] ?? m[3] ?? '';
    if (/\b(select|insert|update|delete)\b/i.test(t) && SQL_TENANT.test(t)) lits.push(t);
  }
  return lits;
}

describe('static scan: no raw tenant-table queries outside the allow-list', () => {
  const files = walk('src').map((f) => relative('.', f));

  it('every SQL statement on a tenant table in src carries $WS, unless the file is allow-listed (and then names workspace_id)', () => {
    const bad: string[] = [];
    let scanned = 0;
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      const lits = sqlLiterals(src);
      scanned += lits.length;
      for (const sql of lits) {
        if (/\$WS\b/.test(sql)) continue;
        if (sql.includes('${') && DYNAMIC_OK[f]?.proof.test(src)) continue;
        if (RAW_ALLOW[f]) { if (!/workspace_id|\$\{this\.S\}|\$\{S\}/.test(sql)) bad.push(`${f}: allow-listed file has a statement without workspace_id: ${sql.replace(/\s+/g, ' ').slice(0, 100)}`); continue; }
        bad.push(`${f}: ${sql.replace(/\s+/g, ' ').slice(0, 120)}`);
      }
    }
    expect(scanned).toBeGreaterThan(50); // the scanner really sees the code base
    expect(bad, `tenant-table SQL without $WS outside the allow-list:\n${bad.join('\n')}`).toEqual([]);
  });

  it('the allow-list only names files that exist and still contain tenant SQL (no stale or padded entries)', () => {
    for (const f of Object.keys(RAW_ALLOW)) {
      expect(files, `${f} no longer exists`).toContain(f);
      expect(sqlLiterals(readFileSync(f, 'utf8')).length, `${f} has no tenant SQL any more: drop it from RAW_ALLOW`).toBeGreaterThan(0);
    }
  });

  it('nothing outside the platform layer opens the unscoped handle through .raw', () => {
    const RAW_USERS = new Set(['src/tenancy/scope.ts']);
    const bad = files.filter((f) => !RAW_USERS.has(f) && /\.raw\b\s*\.query|\.raw\b\s*,|\(\s*\w+\.raw\s*\)/.test(stripComments(readFileSync(f, 'utf8'))));
    expect(bad).toEqual([]);
  });

  it('the scanner itself detects a violation (self-test)', () => {
    expect(sqlLiterals("db.query(`SELECT * FROM leads WHERE id = $1`)")).toHaveLength(1);
    expect(sqlLiterals("db.query('UPDATE approvals SET status = 1')")).toHaveLength(1);
    expect(sqlLiterals('sdb.query(`SELECT * FROM leads WHERE workspace_id = $WS`)').every((s) => /\$WS/.test(s))).toBe(true);
    expect(sqlLiterals("db.query('SELECT 1 FROM workspaces')")).toHaveLength(0);
  });
});
