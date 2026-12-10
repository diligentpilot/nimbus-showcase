import { expect, vi } from 'vitest';
import { buildApp, type App } from '../src/server.js';
import { SettingsStore } from '../src/settings/store.js';
import { TENANT_TABLES } from '../src/tenancy/scope.js';
import { recordAck, setSendingMode } from '../src/sending.js';

export const PW = 'correct horse battery';
export const KEY_HEX = 'ef'.repeat(32);
export const realFetch = globalThis.fetch;
const NOW = Date.parse('2026-11-02T05:00:00Z'); // Mon 10:30 IST, inside contact hours
const quiet = () => undefined;

export type U = { email: string; id: string; h: Record<string, string>; token: string; csrf: string };
export type Role = 'owner' | 'admin' | 'member' | 'viewer';
export interface Tenant {
  tag: string; wsId: string; webhookKey: string; leadsSecret: string; calcomSecret: string;
  users: Record<Role, U>;
  keys: { admin: string; viewer: string; adminId: string; viewerId: string };
  leads: { id: string; email: string; phone: string }[];
  approvalId: number; handoffId: number; memoryId: string; agentId: string; inviteId: string; inviteToken: string; pendingEmail: string;
  suppressed: string; marker: string; settingSecret: string;
}
export interface World {
  app: App; base: string; A: Tenant; B: Tenant;
  call: (method: string, path: string, who: U | { bearer: string } | { h: Record<string, string> } | null, body?: unknown, extra?: Record<string, string>) => Promise<Response>;
  /** Everything stored for one workspace in every tenant table, serialised: used to prove "nothing changed". */
  snapshot: (ws: string) => Promise<string>;
  close: () => Promise<void>;
  /** Moves the app's clock (default Mon 2026-11-02 10:30 IST). */
  setNow: (ms: number) => void;
  nowMs: () => number;
}

/**
 * `sending`: the sending mode every fixture business starts in. Default 'guarded' (unit 6.10): the older suites assert the guarded rules
 * (holds, consent questions), so they keep their meaning; new free-mode suites pass 'free', which also records the one-time acknowledgement
 * unless `ack: false`.
 */
export async function buildWorld(extra: { env?: Record<string, string>; app?: Parameters<typeof buildApp>[1]; sending?: 'free' | 'guarded'; ack?: boolean } = {}): Promise<World> {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(quiet);
  let nowMs = NOW;
  const app = await buildApp(
    { DATABASE_PATH: 'memory', ADMIN_TOKEN: 'adm', PLAYBOOK_PATH: '/nonexistent/pb.md', PUBLIC_URL: 'http://127.0.0.1', SETTINGS_ENCRYPTION_KEY: KEY_HEX, ...extra.env },
    { ...extra.app, now: () => new Date(nowMs), fetch: extra.app?.fetch ?? ((async () => { throw new Error('no network in tests'); }) as typeof fetch) },
  );
  const base = `http://127.0.0.1:${await app.listen(0)}`;
  const call: World['call'] = (method, p, who, body, extra = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...extra };
    if (who && 'bearer' in who) headers.authorization = `Bearer ${who.bearer}`; else if (who) Object.assign(headers, who.h);
    return realFetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  };
  const j = async (r: Response) => (await r.json()) as any;

  async function user(email: string): Promise<U> {
    await app.auth.service.signUp({ email, password: PW, name: email.split('@')[0]! });
    await app.auth.service.settled();
    const t = new URL(app.auth.dryMailer.last(email, 'verify_email')!.link!).searchParams.get('token')!;
    expect((await app.auth.service.verifyEmail(t)).ok).toBe(true);
    const r = await app.auth.service.signIn({ email, password: PW });
    if (!r.ok) throw new Error('signin ' + r.reason);
    return { email, id: r.session.user.id, token: r.token, csrf: r.session.csrfToken, h: { cookie: `gtm_session=${r.token}`, 'x-csrf-token': r.session.csrfToken } };
  }

  async function tenant(tag: string): Promise<Tenant> {
    const owner = await user(`owner-${tag}@iso.test`);
    const wr = await j(await call('POST', '/api/v1/workspaces', owner, { name: `Tenant ${tag.toUpperCase()}` })); if (!wr.workspace) throw new Error('workspace create: ' + JSON.stringify(wr));
    const ws = wr.workspace;
    const users: Partial<Record<Role, U>> = { owner };
    for (const role of ['admin', 'member', 'viewer'] as const) {
      const u = await user(`${role}-${tag}@iso.test`);
      expect((await call('POST', `/api/v1/workspaces/${ws.id}/invitations`, owner, { email: u.email, role })).status).toBe(201);
      const tok = new URL(app.auth.dryMailer.last(u.email, 'invite')!.link!).searchParams.get('token')!;
      expect((await call('POST', '/api/v1/auth/accept-invite', u, { token: tok })).status).toBe(200);
      users[role] = u;
    }
    const mkKey = async (role: 'admin' | 'viewer') => {
      const r = await j(await call('POST', `/api/v1/workspaces/${ws.id}/api-keys`, owner, { name: `${role}-key`, role }));
      return { key: r.key as string, id: r.apiKey.id as string };
    };
    const ak = await mkKey('admin'), vk = await mkKey('viewer');
    // a pending (unaccepted) invitation whose id and token B-side attackers might guess
    const pendingEmail = `pending-${tag}@iso.test`;
    const inv = await j(await call('POST', `/api/v1/workspaces/${ws.id}/invitations`, owner, { email: pendingEmail, role: 'member' }));
    const inviteToken = new URL(app.auth.dryMailer.last(pendingEmail, 'invite')!.link!).searchParams.get('token')!;

    const marker = `MARK-${tag.toUpperCase()}-${Math.random().toString(36).slice(2, 8)}`;
    const leadsSecret = `leads-secret-${tag}`, calcomSecret = `calcom-secret-${tag}`, settingSecret = `wa-token-${marker}`;
    const st = new SettingsStore(app.db, KEY_HEX, quiet, ws.id);
    await st.set('LEADS_WEBHOOK_SECRET', leadsSecret);
    await st.set('WHATSAPP_TOKEN', settingSecret);
    await st.set('APPROVAL_MODE', 'all');
    await st.savePlaybook(`playbook ${marker}`);
    app.channels.invalidate(ws.id);

    const eng = (await app.runtime.get(ws.id)).engine;
    const leads: Tenant['leads'] = [];
    for (let i = 1; i <= 3; i++) {
      const email = `lead${i}-${tag}@example.com`, phone = `+91987654${tag === 'a' ? '1' : '2'}00${i}`;
      const l = await eng.createLead({ name: `Lead ${i} ${marker}`, company: `Co ${marker}`, email, phone, consent: 'existing_contact', attrs: { note: marker } });
      leads.push({ id: l.id, email, phone });
      await eng.log(l.id, 'note', 'email', 'system', { text: `timeline ${marker}` });
    }
    const suppressed = `optout-${tag}@example.com`;
    await eng.suppress(suppressed, 'email', `stop ${marker}`);
    const ap = await app.db.query<any>(
      `INSERT INTO approvals (workspace_id, lead_id, action, draft) VALUES ($1,$2,$3::jsonb,$4::jsonb) RETURNING id`,
      [ws.id, leads[0]!.id, JSON.stringify({ type: 'send', channel: 'email' }), JSON.stringify({ subject: marker, body: marker })]);
    await app.db.query(
      `INSERT INTO deferred_sends (workspace_id, lead_id, channel, action, draft, run_at, reason) VALUES ($1,$2,'email',$3::jsonb,$4::jsonb, now() + interval '1 day', $5)`,
      [ws.id, leads[0]!.id, JSON.stringify({ type: 'send', channel: 'email' }), JSON.stringify({ body: marker }), marker]);
    const ho = await eng.openHandoff(leads[1]!.id, `needs human ${marker}`, marker);
    await eng.markBooked(leads[2]!.id, '2026-11-10T10:00:00Z', `cal ${marker}`);
    await app.db.query(`INSERT INTO research_cache (workspace_id, domain, brief) VALUES ($1,$2,$3::jsonb)`, [ws.id, `${tag}.example.com`, JSON.stringify({ marker })]);

    await setSendingMode(app.db, ws.id, extra.sending ?? 'guarded');
    (await app.runtime.get(ws.id)).engine.invalidateSending(); // the engine caches the mode for a few seconds
    if ((extra.sending ?? 'guarded') === 'free' && extra.ack !== false) await recordAck(app.db, ws.id, { userId: owner.id, role: 'owner', at: new Date(NOW) });
    const mem = await j(await call('POST', `/api/v1/workspaces/${ws.id}/memory`, owner, { text: `remember ${marker}`, kind: 'fact' }));
    expect(mem.item?.id, 'memory seed').toBeTruthy();

    const ag = await j(await call('POST', `/api/v1/workspaces/${ws.id}/agents`, owner, { name: `Agent ${marker}`, template: 'lead_outreach', goal: `goal ${marker}`, steps: [`Send a WhatsApp intro ${marker}`, 'If no reply in 2 days, send an email'] }));
    expect(ag.agent?.id, 'agent seed').toBeTruthy();
    // one enrolled person (inserted directly: the runner is not ticked in these fixtures)
    await app.db.query(`INSERT INTO agent_enrollments (workspace_id, agent_id, lead_id, current_step, state, next_run_at) VALUES ($1,$2,$3,0,'active', now() + interval '1 day')`, [ws.id, ag.agent.id, leads[0]!.id]);
    await app.db.query(`UPDATE leads SET attrs = attrs || jsonb_build_object('agent_id', $3::text, 'agent_name', $4::text) WHERE workspace_id=$1 AND id=$2`, [ws.id, leads[0]!.id, ag.agent.id, `Agent ${marker}`]);

    return {
      tag, wsId: ws.id, webhookKey: ws.webhookKey, leadsSecret, calcomSecret, users: users as Tenant['users'],
      keys: { admin: ak.key, viewer: vk.key, adminId: ak.id, viewerId: vk.id },
      leads, approvalId: Number(ap[0].id), handoffId: Number(ho.id), memoryId: mem.item.id as string, agentId: ag.agent.id as string, inviteId: inv.invitation.id, inviteToken, pendingEmail, suppressed, marker, settingSecret,
    };
  }

  const A = await tenant('a');
  const B = await tenant('b');
  await app.settled();

  const snapshot = async (ws: string) => {
    const out: Record<string, unknown> = {};
    for (const t of TENANT_TABLES) out[t] = await app.db.query(`SELECT * FROM ${t} WHERE workspace_id = $1 ORDER BY 1, 2`, [ws]);
    for (const t of ['memberships', 'invitations', 'api_keys', 'audit_log']) {
      out[t] = (await app.db.query<any>(`SELECT * FROM ${t} WHERE workspace_id = $1 ORDER BY 1, 2`, [ws])).map((r: any) => ({ ...r, last_used_at: undefined }));
    }
    out.workspace = await app.db.query(`SELECT id, name, slug, webhook_key, status, paused FROM workspaces WHERE id = $1`, [ws]);
    return JSON.stringify(out);
  };

  return { app, base, A, B, call, snapshot, close: async () => { await app.close(); vi.restoreAllMocks(); }, setNow: (ms: number) => { nowMs = ms; }, nowMs: () => nowMs };
}
