import type { ApiClient, ContactQuery } from '../client';
import type {
  Agent, Approval, ChannelKind, ChannelsState, SocialState, Confidence, Contact, ContactEnrichment, ContactEvent, EnrichmentFact, EnrichmentPreviewRequest, EnrichmentRun, EnrichmentSettings, EnrichmentSettingsPatch, EnrichmentState, EnrichmentUsage, ImportResult, LeadEnrichmentSummary, ResolvedFieldFacts, SendingState, Session, SourceMethod, Workspace,
} from '../types';
import type { ChatThread } from '../chat-types';
import { readJSON, writeJSON, removeKey } from '@/lib/storage';
import { toPeople } from '@/lib/csv';
import { buildDb, DEMO_USER, newAgentExtras, TEMPLATES, type MockDb } from './seed';
import { streamFakeAssistant } from './assistant';
import { agentState } from '@/features/agents/logic';
import { NO_REPLIES } from '@/features/agents/ReplyFields';

export interface MockOptions { latencyMs?: number; persist?: boolean; now?: number; chunkDelayMs?: number }

let newAgentSeq = 0;
const DB_KEY = 'gtm.mock.db.v3';
const CHAT_KEY = 'gtm.mock.chat.v1';
const SESSION_KEY = 'gtm.mock.signedout.v1';
const CHAN_KEY = 'gtm.mock.channels.v1';
const WS_KEY = 'gtm.mock.ws.v1';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** In-browser fake backend. State persists to localStorage so the demo survives reloads. Reset: localStorage.clear(). */
export function createMockClient(opts: MockOptions = {}): ApiClient {
  const latency = opts.latencyMs ?? 140;
  const persist = opts.persist ?? true;
  const db: MockDb = (persist ? readJSON<MockDb | null>(DB_KEY, null) : null) ?? buildDb(opts.now);
  let demoMission: import('../types').MissionDetail = {
    id: 'ms_demo', name: 'Meetings this month', status: 'running', endedReason: null, goal: '10 meetings booked', outcome: { kind: 'bookings', label: 'meetings booked' }, target: 10, deadline: null,
    audience: 'Clinics that asked about us', audienceCap: 100, offer: '', agentId: null,
    estimate: { basis: 'none', lines: ['I have no past results to base an estimate on yet. I will show progress as it happens.'] },
    progress: { people: 24, contacted: 18, replied: 5, booked: 2, stopped: 0, undelivered: 0, achieved: 2, target: 10, daysLeft: null },
    plan: { version: 1, goal: '10 meetings booked', steps: [{ text: 'Hello {first_name}, may we show you our service?', channel: 'email', after: 'right away' }], assumptions: [], changeIf: ['Nobody replies once the first messages are out'] },
    board: [{ kind: 'decision', text: 'Mission approved: 10 meetings booked.', state: 'done', at: new Date().toISOString() }],
    people: [{ id: 'demo-1', name: 'Demo Clinic', done: false, booked: true }],
    changes: [{ id: 1, kind: 'wording', message: 1, state: 'trying', reason: 'Few people have replied', result: 'Not enough data yet: original 1 of 12 answered, new 1 of 6. I judge from 20 each.', at: new Date().toISOString(), was: 'Hello {first_name}, may we show you our service?', now: 'Hello {first_name}, shall we show you in ten minutes?', canUndo: true }],
  };
  let chats: Record<string, ChatThread> = persist ? readJSON(CHAT_KEY, {}) : {};
  // Mock session flag: the demo starts signed in; signing out sets the flag, signing in clears it.
  let signedIn = persist ? !readJSON<boolean>(SESSION_KEY, false) : true;
  const chans: Record<string, ChannelsState> = persist ? readJSON(CHAN_KEY, {}) : {};
  let wsId = persist ? readJSON<string>(WS_KEY, 'ws_sharma') : 'ws_sharma';
  if (!db.workspaces.some((w) => w.id === wsId)) wsId = db.workspaces[0]!.id;
  const subs = new Set<() => void>();

  const save = () => { if (persist) writeJSON(DB_KEY, db); };
  const saveChats = () => { if (persist) writeJSON(CHAT_KEY, chats); };
  const saveChans = () => { if (persist) writeJSON(CHAN_KEY, chans); };
  const slug = (n: string) => n.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  /** Channel state per workspace, created on first read. The main demo workspace starts with WhatsApp paired. */
  const channels = (): ChannelsState => {
    const name = db.workspaces.find((w) => w.id === wsId)?.name ?? 'workspace';
    const wa = data().settings.channels.whatsapp;
    return (chans[wsId] ??= {
      whatsapp: { status: wa.connected ? 'connected' : 'not_connected', mode: wa.connected ? 'qr' : null, number: wa.connected ? wa.detail : undefined, lastMessage: wa.connected ? '12 min ago' : undefined, ...(wa.connected ? { safeToday: { cap: 20, sent: 6, remaining: 14, informational: true } } : {}), webhookUrl: `https://app.example.com/webhooks/w/${slug(name)}/whatsapp` },
      email: { connected: false, provider: 'resend' },
      voice: { managed: true, status: 'Good', number: '+91 80 4000 1234', callsToday: 31 },
    });
  };
  const syncChannels = () => {
    const c = channels(); const set = data().settings.channels;
    set.whatsapp = { ...set.whatsapp, connected: c.whatsapp.status === 'connected', detail: c.whatsapp.number };
    set.email = { ...set.email, connected: c.email.connected, detail: c.email.fromEmail };
    saveChans(); save();
    return clone(c);
  };
  const social: Record<string, SocialState> = {};
  const wait = () => (latency ? sleep(latency) : Promise.resolve());
  const data = () => db.data[wsId]!;
  const session = (): Session => ({ user: db.user, workspaceId: wsId });
  const agentOf = (id: string): Agent => { const a = data().agents.find((x) => x.id === id); if (!a) throw new Error('Agent not found'); return a; };
  const threadOf = (id: string) => { const t = data().threads.find((x) => x.id === id); if (!t) throw new Error('Conversation not found'); return t; };

  /** The agent the create-by-sentence flow plans: Lead Outreach, voice then WhatsApp then email, every 2 days; running, sends on its own. */
  const createLeadOutreach = (): Agent => {
    const taken = data().agents.filter((a) => a.name.startsWith('Lead Outreach')).length;
    const steps = ['Place a voice call', 'Two days later, send a WhatsApp message', 'Two days later, send an email', 'Repeat every 2 days until they book a meeting or opt out'].map((text, i) => ({ id: `s${i + 1}`, text }));
    const agent: Agent = {
      id: `ag_${Date.now().toString(36)}${(newAgentSeq++).toString(36)}`, name: taken ? `Lead Outreach ${taken + 1}` : 'Lead Outreach', template: 'lead_outreach', status: 'running', autonomy: 'acts_alone',
      goal: 'Reach out to leads until they book a meeting or opt out.', schedule: 'Every day, 10 am to 6 pm IST', channels: ['call', 'whatsapp', 'email'], allowedTools: ['Place voice call', 'Send WhatsApp', 'Send email', 'Read contacts'],
      budget: { usedInr: 0, limitInr: 500, period: 'day' }, today: { contacted: 0, replied: 0, meetings: 0 }, steps,
      ...newAgentExtras(Date.now()),
      flow: [{ id: 'n1', label: 'New lead', kind: 'trigger', count: 0, needsOwner: 0 }, { id: 'n2', label: 'Voice call', kind: 'call', count: 0, needsOwner: 0 }, { id: 'n3', label: 'WhatsApp', kind: 'message', count: 0, needsOwner: 0 }, { id: 'n4', label: 'Email', kind: 'message', count: 0, needsOwner: 0 }, { id: 'n5', label: 'Meeting booked', kind: 'end', count: 0, needsOwner: 0 }],
    };
    data().agents.push(agent);
    data().activity[agent.id] = [];
    save();
    return agent;
  };

  return {
    mode: 'mock',
    session: {
      async current() { await wait(); return signedIn ? session() : null; },
      async login() { await wait(); signedIn = true; if (persist) removeKey(SESSION_KEY); return session(); },
      async signup(input) { await wait(); signedIn = true; db.user = { ...DEMO_USER, name: input.name, email: input.email }; save(); if (persist) removeKey(SESSION_KEY); return session(); },
      async logout() { await wait(); signedIn = false; if (persist) writeJSON(SESSION_KEY, true); },
      async forgot() { await wait(); },
      async verifyEmail(token) { await wait(); if (!token || token === 'expired') throw new Error('This verification link has expired. Sign in to get a new one.'); },
      async reset(token, password) { await wait(); if (!token || token === 'expired') throw new Error('This reset link has expired. Ask for a new one.'); if (password.length < 8) throw new Error('Use at least 8 characters'); },
      async invite(token) {
        await wait();
        if (token === 'expired' || token === 'invalid') throw new Error('This invite is no longer valid. Ask the person who invited you to send a new one.');
        return { email: 'asha@sharmacooling.example', workspaceName: db.workspaces[0]!.name, inviter: DEMO_USER.name, role: 'member' };
      },
      async joinWithInvite(token) {
        await wait();
        if (token === 'expired' || token === 'invalid') throw new Error('This invite is no longer valid. Ask the person who invited you to send a new one.');
        signedIn = true; wsId = db.workspaces[0]!.id;
        if (persist) { removeKey(SESSION_KEY); writeJSON(WS_KEY, wsId); }
        subs.forEach((s) => s());
        return session();
      },
      suggestedBusinessName: () => '',
      async acceptInvite(token, input) {
        await wait();
        if (token === 'expired' || token === 'invalid') throw new Error('This invite is no longer valid. Ask the person who invited you to send a new one.');
        signedIn = true; wsId = db.workspaces[0]!.id; db.user = { ...DEMO_USER, id: 'u_asha', name: input.name, email: 'asha@sharmacooling.example' }; save();
        if (persist) { removeKey(SESSION_KEY); writeJSON(WS_KEY, wsId); }
        return session();
      },
      getWorkspaceId: () => wsId,
      subscribe(cb) { subs.add(cb); return () => subs.delete(cb); },
    },
    workspaces: {
      async list() { await wait(); return clone(db.workspaces); },
      async switchTo(id) { await wait(); if (!db.workspaces.some((w) => w.id === id)) throw new Error('Workspace not found'); wsId = id; if (persist) writeJSON(WS_KEY, id); subs.forEach((s) => s()); },
      async create(name) {
        await wait();
        const w: Workspace = { id: `ws_${Date.now().toString(36)}`, name, city: 'Delhi NCR', plan: 'Trial', business: 'New workspace' };
        db.workspaces.push(w);
        db.data[w.id] = { agents: [], contacts: [], threads: [], approvals: [], feed: [], activity: {}, settings: { ...clone(db.data[db.workspaces[0]!.id]!.settings), integrations: [], paused: false, channels: { whatsapp: { connected: false, label: 'WhatsApp Business' }, email: { connected: false, label: 'Email sender' }, voice: { connected: false, label: 'Voice agent' } } }, members: [clone(db.data[db.workspaces[0]!.id]!.members[0]!)], memory: [], daySummary: { label: 'Yesterday', headline: 'Nothing went out yet', detail: 'Your agents have not started working yet.' } };
        save();
        return clone(w);
      },
      async members() { await wait(); return clone(data().members); },
    },
    channels: {
      async get() { await wait(); return clone(channels()); },
      async startWhatsappPairing() { await wait(); const c = channels(); c.whatsapp = { ...c.whatsapp, status: 'waiting', mode: 'qr' }; return syncChannels(); },
      async confirmWhatsappPairing() { await wait(); const c = channels(); c.whatsapp = { ...c.whatsapp, status: 'connected', mode: 'qr', number: '+91 98100 00104', lastMessage: 'Just now' }; return syncChannels(); },
      async connectWhatsappApi(input) {
        await wait(); const c = channels();
        c.whatsapp = { ...c.whatsapp, status: 'connected', mode: 'api', phoneNumberId: input.phoneNumberId, tokenSaved: true, number: '+91 98100 00104', lastMessage: 'Just now' };
        return syncChannels();
      },
      async saveEmail(input) {
        await wait(); const c = channels();
        if (input.provider === 'google' || input.provider === 'zoho') {
          c.email = { connected: true, status: 'connected', provider: input.provider, secretSaved: true, fromName: input.fromName, fromEmail: input.fromEmail };
          return syncChannels();
        }
        if (input.provider === 'emailingagents') {
          if (!input.secret?.trim().startsWith('am_')) throw new Error('EmailingAgents did not accept that key. Check you copied all of it.');
          const name = (input.inboxName?.trim() || 'outreach').toLowerCase();
          c.email = { connected: true, status: 'connected', provider: 'emailingagents', secretSaved: false, fromEmail: `${name}@agents.example.com` };
          return syncChannels();
        }
        c.email = { connected: true, provider: input.provider, host: input.host, port: input.port, username: input.username, secretSaved: !!input.secret || c.email.secretSaved, fromName: input.fromName, fromEmail: input.fromEmail, replyTo: input.replyTo };
        return syncChannels();
      },
      async detectEmailProvider(email) {
        await wait();
        const domain = email.trim().split('@')[1]?.toLowerCase() ?? '';
        if (domain.includes('zoho')) return { provider: 'zoho', mxHosts: ['mx.zoho.com'] };
        if (domain.includes('gmail') || domain.includes('google')) return { provider: 'google', mxHosts: ['aspmx.l.google.com'] };
        return domain ? { provider: 'other', mxHosts: ['mail.example.com'] } : { provider: 'none', mxHosts: [] };
      },
      async sendTestEmail(to) { await wait(); if (!to.includes('@')) throw new Error('Enter a valid email address'); const c = channels(); c.email.lastTest = to; syncChannels(); return { recorded: true as const }; },
      async social(platform) { await wait(); return clone(social[`${wsId}:${platform}`] ?? { available: true, connected: false, accounts: [] }); },
      // the demo stands in for the sign-in page: the account simply appears
      async socialSignIn(platform) { await wait(); social[`${wsId}:${platform}`] = { available: true, connected: true, accounts: [{ id: `acc_${platform}`, platform, username: 'sharmacooling', active: true }] }; return { url: '' }; },
      async disconnectSocial(platform) { await wait(); delete social[`${wsId}:${platform}`]; },
      async disconnect(channel) {
        await wait(); const c = channels();
        if (channel === 'whatsapp') c.whatsapp = { status: 'not_connected', mode: null, webhookUrl: c.whatsapp.webhookUrl };
        else c.email = { connected: false, provider: 'resend' };
        return syncChannels();
      },
    },
    home: {
      async feed() { await wait(); return clone([...data().feed].sort((a, b) => b.at.localeCompare(a.at))); },
      async yesterday() { await wait(); return clone(data().daySummary); },
      async stats() {
        await wait();
        const d = data();
        return {
          contactedToday: d.agents.reduce((n, a) => n + a.today.contacted, 0), repliesToday: d.agents.reduce((n, a) => n + a.today.replied, 0),
          meetingsThisWeek: 4, spendTodayInr: d.agents.reduce((n, a) => n + a.budget.usedInr, 0), waitingOnYou: d.approvals.filter((a) => a.status === 'pending').length,
        };
      },
    },
    memory: {
      async list() { await wait(); return clone(data().memory); },
      async forget(id) { await wait(); data().memory = data().memory.filter((m) => m.id !== id); save(); },
    },
    agents: {
      async list() { await wait(); return clone(data().agents); },
      async page(q = {}) {
        await wait();
        const needle = q.q?.trim().toLowerCase() ?? '';
        const mine = data().agents.filter((a) => !a.archived && (!q.state || agentState(a) === q.state) && (!needle || a.name.toLowerCase().includes(needle) || a.goal.toLowerCase().includes(needle)));
        const from = Math.max(q.offset ?? 0, 0);
        return { agents: clone(mine.slice(from, from + Math.min(Math.max(q.limit ?? 50, 1), 200))), total: mine.length };
      },
      async get(id) { await wait(); const a = data().agents.find((x) => x.id === id); return a ? clone(a) : null; },
      async templates() { await wait(); return clone(TEMPLATES); },
      async create(input) {
        await wait();
        const tpl = TEMPLATES.find((t) => t.id === input.template);
        const steps = (input.steps ?? tpl?.defaultSteps ?? ['Describe the first step']).map((text, i) => ({ id: `s${i + 1}`, text }));
        const agent: Agent = {
          id: `ag_${Date.now().toString(36)}`, name: input.name, template: input.template, status: 'draft', autonomy: input.autonomy ?? 'acts_alone', goal: input.goal ?? tpl?.description ?? '',
          schedule: 'Every day, 10 am to 6 pm IST', channels: input.channels ?? ['whatsapp'], allowedTools: ['Send WhatsApp', 'Read contacts'], budget: { usedInr: 0, limitInr: 500, period: 'day' },
          today: { contacted: 0, replied: 0, meetings: 0 }, steps, ...newAgentExtras(opts.now ?? Date.now()),
          flow: [{ id: 'n1', label: 'Start', kind: 'trigger', count: 0, needsOwner: 0 }, ...steps.map((s, i) => ({ id: `n${i + 2}`, label: s.text.length > 28 ? `${s.text.slice(0, 26)}...` : s.text, kind: 'message' as const, count: 0, needsOwner: 0 }))],
        };
        if (input.template === 'responder') {
          Object.assign(agent, { channels: input.channels ?? ['whatsapp', 'email'], allowedTools: ['Send WhatsApp', 'Send email', 'Read contacts'], flow: [], autonomy: input.autonomy ?? 'acts_alone', replies: { ...NO_REPLIES } });
        }
        data().agents.push(agent);
        data().activity[agent.id] = [];
        save();
        return clone(agent);
      },
      async update(id, patch) {
        await wait(); const a = agentOf(id); Object.assign(a, patch);
        if (a.template === 'responder') {
          const on = a.status === 'running';
          a.replies = { ...(a.replies ?? NO_REPLIES), enabled: on, answersNewPeopleOn: on && (a.replies?.audience ?? 'everyone') === 'everyone' ? a.channels : [] };
          a.next = on ? { at: null, messageNumber: null, waitingForYou: 0, holds: [], text: 'Answers when someone writes' } : null;
        }
        save(); return clone(a);
      },
      async setSteps(id, steps) { await wait(); const a = agentOf(id); a.steps = steps; save(); return clone(a); },
      async activity(id) { await wait(); return clone(data().activity[id] ?? []); },
      async peopleAtNode(id, nodeId) {
        await wait();
        const a = agentOf(id);
        const node = a.flow.find((n) => n.id === nodeId);
        const mine = data().contacts.filter((c) => c.agentId === id);
        return clone(mine.slice(0, Math.min(node?.count ?? 0, 8)));
      },
    },
    contacts: {
      async setTestContact(id, on) { await wait(); const c = data().contacts.find((x) => x.id === id); if (!c) throw new Error('not found'); if (on) c.testContact = true; else delete c.testContact; save(); return { testContact: on, retried: 0 }; },
      async list(q: ContactQuery = {}) {
        await wait();
        const s = q.search?.trim().toLowerCase();
        return clone(data().contacts.filter((c) => (!s || `${c.name} ${c.company} ${c.city}`.toLowerCase().includes(s)) && (!q.status || q.status === 'all' || c.status === q.status) && (!q.agentId || c.agentId === q.agentId)));
      },
      async import(input) {
        await wait();
        const list = data().contacts;
        const digits = (v: string) => v.replace(/\D/g, '').slice(-10);
        const seenE = new Set(list.map((c) => c.email.toLowerCase()).filter(Boolean));
        const seenP = new Set(list.map((c) => digits(c.phone)).filter(Boolean));
        const out: ImportResult = { created: 0, duplicates: 0, skipped: 0, invalid: [], invalidCount: 0, consent: input.consent };
        for (const p of toPeople(input.csv)) {
          const email = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(p.email) ? p.email.toLowerCase() : '';
          const phone = digits(p.phone).length === 10 ? digits(p.phone) : '';
          if (!email && !phone) { out.invalidCount++; if (out.invalid.length < 50) out.invalid.push({ row: p.row, reason: p.email || p.phone ? 'No valid email or phone number' : 'No email or phone number' }); continue; }
          if ((email && seenE.has(email)) || (phone && seenP.has(phone))) { out.duplicates++; continue; }
          if (email) seenE.add(email); if (phone) seenP.add(phone);
          list.unshift({ id: `c_imp_${Date.now().toString(36)}_${list.length}`, name: p.name || p.company || email.split('@')[0] || phone, company: p.company, phone: phone ? `+91${phone}` : '', email, city: '', source: 'CSV import', addedAt: new Date().toISOString(), status: 'new' });
          out.created++;
        }
        save();
        return out;
      },
      async get(id) { await wait(); const c = data().contacts.find((x) => x.id === id); return c ? clone(c) : null; },
      async timeline(id) {
        await wait();
        const c = data().contacts.find((x) => x.id === id);
        if (!c) return [];
        const ev: ContactEvent[] = [{ id: `${id}_added`, at: c.addedAt, kind: 'added', text: `Added from ${c.source}` }];
        if (c.agentName) ev.push({ id: `${id}_assigned`, at: new Date(new Date(c.addedAt).getTime() + 3_600_000).toISOString(), kind: 'assigned', text: `${c.agentName} started working on this person` });
        for (const t of data().threads.filter((x) => x.contactId === id)) {
          for (const m of t.messages) {
            const who = m.by === 'contact' ? `${c.name.split(' ')[0]} replied` : m.by === 'owner' ? 'You replied' : `${t.agentName ?? 'The agent'} sent a message`;
            ev.push(m.call ? { id: m.id, at: m.at, kind: 'call', text: `Voice call, ${Math.floor(m.call.durationSec / 60)} min ${m.call.durationSec % 60} sec. ${m.call.outcome}`, channel: 'call', by: m.by } : { id: m.id, at: m.at, kind: 'message', text: `${who} on ${m.channel === 'whatsapp' ? 'WhatsApp' : m.channel}`, channel: m.channel, by: m.by });
          }
        }
        if (c.status === 'meeting_booked') ev.push({ id: `${id}_st`, at: c.lastTouchAt ?? c.addedAt, kind: 'status', text: 'Meeting booked' });
        if (c.status === 'opted_out') ev.push({ id: `${id}_st`, at: c.lastTouchAt ?? c.addedAt, kind: 'status', text: 'Opted out. No more messages will be sent' });
        return clone(ev.sort((a, b) => b.at.localeCompare(a.at)));
      },
      async transcript(id) { await wait(); return clone(data().threads.filter((t) => t.contactId === id).flatMap((t) => t.messages).sort((a, b) => a.at.localeCompare(b.at))); },
    },
    inbox: {
      async list(channel: ChannelKind | 'all' = 'all') { await wait(); return clone(data().threads.filter((t) => channel === 'all' || t.channel === channel).sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt))); },
      async get(id) { await wait(); const t = data().threads.find((x) => x.id === id); return t ? clone(t) : null; },
      async setHandler(id, handler) { await wait(); const t = threadOf(id); t.handler = handler; if (handler === 'ai') t.needsOwner = false; save(); return clone(t); },
      async reply(id, text) {
        await wait();
        const t = threadOf(id);
        t.messages.push({ id: `m_${Date.now()}`, direction: 'out', by: 'owner', channel: t.channel, text, at: new Date().toISOString() });
        t.lastMessageAt = new Date().toISOString(); t.preview = text; t.needsOwner = false;
        save();
        return clone(t);
      },
    },
    approvals: {
      async list(status: Approval['status'] | 'all' = 'pending') { await wait(); return clone(data().approvals.filter((a) => status === 'all' || a.status === status).sort((a, b) => b.createdAt.localeCompare(a.createdAt))); },
      async decide(id, decision, editedBody) {
        await wait();
        const a = data().approvals.find((x) => x.id === id);
        if (!a) throw new Error('Approval not found');
        if (a.status !== 'pending') return clone(a);
        a.status = decision === 'approve' ? 'approved' : 'denied';
        if (editedBody) a.body = editedBody;
        for (const f of data().feed) if (f.approvalId === id) f.status = 'done';
        save();
        return clone(a);
      },
    },
    sending: (() => {
      const st = { mode: 'free', paceBursts: true, honorOptOuts: true, canEdit: true, ackRequired: true, ackVersion: 1, ackText: 'You decide who you message and when. You are responsible for having the right to contact these people and for following the rules that apply to you, including do-not-disturb, anyone who asks you to stop, and platform policies such as WhatsApp\'s. I will show warnings but I will not block you.', ack: null as SendingState['ack'], warnings: [], capacity: { whatsapp: { cap: 20, sent: 6, remaining: 14 }, email: { cap: null, sent: 0, remaining: null } } } as SendingState;
      return {
        async get() { await wait(); return clone(st); },
        async set(patch: Partial<SendingState>) { await wait(); Object.assign(st, patch); return clone(st); },
        async acknowledge(version: number) { await wait(); st.ackRequired = false; st.ack = { by: 'you', role: 'owner', at: new Date().toISOString(), version }; return clone(st); },
        async resumeWhatsapp() { await wait(); return clone(st); },
      };
    })(),
    enrichment: (() => {
      interface EnrichStore {
        settings: EnrichmentSettings;
        usage: EnrichmentUsage;
        recentRuns: EnrichmentRun[];
        byLead: Record<string, { facts: ResolvedFieldFacts[]; runs: EnrichmentRun[] }>;
      }
      const stores: Record<string, EnrichStore> = {};
      const FREE_DOMAINS = new Set(['gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com']);
      const nowMs = () => opts.now ?? Date.now();
      const roundInr = (n: number) => Math.round(n * 100) / 100;

      const makeFact = (
        field: string,
        value: unknown,
        sourceUrl: string,
        method: SourceMethod,
        confidence: Confidence,
        fetchedAt: string,
        expiresAt: string,
        runId: string,
      ): EnrichmentFact => ({ field, value, sourceUrl, method, confidence, fetchedAt, expiresAt, runId });

      const makeResolved = (
        primary: EnrichmentFact,
        alternatives: ResolvedFieldFacts['alternatives'] = [],
      ): ResolvedFieldFacts => ({
        field: primary.field,
        primary,
        alternatives,
        hasConflict: alternatives.length > 0,
        all: [primary],
      });

      const summaryOf = (facts: ResolvedFieldFacts[], updatedAt: string): LeadEnrichmentSummary | null => {
        if (!facts.length) return null;
        const out: LeadEnrichmentSummary['facts'] = {};
        for (const f of facts) {
          out[f.field] = {
            value: f.primary.value,
            confidence: f.primary.confidence,
            sourceUrl: f.primary.sourceUrl,
            method: f.primary.method,
            fetchedAt: f.primary.fetchedAt,
            ...(f.alternatives.length ? { conflicts: f.alternatives } : {}),
          };
        }
        return { updatedAt, facts: out };
      };

      const seedStore = (id: string): EnrichStore => {
        const t = nowMs();
        const fetched = new Date(t - 3_600_000).toISOString();
        const expires = new Date(t + 29 * 86_400_000).toISOString();
        const dayStart = new Date(t - 6 * 3_600_000).toISOString();
        const monthStart = new Date(t - 10 * 86_400_000).toISOString();
        const firstLead = db.data[id]?.contacts[0];
        const byLead: EnrichStore['byLead'] = {};
        const recentRuns: EnrichmentRun[] = [];
        if (firstLead) {
          const runId = `er_${id}_1`;
          const run: EnrichmentRun = {
            workspaceId: id,
            id: runId,
            leadId: firstLead.id,
            status: 'completed',
            startedAt: fetched,
            finishedAt: fetched,
            sourcesTried: [
              { method: 'website', ok: true, factsFound: 5, costInr: 0.1 },
              { method: 'grounded_search', ok: true, factsFound: 2, costInr: 3.0 },
            ],
            costInr: 3.1,
            error: null,
          };
          recentRuns.push(run);
          byLead[firstLead.id] = {
            runs: [run],
            facts: [
              makeResolved(makeFact('business_summary', `${firstLead.company || 'Acme Pumps'} supplies commercial equipment and industrial maintenance in ${firstLead.city || 'Delhi NCR'}.`, 'https://acmepumps.example/about', 'website', 'high', fetched, expires, runId)),
              makeResolved(makeFact('industry', 'Industrial equipment & services', 'https://acmepumps.example/', 'website', 'high', fetched, expires, runId)),
              makeResolved(makeFact('city', firstLead.city || 'Gurgaon', 'https://dir.example/acme-pumps', 'grounded_search', 'medium', fetched, expires, runId)),
              makeResolved(makeFact('website', 'https://acmepumps.example', 'https://acmepumps.example/', 'website', 'high', fetched, expires, runId)),
              makeResolved(makeFact('business_email', 'sales@acmepumps.example', 'https://acmepumps.example/contact', 'website', 'high', fetched, expires, runId)),
              makeResolved(
                makeFact('business_phone', '+910000000001', 'https://acmepumps.example/contact', 'website', 'high', fetched, expires, runId),
                [{ value: '+910000000002', confidence: 'medium', sourceUrl: 'https://dir.example/acme-pumps', method: 'grounded_search', fetchedAt: fetched }],
              ),
            ],
          };
        }
        return {
          settings: {
            enabled: true,
            confidenceThreshold: 'medium',
            dailyCapRuns: 50,
            dailyCapInr: 100,
            monthlyCapRuns: 500,
            monthlyCapInr: 1000,
            allowedSources: ['website', 'grounded_search'],
            ttlDays: 30,
            timezone: 'Asia/Kolkata',
          },
          usage: {
            dailyRuns: recentRuns.length,
            dailyInr: recentRuns.reduce((s, r) => s + r.costInr, 0),
            monthlyRuns: recentRuns.length,
            monthlyInr: recentRuns.reduce((s, r) => s + r.costInr, 0),
            dayStart,
            monthStart,
            timezone: 'Asia/Kolkata',
          },
          recentRuns,
          byLead,
        };
      };

      const store = (): EnrichStore => (stores[wsId] ??= seedStore(wsId));

      const costPerLead = (s: EnrichmentSettings) =>
        roundInr((s.allowedSources.includes('website') ? 0.1 : 0) + (s.allowedSources.includes('grounded_search') ? 3.0 : 0));

      const isEligible = (c: Contact): { ok: true } | { ok: false; reason: string } => {
        if (c.company?.trim()) return { ok: true };
        const domain = c.email?.split('@')[1]?.trim().toLowerCase() ?? '';
        if (domain && !FREE_DOMAINS.has(domain)) return { ok: true };
        return { ok: false, reason: 'No company name or business website to look up' };
      };

      const capReason = (s: EnrichmentSettings, u: EnrichmentUsage, addCost: number): string | null => {
        if (u.dailyRuns + 1 > s.dailyCapRuns) return 'Daily lookup limit reached.';
        if (u.monthlyRuns + 1 > s.monthlyCapRuns) return 'Monthly lookup limit reached.';
        if (roundInr(u.dailyInr + addCost) > s.dailyCapInr) return 'Daily spend limit would be exceeded.';
        if (roundInr(u.monthlyInr + addCost) > s.monthlyCapInr) return 'Monthly spend limit would be exceeded.';
        return null;
      };

      const resolveTargets = (input: EnrichmentPreviewRequest): Contact[] => {
        const list = data().contacts;
        if (input.leadIds !== undefined) {
          const want = new Set(input.leadIds.slice(0, 50));
          return list.filter((c) => want.has(c.id));
        }
        if (input.agentId !== undefined) {
          return list.filter((c) => c.agentId === input.agentId).slice(0, 50);
        }
        return list.slice(0, 50);
      };

      const runOne = (c: Contact, st: EnrichStore): { status: EnrichmentRun['status']; run: EnrichmentRun; factsFound: number; reason?: string } => {
        const t = nowMs();
        const nowIso = new Date(t).toISOString();
        const expIso = new Date(t + st.settings.ttlDays * 86_400_000).toISOString();
        const runId = `er_${wsId}_${st.recentRuns.length + 1}_${c.id}`;
        if (!st.settings.enabled) {
          const run: EnrichmentRun = { workspaceId: wsId, id: runId, leadId: c.id, status: 'skipped', startedAt: nowIso, finishedAt: nowIso, sourcesTried: [], costInr: 0, error: 'Business lookup is turned off for this workspace.' };
          return { status: 'skipped', run, factsFound: 0, reason: run.error! };
        }
        if (!st.settings.allowedSources.length) {
          const run: EnrichmentRun = { workspaceId: wsId, id: runId, leadId: c.id, status: 'skipped', startedAt: nowIso, finishedAt: nowIso, sourcesTried: [], costInr: 0, error: 'No lookup sources are enabled.' };
          return { status: 'skipped', run, factsFound: 0, reason: run.error! };
        }
        const el = isEligible(c);
        if (!el.ok) {
          const run: EnrichmentRun = { workspaceId: wsId, id: runId, leadId: c.id, status: 'skipped', startedAt: nowIso, finishedAt: nowIso, sourcesTried: [], costInr: 0, error: el.reason };
          return { status: 'skipped', run, factsFound: 0, reason: el.reason };
        }
        const cost = costPerLead(st.settings);
        const capErr = capReason(st.settings, st.usage, cost);
        if (capErr) {
          const run: EnrichmentRun = { workspaceId: wsId, id: runId, leadId: c.id, status: 'capped', startedAt: nowIso, finishedAt: nowIso, sourcesTried: [], costInr: 0, error: capErr };
          return { status: 'capped', run, factsFound: 0, reason: capErr };
        }
        const method: SourceMethod = st.settings.allowedSources.includes('website') ? 'website' : st.settings.allowedSources[0]!;
        const companyName = c.company || 'Acme Pumps';
        const companySlug = slug(companyName) || 'acmepumps';
        const baseUrl = `https://${companySlug}.example`;
        const facts: ResolvedFieldFacts[] = [
          makeResolved(makeFact('business_summary', `${companyName} serves commercial clients in ${c.city || 'Delhi NCR'}.`, `${baseUrl}/about`, method, 'high', nowIso, expIso, runId)),
          makeResolved(makeFact('industry', 'Commercial services', `${baseUrl}/`, method, 'medium', nowIso, expIso, runId)),
          makeResolved(makeFact('city', c.city || 'Delhi', `${baseUrl}/contact`, method, 'high', nowIso, expIso, runId)),
          makeResolved(makeFact('website', baseUrl, `${baseUrl}/`, method, 'high', nowIso, expIso, runId)),
          makeResolved(makeFact('business_email', 'info@acmepumps.example', `${baseUrl}/contact`, method, 'high', nowIso, expIso, runId)),
          makeResolved(makeFact('business_phone', '+910000000001', `${baseUrl}/contact`, method, 'medium', nowIso, expIso, runId)),
        ];
        const run: EnrichmentRun = {
          workspaceId: wsId,
          id: runId,
          leadId: c.id,
          status: 'completed',
          startedAt: nowIso,
          finishedAt: nowIso,
          sourcesTried: st.settings.allowedSources.map((m) => ({ method: m, ok: true, factsFound: m === method ? facts.length : 0, costInr: m === 'website' ? 0.1 : m === 'grounded_search' ? 3.0 : 0 })),
          costInr: cost,
          error: null,
        };
        st.usage = {
          ...st.usage,
          dailyRuns: st.usage.dailyRuns + 1,
          monthlyRuns: st.usage.monthlyRuns + 1,
          dailyInr: roundInr(st.usage.dailyInr + cost),
          monthlyInr: roundInr(st.usage.monthlyInr + cost),
        };
        st.recentRuns.unshift(run);
        const existing = st.byLead[c.id] ?? { facts: [], runs: [] };
        existing.facts = facts;
        existing.runs.unshift(run);
        st.byLead[c.id] = existing;
        return { status: 'completed', run, factsFound: facts.length };
      };

      const stateView = (st: EnrichStore): EnrichmentState => ({
        settings: clone(st.settings),
        usage: clone(st.usage),
        recentRuns: clone(st.recentRuns.slice(0, 20)),
        canEdit: true,
      });

      return {
        async get() { await wait(); return stateView(store()); },
        async update(patch: EnrichmentSettingsPatch) {
          await wait();
          const st = store();
          Object.assign(st.settings, patch);
          return stateView(st);
        },
        async preview(input: EnrichmentPreviewRequest) {
          await wait();
          const st = store();
          const targets = resolveTargets(input);
          const perLead = costPerLead(st.settings);
          let eligibleCount = 0;
          const skippedReasons: { leadId: string; name: string; reason: string }[] = [];
          for (const c of targets) {
            if (!st.settings.enabled) { skippedReasons.push({ leadId: c.id, name: c.name, reason: 'Business lookup is turned off for this workspace.' }); continue; }
            if (!st.settings.allowedSources.length) { skippedReasons.push({ leadId: c.id, name: c.name, reason: 'No lookup sources are enabled.' }); continue; }
            const el = isEligible(c);
            if (!el.ok) { skippedReasons.push({ leadId: c.id, name: c.name, reason: el.reason }); continue; }
            eligibleCount++;
          }
          const estimatedCostInr = roundInr(eligibleCount * perLead);
          const wouldExceedCap = st.settings.enabled && eligibleCount > 0 && (
            st.usage.dailyRuns + eligibleCount > st.settings.dailyCapRuns ||
            st.usage.monthlyRuns + eligibleCount > st.settings.monthlyCapRuns ||
            roundInr(st.usage.dailyInr + estimatedCostInr) > st.settings.dailyCapInr ||
            roundInr(st.usage.monthlyInr + estimatedCostInr) > st.settings.monthlyCapInr
          );
          return {
            eligibleCount,
            skippedCount: skippedReasons.length,
            skippedReasons,
            estimatedCostInr,
            usage: clone(st.usage),
            caps: {
              dailyCapRuns: st.settings.dailyCapRuns,
              dailyCapInr: st.settings.dailyCapInr,
              monthlyCapRuns: st.settings.monthlyCapRuns,
              monthlyCapInr: st.settings.monthlyCapInr,
            },
            wouldExceedCap,
          };
        },
        async run(input: EnrichmentPreviewRequest) {
          await wait();
          const st = store();
          const targets = resolveTargets(input);
          const results: { leadId: string; status: EnrichmentRun['status']; factsFound: number; costInr: number; reason?: string }[] = [];
          let completed = 0, skipped = 0, capped = 0, failed = 0, factsFound = 0, totalCostInr = 0;
          for (const c of targets) {
            const res = runOne(c, st);
            results.push({ leadId: c.id, status: res.status, factsFound: res.factsFound, costInr: res.run.costInr, ...(res.reason ? { reason: res.reason } : {}) });
            factsFound += res.factsFound;
            totalCostInr = roundInr(totalCostInr + res.run.costInr);
            if (res.status === 'completed') completed++;
            else if (res.status === 'skipped') skipped++;
            else if (res.status === 'failed') failed++;
            else if (res.status === 'capped') { capped++; break; }
          }
          return {
            results,
            summary: { total: results.length, completed, skipped, capped, failed, factsFound, totalCostInr },
            usage: clone(st.usage),
          };
        },
        async forContact(leadId: string): Promise<ContactEnrichment> {
          await wait();
          const st = store();
          const entry = st.byLead[leadId];
          const facts = clone(entry?.facts ?? []);
          const runs = clone(entry?.runs ?? []);
          return { facts, summary: summaryOf(facts, runs[0]?.finishedAt ?? new Date(nowMs()).toISOString()), runs };
        },
        async enrichContact(leadId: string) {
          await wait();
          const c = data().contacts.find((x) => x.id === leadId);
          if (!c) throw new Error('Person not found');
          const st = store();
          const result = runOne(c, st);
          const entry = st.byLead[leadId];
          const facts = clone(entry?.facts ?? []);
          const runs = clone(entry?.runs ?? []);
          return {
            result,
            facts,
            summary: summaryOf(facts, runs[0]?.finishedAt ?? new Date(nowMs()).toISOString()),
            runs,
          };
        },
        async applyToContact(leadId: string, input: { field: 'business_email' | 'business_phone'; value?: string }) {
          await wait();
          const c = data().contacts.find((x) => x.id === leadId);
          if (!c) throw new Error('Person not found');
          const st = store();
          const entry = st.byLead[leadId];
          const resolved = entry?.facts.find((f) => f.field === input.field);
          if (!resolved) throw new Error('Business detail not found');
          let chosen = String(resolved.primary.value);
          if (input.value) {
            const match = [resolved.primary.value, ...resolved.alternatives.map((a) => a.value)].find((v) => String(v).trim().toLowerCase() === input.value!.trim().toLowerCase());
            if (!match) throw new Error('Business detail not found');
            chosen = String(match);
          }
          if (input.field === 'business_email') c.email = chosen;
          else c.phone = chosen;
          save();
          return { contact: clone(c) };
        },
      };
    })(),
    settings: {
      async get() { await wait(); return clone(data().settings); },
      async update(patch) { await wait(); Object.assign(data().settings, patch); save(); return clone(data().settings); },
      async setPaused(paused) { await wait(); data().settings.paused = paused; for (const a of data().agents) if (paused && a.status === 'running') a.status = 'paused'; save(); },
    },
    chat: {
      async jobs() { await wait(); return []; },
      async setPlanAutonomy() { await wait(); },
      stream(req, signal) { return streamFakeAssistant(req, signal, { chunkDelayMs: opts.chunkDelayMs ?? 18, approvals: data().approvals, decide: (id, d, body) => { const a = data().approvals.find((x) => x.id === id); if (a && a.status === 'pending') { a.status = d === 'approve' ? 'approved' : 'denied'; if (body) a.body = body; for (const f of data().feed) if (f.approvalId === id) f.status = 'done'; save(); } }, createAgent: () => createLeadOutreach(), contacts: data().contacts, workspaceName: db.workspaces.find((w) => w.id === wsId)?.name ?? '', whatsappConnected: data().settings.channels.whatsapp.connected }); },
      threads: {
        async list() { await wait(); return Object.values(chats).map(({ id, title, updatedAt }) => ({ id, title, updatedAt })).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); },
        async get(id) { await wait(); return chats[`${wsId}:${id}`] ? clone(chats[`${wsId}:${id}`]!) : (chats[id] ? clone(chats[id]!) : null); },
        async upsert(t) { chats[t.id] = clone(t); saveChats(); },
        async rename(id, title) { const t = chats[id]; if (t) { t.title = title; saveChats(); } },
        async remove(id) { delete chats[id]; saveChats(); },
      },
      async parseCsv(name, text) {
        await wait();
        const lines = text.split(/\r?\n/).filter((l) => l.trim());
        const split = (l: string) => l.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
        const columns = split(lines[0] ?? name);
        const rows = lines.slice(1, 6).map(split);
        return { columns, rows, total: Math.max(0, lines.length - 1) };
      },
    },
    missions: {
      async list() { await wait(); return [clone(demoMission)]; },
      async get(id) { await wait(); return id === demoMission.id ? clone(demoMission) : null; },
      async act(_id, action) {
        await wait();
        demoMission = { ...demoMission, status: action === 'pause' ? 'paused' : action === 'resume' ? 'running' : 'ended', endedReason: action === 'stop' ? 'stopped_by_owner' : null };
        return clone(demoMission);
      },
      async markDone() { await wait(); return clone(demoMission); },
      async undoChange(_id, changeId) {
        await wait();
        demoMission = { ...demoMission, changes: demoMission.changes?.map((c) => (c.id === changeId ? { ...c, state: 'undone', canUndo: false, result: 'Undone by you. What was already sent stays sent.' } : c)) };
        return clone(demoMission);
      },
    },
    credits: {
      async get(days) {
        await wait();
        const today = new Date().toISOString().slice(0, 10);
        return {
          days, from: today, to: today, balance: 4210.5, added: 5000, corrected: 0, usedEver: 789.5, usedInPeriod: 789.5, notPriced: 0,
          items: [
            { sku: 'voice.call', label: 'Call time', unit: 'second', count: 12, quantity: 540, credits: 450, paidBy: 'credits' as const },
            { sku: 'whatsapp.cloud', label: 'WhatsApp message (official)', unit: 'message', count: 25, quantity: 25, credits: 250, paidBy: 'credits' as const },
            { sku: 'email.send', label: 'Email sent', unit: 'message', count: 40, quantity: 40, credits: 80, paidBy: 'credits' as const },
            { sku: 'ai.llm', label: 'AI work', unit: 'token', count: 63, quantity: 81000, credits: 9.5, paidBy: 'credits' as const },
          ],
          agents: [{ name: 'Lead outreach', credits: 620 }, { name: 'Not from an agent', credits: 169.5 }],
          daily: [{ day: today, credits: 789.5 }],
          history: [{ at: new Date().toISOString(), kind: 'added' as const, credits: 5000, note: 'Starting credits' }],
        };
      },
    },
    calls: {
      async list() {
        await wait();
        return {
          items: [],
          nextCursor: null,
          summary: {
            callsMade: 0,
            answered: 0,
            answeredShare: 0,
            avgAnsweredSec: 0,
            totalConnectedMinutes: 0,
            byDay: [],
            answeredDefinition: 'A call is counted as answered when the person picked up and the call reached a connected outcome (not voicemail, busy, no answer, or failed).',
          },
        };
      },
      async get() { await wait(); return null; },
      async exportCsv() { await wait(); return 'id,started_at,person,phone_masked,agent,step,outcome,duration_sec'; },
    },
  };
}
