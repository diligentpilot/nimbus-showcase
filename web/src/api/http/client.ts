import type { ApiClient, ContactQuery } from '../client';
import type { Agent, ChannelKind, ChannelsState, Contact, ContactEnrichment, EnrichContactResult, EnrichmentPreview, EnrichmentRunBatchResult, EnrichmentState, ImportResult, InboxThread, Member, Session, Workspace, WorkspaceSettings } from '../types';
import type { ChatThread, OwnerJob } from '../chat-types';
import { createMockClient } from '../mock/client';
import { decideApproval, mapPending, mapThread, streamAssistant, type ThreadResponse } from './assistant';
import { ApiError, NotAvailableError, errorFromResponse } from './errors';
import { createTransport, type TransportOptions } from './transport';

export interface HttpClientOptions extends TransportOptions {
  /** WhatsApp "confirm" polls the pairing endpoint until connected. Defaults: every 1500 ms, 8 tries. */
  pollIntervalMs?: number;
  pollAttempts?: number;
  /** Where the business name typed at sign-up waits until the first sign-in (a workspace is created then). Defaults to sessionStorage. */
  pendingStore?: { get(): string | null; set(v: string | null): void };
}

interface MeWorkspace { id: string; name: string; slug?: string; status: string; createdAt?: string; role: string }
interface Me { user: { id: string; name: string | null; email: string }; workspaces: MeWorkspace[]; activeWorkspaceId: string | null; csrfToken: string }

const PENDING_KEY = 'gtm.pendingWorkspaceName';
const defaultPending = {
  get: () => { try { return sessionStorage.getItem(PENDING_KEY); } catch { return null; } },
  set: (v: string | null) => { try { if (v) sessionStorage.setItem(PENDING_KEY, v); else sessionStorage.removeItem(PENDING_KEY); } catch { /* storage unavailable */ } },
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
/** Drop undefined and empty-string fields so optional inputs are not sent as blanks. */
const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ''));

export const toWorkspace = (w: MeWorkspace): Workspace => ({ id: w.id, name: w.name, city: cap(w.role), plan: w.status === 'active' ? 'Active' : cap(w.status), business: w.name });
const ROLES = new Set(['owner', 'admin', 'member', 'viewer']);
const toSession = (me: Me): Session => {
  const role = me.workspaces.find((x) => x.id === me.activeWorkspaceId)?.role;
  return { user: { id: me.user.id, name: me.user.name || me.user.email.split('@')[0]!, email: me.user.email }, workspaceId: me.activeWorkspaceId ?? '', ...(role && ROLES.has(role) ? { role: role as Session['role'] } : {}) };
};

/**
 * Real ApiClient over /api/v1 (cookie session + CSRF). Select it with VITE_API_MODE=real (see provider.tsx).
 * Gaps (invites by token, settings update) throw NotAvailableError: see web/README.md.
 */
export function createHttpClient(opts: HttpClientOptions = {}): ApiClient {
  const http = createTransport(opts);
  const pending = opts.pendingStore ?? defaultPending;
  const pollEvery = opts.pollIntervalMs ?? 1500;
  const pollTries = opts.pollAttempts ?? 8;
  const subs = new Set<() => void>();
  const notify = () => subs.forEach((s) => s());
  let wsId = '';
  let loaded: Me | null = null;
  const offline = createMockClient({ persist: false, latencyMs: 0 });

  // One /auth/me at a time (every query that needs the workspace id used to fire its own), and once the server has said 401 (or the
  // person signed out) later callers fail fast until session.current() or a sign-in asks again. That keeps sign-out to a single /auth/me.
  let meInFlight: Promise<Me> | null = null;
  let signedOut = false;
  const loadMe = (): Promise<Me> => {
    meInFlight ??= http.get<Me>('/auth/me').finally(() => { meInFlight = null; });
    return meInFlight;
  };
  const apply = (me: Me): Session => {
    signedOut = false;
    http.setCsrf(me.csrfToken);
    loaded = me;
    const prev = wsId;
    wsId = me.activeWorkspaceId ?? '';
    if (prev !== wsId) notify();
    return toSession(me);
  };
  const clear = () => { signedOut = true; http.setCsrf(null); loaded = null; const had = wsId; wsId = ''; if (had) notify(); };
  http.onCsrfExpired(async () => { apply(await loadMe()); });

  /** The active workspace id, loading the session first when needed. */
  const wid = async (): Promise<string> => {
    if (!wsId && signedOut) throw errorFromResponse(401, { error: 'unauthenticated' });
    if (!wsId) { try { apply(await loadMe()); } catch (e) { if (e instanceof ApiError && e.status === 401) clear(); throw e; } }
    if (!wsId) throw new ApiError(409, 'no_workspace', 'Create a workspace first.');
    return wsId;
  };
  const w = async (path: string) => `/workspaces/${encodeURIComponent(await wid())}${path}`;
  const read = async <T = any>(path: string, q?: Record<string, string | number | undefined>) => http.get<T>(await w(path), q);
  const send = async <T = any>(method: 'post' | 'put' | 'patch', path: string, body?: unknown) => http[method]<T>(await w(path), body);
  const remove = async <T = any>(path: string) => http.del<T>(await w(path));
  const orNull = async <T,>(p: Promise<T>): Promise<T | null> => { try { return await p; } catch (e) { if (e instanceof ApiError && e.status === 404) return null; throw e; } };
  const na = (what: string): Promise<never> => Promise.reject(new NotAvailableError(what));

  /** Pages through a list endpoint (the backend caps each page). */
  async function all<T>(path: string, key: string, q: Record<string, string | number | undefined>, page: number, cap: number): Promise<T[]> {
    const out: T[] = [];
    for (let offset = 0; offset < cap; offset += page) {
      const r = await read(path, { ...q, limit: page, offset });
      const rows: T[] = r[key] ?? [];
      out.push(...rows);
      if (rows.length < page || out.length >= (r.total ?? Infinity)) break;
    }
    return out;
  }

  let cachedThread: ChatThread | null | undefined;
  /** The stored thread (latest 40 messages). A failure (for example a read-only role) opens an empty thread; sending still works. */
  const loadThread = async (): Promise<ChatThread | null> => {
    try { return mapThread(await read<ThreadResponse>('/assistant/thread', { limit: 40 })); } catch { return null; }
  };

  const channelsOf = (r: any): ChannelsState => ({ whatsapp: r.whatsapp, email: r.email, voice: r.voice });

  const clientApi: ApiClient = {
    mode: 'real',
    session: {
      async current() {
        try { return apply(await loadMe()); }
        catch (e) { if (e instanceof ApiError && e.status === 401) { clear(); return null; } throw e; }
      },
      async login(email, password) {
        // A person with no workspace yet (first sign-in after sign-up) gets the first-run screen, which asks for the business name.
        return apply(await http.post<Me>('/auth/signin', { email, password }));
      },
      async signup(input) {
        await http.post('/auth/signup', { name: input.name, email: input.email, password: input.password });
        pending.set(input.business || null);
        return null;
      },
      async logout() { try { await http.post('/auth/signout'); } finally { clear(); } },
      async forgot(email) { await http.post('/auth/forgot', { email }); },
      async reset(token, password) { await http.post('/auth/reset', { token, password }); },
      async verifyEmail(token) { await http.post('/auth/verify-email', { token }); },
      // There is no "look up an invite" endpoint: the link is checked when it is accepted, by a signed-in person.
      invite: () => na('Previewing an invite'),
      acceptInvite: () => na('Accepting an invite without signing in'),
      async joinWithInvite(token) {
        const r = await http.post<{ ok: true; workspaceId: string }>('/auth/accept-invite', { token });
        await http.post(`/workspaces/${encodeURIComponent(r.workspaceId)}/switch`, {});
        meInFlight = null; // the membership list changed: read it fresh
        return apply(await loadMe());
      },
      suggestedBusinessName: () => pending.get() ?? '',
      getWorkspaceId: () => wsId,
      subscribe(cb) { subs.add(cb); return () => { subs.delete(cb); }; },
    },
    workspaces: {
      async list() {
        const r = await http.get<{ workspaces: MeWorkspace[]; activeWorkspaceId: string | null }>('/workspaces');
        return r.workspaces.map((x) => toWorkspace(x));
      },
      async switchTo(id) {
        const r = await http.post<{ activeWorkspaceId: string }>(`/workspaces/${encodeURIComponent(id)}/switch`, {});
        if (wsId !== r.activeWorkspaceId) { wsId = r.activeWorkspaceId; if (loaded) loaded = { ...loaded, activeWorkspaceId: wsId }; notify(); }
      },
      async create(name) { const r = await http.post<{ workspace: MeWorkspace }>('/workspaces', { name }); pending.set(null); return toWorkspace(r.workspace); },
      async members() {
        const r = await read<{ members: { userId: string; email: string; name: string | null; role: Member['role']; joinedAt: string }[] }>('/members');
        return r.members.map((m) => ({ id: m.userId, name: m.name || m.email.split('@')[0]!, email: m.email, role: m.role, lastActive: m.joinedAt }));
      },
    },
    channels: {
      async get() { return channelsOf(await read('/channels')); },
      async startWhatsappPairing() { return channelsOf(await send('post', '/channels/whatsapp/pair', {})); },
      async confirmWhatsappPairing() {
        let state = channelsOf(await read('/channels/whatsapp/pair'));
        for (let i = 1; i < pollTries && state.whatsapp.status === 'waiting'; i++) { await sleep(pollEvery); state = channelsOf(await read('/channels/whatsapp/pair')); }
        return state;
      },
      async connectWhatsappApi(input) { return channelsOf(await send('put', '/channels/whatsapp/api', clean({ ...input }))); },
      async saveEmail(input) {
        if (input.provider === 'smtp') throw new ApiError(400, 'smtp_not_supported', 'SMTP is not supported yet. Use Google, Zoho or EmailingAgents.');
        if (input.provider === 'google' || input.provider === 'zoho') {
          return channelsOf(await send('put', '/channels/email', clean({ provider: input.provider, secret: input.secret, fromName: input.fromName, fromEmail: input.fromEmail })));
        }
        if (input.provider === 'emailingagents') return channelsOf(await send('put', '/channels/email', clean({ provider: 'emailingagents', apiKey: input.secret, username: input.inboxName })));
        return channelsOf(await send('put', '/channels/email', clean({ provider: 'resend', secret: input.secret, fromName: input.fromName, fromEmail: input.fromEmail, replyTo: input.replyTo })));
      },
      async detectEmailProvider(email) { return read(`/channels/email/detect?email=${encodeURIComponent(email)}`); },
      async sendTestEmail(to) { const r = await send('post', '/channels/email/test', { to }); return { recorded: !!r.recorded, ...(r.sent !== undefined ? { sent: !!r.sent } : {}) }; },
      async disconnect(channel) { return channelsOf(await remove(`/channels/${channel}`)); },
      social: async (platform) => read(`/channels/${platform}`),
      socialSignIn: async (platform) => send('post', `/channels/${platform}/connect`, {}),
      async disconnectSocial(platform) { await remove(`/channels/${platform}`); },
    },
    home: {
      async feed() { return (await read('/home/feed')).items ?? []; },
      stats: async () => read('/home/stats'),
      yesterday: async () => read('/home/summary/yesterday'),
    },
    memory: {
      async list() { return (await read('/memory')).memory ?? []; },
      async forget(id) { await remove(`/memory/${encodeURIComponent(id)}`); },
    },
    agents: {
      async list() { return (await read('/agents')).agents ?? []; },
      async page(q = {}) {
        const r = await read('/agents', { limit: q.limit, offset: q.offset || undefined, q: q.q?.trim() || undefined, state: q.state, archived: 'hide' });
        const agents: Agent[] = r.agents ?? [];
        return { agents, total: Number(r.total ?? agents.length) };
      },
      async get(id) { const r = await orNull(read(`/agents/${encodeURIComponent(id)}`)); return r ? (r.agent as Agent) : null; },
      async templates() { return (await read('/agent-templates')).templates ?? []; },
      async create(input) { return (await send('post', '/agents', clean({ ...input }))).agent; },
      async update(id, patch) {
        // The backend's PATCH takes `window`, not the display-only `schedule` text, and does start/pause through `status`.
        const { schedule: _schedule, status, ...rest } = patch;
        const body = clean({ ...rest, ...(status === 'running' || status === 'paused' ? { status } : {}) });
        const r = await send('patch', `/agents/${encodeURIComponent(id)}`, body);
        return r.autonomyChange ? { ...r.agent, autonomyChange: r.autonomyChange } : r.agent;
      },
      async setSteps(id, steps) { return (await send('put', `/agents/${encodeURIComponent(id)}/steps`, { steps })).agent; },
      async activity(id) { return (await read(`/agents/${encodeURIComponent(id)}/activity`)).events ?? []; },
      async peopleAtNode(id, nodeId) { return (await read(`/agents/${encodeURIComponent(id)}/flow/${encodeURIComponent(nodeId)}/people`)).contacts ?? []; },
    },
    contacts: {
      async import(input) {
        const r = await send('post', '/people/import', clean({ csv: input.csv, consent: input.consent, dnd: input.dnd?.trim() ? input.dnd : undefined }));
        return r as ImportResult;
      },
      list: (q: ContactQuery = {}) => all<Contact>('/people', 'contacts', { search: q.search?.trim(), status: q.status && q.status !== 'all' ? q.status : undefined, agentId: q.agentId }, 200, 1000),
      async get(id) { const r = await orNull(read(`/people/${encodeURIComponent(id)}`)); return r ? (r.contact as Contact) : null; },
      async timeline(id) { return (await read(`/people/${encodeURIComponent(id)}/timeline`)).events ?? []; },
      async transcript(id) { return (await read(`/people/${encodeURIComponent(id)}/transcript`)).messages ?? []; },
      async setTestContact(id, on) { const r = await send('patch', `/people/${encodeURIComponent(id)}`, { testContact: on }); return { testContact: !!r.testContact, retried: Number(r.retried ?? 0) }; },
    },
    inbox: {
      list: (channel: ChannelKind | 'all' = 'all') => all<InboxThread>('/threads', 'threads', { channel }, 100, 500),
      async get(id) { const r = await orNull(read(`/threads/${encodeURIComponent(id)}`)); return r ? (r.thread as InboxThread) : null; },
      async setHandler(id, handler) { return (await send('post', `/threads/${encodeURIComponent(id)}/handler`, { handler })).thread; },
      async reply(id, text) { const r = await send('post', `/threads/${encodeURIComponent(id)}/messages`, { text }); return { ...r.thread, ...(r.recorded ? { notSent: true } : {}) }; },
    },
    approvals: {
      // Pending Nimbus approvals: parked assistant actions and drafted messages. Decided items are not listed (the thread keeps that history).
      async list(status = 'pending') {
        if (status !== 'pending' && status !== 'all') return [];
        return mapPending((await read<{ approvals?: unknown[] }>('/assistant/approvals')).approvals ?? []);
      },
      async decide(id, decision, editedBody) { return decideApproval(http, await w(''), id, decision, editedBody); },
    },
    sending: {
      get: () => read('/sending'),
      set: (patch) => send('put', '/sending', patch),
      acknowledge: (version) => send('post', '/sending/acknowledge', { version }),
      resumeWhatsapp: () => send('post', '/sending/resume', {}),
    },
    enrichment: {
      get: () => read<EnrichmentState>('/enrichment'),
      update: (patch) => send<EnrichmentState>('put', '/enrichment', patch),
      preview: (input) => send<EnrichmentPreview>('post', '/enrichment/preview', clean({ ...input })),
      run: (input) => send<EnrichmentRunBatchResult>('post', '/enrichment/run', clean({ ...input })),
      forContact: (leadId) => read<ContactEnrichment>(`/people/${encodeURIComponent(leadId)}/enrichment`),
      enrichContact: (leadId) => send<EnrichContactResult>('post', `/people/${encodeURIComponent(leadId)}/enrichment`, {}),
      applyToContact: (leadId, input) => send<{ contact: Contact }>('post', `/people/${encodeURIComponent(leadId)}/enrichment/apply`, clean({ ...input })),
    },
    settings: {
      async get(): Promise<WorkspaceSettings> {
        const [c, p] = await Promise.all([read('/channels'), read<{ paused: boolean }>('/pause')]);
        const wa = c.whatsapp as ChannelsState['whatsapp'];
        const em = c.email as ChannelsState['email'];
        return {
          channels: {
            whatsapp: { connected: wa.status === 'connected', label: 'WhatsApp Business', detail: wa.number },
            email: { connected: em.connected, label: 'Email sender', detail: em.fromEmail },
            voice: { connected: !!c.voice, label: 'Voice agent', detail: c.voice?.number ?? undefined },
          },
          integrations: [], playbook: '', billing: { plan: 'Trial', note: '' }, paused: !!p.paused,
        };
      },
      update: () => na('Changing these settings'),
      async setPaused(paused) { await send('post', '/pause', { paused }); },
    },
    chat: {
      async *stream(req, signal) { yield* streamAssistant(http, await w('/assistant/stream'), req, signal); },
      async jobs() { try { return (await read<{ jobs: OwnerJob[] }>('/assistant/jobs')).jobs ?? []; } catch { return []; } }, // a convenience line: never an error for the owner
      async setPlanAutonomy(planId, autonomy) { await send('post', `/assistant/plans/${encodeURIComponent(planId)}/autonomy`, { autonomy }); },
      // One continuous thread per person, kept on the server. list() loads it once and get() hands the same copy to the store.
      threads: {
        async list() { const t = await loadThread(); cachedThread = t; return t ? [{ id: t.id, title: t.title, updatedAt: t.updatedAt }] : []; },
        async get(id) { const t = cachedThread !== undefined ? cachedThread : await loadThread(); cachedThread = undefined; return t && t.id === id ? t : null; },
        latest: () => loadThread(),
        async upsert() { /* the server stores the thread as it streams */ },
        async rename() { /* single thread: nothing to rename */ },
        async remove() { /* single thread: nothing to delete */ },
      },
      parseCsv: offline.chat.parseCsv,
    },
    missions: {
      async list() { return (await read<{ missions: import('../types').Mission[] }>('/missions')).missions; },
      async get(id) { return (await read<{ mission: import('../types').MissionDetail }>(`/missions/${encodeURIComponent(id)}`)).mission; },
      async act(id, action) { return (await send<{ mission: import('../types').MissionDetail }>('post', `/missions/${encodeURIComponent(id)}/${action}`, {})).mission; },
      async markDone(id, leadId) { return (await send<{ mission: import('../types').MissionDetail }>('post', `/missions/${encodeURIComponent(id)}/people/${encodeURIComponent(leadId)}/done`, {})).mission; },
      async undoChange(id, changeId) { return (await send<{ mission: import('../types').MissionDetail }>('post', `/missions/${encodeURIComponent(id)}/changes/${changeId}/undo`, {})).mission; },
    },
    credits: {
      get: (days) => read<import('../types').CreditsView>('/credits', { days }),
    },
    calls: {
      async list(f = {}) {
        const sp = new URLSearchParams();
        if (f.agentId) sp.set('agentId', f.agentId);
        if (f.outcome) sp.set('outcome', f.outcome);
        if (f.from) sp.set('from', f.from);
        if (f.to) sp.set('to', f.to);
        if (f.q) sp.set('q', f.q);
        if (f.cursor) sp.set('cursor', f.cursor);
        if (f.limit) sp.set('limit', String(f.limit));
        const qs = sp.toString();
        return read(`/calls${qs ? `?${qs}` : ''}`);
      },
      async get(id) {
        try {
          return (await read<{ call: import('../types').CallDetail }>(`/calls/${encodeURIComponent(id)}`)).call;
        } catch {
          return null;
        }
      },
      async exportCsv(f = {}) {
        const sp = new URLSearchParams();
        if (f.agentId) sp.set('agentId', f.agentId);
        if (f.outcome) sp.set('outcome', f.outcome);
        if (f.from) sp.set('from', f.from);
        if (f.to) sp.set('to', f.to);
        if (f.q) sp.set('q', f.q);
        const qs = sp.toString();
        const r = await fetch(await w(`/calls/export.csv${qs ? `?${qs}` : ''}`), { credentials: 'include' });
        if (!r.ok) throw new Error('Could not download CSV');
        return r.text();
      },
    },
  };
  return clientApi;
}
