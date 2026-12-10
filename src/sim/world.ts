// THE PRETEND WORLD (unit 12): simulated people and a fast clock around the real engine, step runner, intake, reply queue and send rules.
// It cannot send: it makes its own in-memory database and its own fake channels, and takes no database, key or address from outside.
// A restart throws away everything held in memory and keeps the database. A crash dies after the provider accepted a message and before
// that was recorded. The same seed tells the same story.
import { openDb, type Db } from '../db.js';
import { Engine } from '../engine.js';
import { DEFAULT_SCHEDULE, DEFAULT_STOP_RULES, normalizeSteps, toolsForChannels } from '../agents/model.js';
import { enrollLeads, runAgents } from '../agents/runner.js';
import { getAgent, getSteps, insertAgent } from '../agents/store.js';
import type { LLM } from '../llm/types.js';
import { recordAck } from '../sending.js';
import { acceptInbound, processInbound } from '../messaging/intake.js';
import { backgroundContext } from '../assistant/background-context.js';
import { missionFinder } from '../assistant/mission-research.js';
import type { AssistantServices } from '../assistant/services.js';
import { MISSION_TOOLS } from '../assistant/tools/missions.js';
import { getMission, missionDetail, settle } from '../missions/store.js';
import { runTeam } from '../missions/team.js';
import { undoChange, type UndoResult } from '../missions/changes.js';
import type { ProspectCandidate } from '../prospecting/types.js';
import { runReplies } from '../replies/run.js';
import { saveSetting } from '../replies/store.js';
import { scoped, type ScopedDb } from '../tenancy/scope.js';
import type { ChannelAdapter, Lead, SendResult } from '../types.js';

export type Persona = 'interested' | 'asks_price' | 'books' | 'silent' | 'out_of_office' | 'asks_to_stop' | 'bounces'
  | 'call_interested' | 'call_not_interested' | 'call_no_answer' | 'call_wrong_number';
type SimChannel = 'email' | 'whatsapp' | 'voice';
export interface SimPerson { id: string; name: string; email: string; persona: Persona }
export type SimStep = string | { kind: 'email' | 'whatsapp' | 'voice'; text: string; timing?: string };
export interface Delivery { at: string; leadId: string; name: string; channel: SimChannel; kind: 'step' | 'reply'; body: string }
export interface WorldReport {
  deliveries: Delivery[]; restarts: number;
  /** Things that must never happen. Empty is the pass mark. */ problems: string[];
  /** Sends we cannot confirm: never repeated, the owner is asked. */ unconfirmed: { leadId: string }[];
  handoffs: { leadId: string; reason: string }[]; bookings: string[];
}
export interface PretendWorld {
  addPerson(name: string, persona: Persona): Promise<SimPerson>;
  startResponder(): Promise<void>;
  /** Plans and approves an email mission through Nimbus's own mission tools. Its people come from a pretend business search. */
  startMission(o: { name: string; target: number; deadlineInDays?: number; audienceCap: number; steps: SimStep[]; businesses: { name: string; persona: Persona; /** Listed with a phone number and no website. */ phoneOnly?: boolean }[] }): Promise<string>;
  mission(id: string): Promise<Awaited<ReturnType<typeof missionDetail>>>;
  searches(): number;
  reviewCalls(): number;
  /** The owner presses Undo on one of the mission's changes. */
  undo(missionId: string, changeId: number): Promise<UndoResult>;
  launchEmailAgent(o: { name: string; steps: string[] }): Promise<string>;
  /** The process dies on the next send of this kind (any, when left out), to this person when one is named. */
  crashOnNextSend(kind?: Delivery['kind'], name?: string): void;
  restart(): void;
  run(o: { days: number; stepMinutes?: number }): Promise<void>;
  deliverTwiceForTest(leadId: string): Promise<void>;
  report(): Promise<WorldReport>;
  close(): Promise<void>;
}

const WS = 'ws_sim';
const START = '2026-11-02T05:00:00.000Z'; // Monday 10:30 in India
const SAID: Partial<Record<Persona, { text: string; subject?: string; headers?: Record<string, string> }>> = {
  interested: { text: 'Yes, I am interested. Tell me more.' },
  asks_price: { text: 'How much does it cost?' },
  out_of_office: { text: 'I am away until next week.', subject: 'Out of office', headers: { 'auto-submitted': 'auto-replied' } },
  asks_to_stop: { text: 'Please stop emailing me.' },
};

/** Stands in for the model that writes replies: it knows no price, so a price question goes to the owner. */
const replyModel: LLM = {
  async generate(req: unknown) {
    const decision = JSON.stringify(req).includes('You just spoke with them on the phone') ? { action: 'reply', body: 'Good talking just now. Shall I send a time to meet?' }
      : JSON.stringify(req).includes('How much does it cost')
      ? { action: 'ask_owner', question: 'What should I say it costs?', holding: 'Let me check that and come back to you.' }
      : { action: 'reply', body: 'Glad to hear it. Which day suits you?' };
    return { text: JSON.stringify(decision), toolCalls: [] };
  },
};

function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export async function openPretendWorld(o: { seed?: number; start?: Date; /** What the pretend reviewer suggests when asked (none: no change). */ review?: Record<string, unknown> } = {}): Promise<PretendWorld> {
  let searches = 0; let reviews = 0;
  const listed: { name: string; persona: Persona; domain: string | null; phone: string | null }[] = [];
  const heard = new Map<string, number>(); // written messages each caller has had
  const model: LLM = {
    async generate(req) {
      if (!req.system.includes('mission reviewer')) return replyModel.generate(req);
      reviews++;
      return { text: JSON.stringify(o.review ?? { change: 'none', reason: 'nothing small would help' }), toolCalls: [] };
    },
  };
  const base = await openDb(); // no path: in memory, gone when closed
  await base.query(`INSERT INTO workspaces (id, name, slug) VALUES ($1,'Pretend business','pretend')`, [WS]);
  const rng = seeded(o.seed ?? 1);
  let now = (o.start ?? new Date(START)).getTime();
  let engine!: Engine; let sdb!: ScopedDb;
  let crashOn: Delivery['kind'] | 'any' | null = null; let crashFor: string | null = null; let died: (() => void) | null = null; let restarts = 0; let closed = false;
  const people = new Map<string, SimPerson>();
  const deliveries: Delivery[] = [];
  const stepTexts: string[] = [];
  const reacted = new Set<string>();
  const pending: { at: number; order: number; leadId: string; what: 'react' | 'call' }[] = [];
  const stoppedAt = new Map<string, number>(); const bouncedAt = new Map<string, number>(); // index of the first delivery that must not exist
  let order = 0;

  const later = (leadId: string, what: 'react' | 'call') => pending.push({ at: now + (30 + Math.floor(rng() * 300)) * 60_000, order: order++, leadId, what });
  async function deliver(channel: SimChannel, lead: Lead, body: string): Promise<SendResult> {
    const kind: Delivery['kind'] = channel === 'voice' || stepTexts.some((t) => body.startsWith(t)) ? 'step' : 'reply';
    const person = await personOf(lead.id);
    if (channel === 'whatsapp' && person?.persona === 'call_wrong_number') return { ok: false, error: 'this number is not on WhatsApp' };
    deliveries.push({ at: new Date(now).toISOString(), leadId: lead.id, name: person?.name ?? lead.name, channel, kind, body });
    if (person) {
      if (channel === 'voice') later(lead.id, 'call');
      else if (person.persona === 'call_interested') { const n = (heard.get(lead.id) ?? 0) + 1; heard.set(lead.id, n); if (n <= 2) later(lead.id, 'react'); }
      else if (!person.persona.startsWith('call_') && person.persona !== 'silent' && !reacted.has(lead.id)) { reacted.add(lead.id); later(lead.id, 'react'); }
    }
    if ((crashOn === 'any' || crashOn === kind) && (!crashFor || crashFor === person?.name)) { crashOn = null; died?.(); return new Promise<SendResult>(() => undefined); } // accepted, then the process is gone
    return { ok: true, externalId: `sim-${deliveries.length}` };
  }
  const adapter: ChannelAdapter & { dryRun: boolean } = { channel: 'email', dryRun: true, send: (lead, msg) => deliver('email', lead, msg.body), placeCall: async () => ({ ok: false, error: 'not a phone' }) };
  const whatsapp: ChannelAdapter & { dryRun: boolean } = { channel: 'whatsapp', dryRun: true, send: (lead, msg) => deliver('whatsapp', lead, msg.body), placeCall: async () => ({ ok: false, error: 'not a phone' }) };
  const voice: ChannelAdapter & { dryRun: boolean } = { channel: 'voice', dryRun: true, send: async () => ({ ok: false, error: 'calls only' }), placeCall: (lead, objective) => deliver('voice', lead, String(objective)) };

  /** The call result arrives the way the voice provider reports it. */
  async function callResult(leadId: string) {
    const p = people.get(leadId)!;
    // the provider hands back what it was given, even when we died before writing the call down
    const agent = (await sdb.query<{ agent: string }>(`SELECT split_part(send_key, ':', 2) AS agent FROM outbound_messages WHERE workspace_id=$WS AND lead_id=$1 AND channel='voice' ORDER BY created_at DESC LIMIT 1`, [leadId]))[0]?.agent;
    const answered = p.persona === 'call_interested' || p.persona === 'call_not_interested';
    const interest = p.persona === 'call_interested' ? 'interested' : p.persona === 'call_not_interested' ? 'not_interested' : undefined;
    await engine.handleCallEnded({
      leadId, answered, durationSec: answered ? 60 : 0, transcript: !answered ? '' : interest === 'interested' ? 'agent: Hello.\nuser: Yes, tell me more.' : 'agent: Hello.\nuser: No thank you.',
      meta: { outcome: answered ? 'answered' : p.persona === 'call_wrong_number' ? 'failed' : 'no_answer', ...(agent ? { agentId: agent } : {}), ...(interest ? { variables: { interest } } : {}) },
    });
  }

  function boot() {
    // a new object for the database: queues remembered per database or engine start empty, as after a real restart
    const db: Db = { query: (sql, params) => base.query(sql, params), exec: (sql) => base.exec(sql), close: () => base.close() };
    engine = new Engine({ db, workspaceId: WS, adapters: { email: adapter, whatsapp, voice }, replyModel: model, playbook: 'We help local businesses arrange visits.', now: () => new Date(now) });
    sdb = scoped(db, WS);
  }
  boot();

  /** Someone the world did not add itself (found by the search) gets the personality of their business. */
  async function personOf(leadId: string): Promise<SimPerson | undefined> {
    const known = people.get(leadId);
    if (known) return known;
    const lead = await engine.getLead(leadId);
    const b = listed.find((x) => (x.domain && lead?.email === `info@${x.domain}`) || (x.phone && lead?.phone === x.phone));
    if (!lead || !b) return undefined;
    const person: SimPerson = { id: leadId, name: b.name, email: lead.email ?? '', persona: b.persona };
    people.set(leadId, person);
    return person;
  }

  async function react(leadId: string) {
    const person = people.get(leadId)!;
    if (person.persona === 'books') { await engine.markBooked(leadId, new Date(now + 3 * 86_400_000).toISOString(), 'webhook'); return; }
    if (person.persona === 'bounces') {
      await engine.suppress(person.email, 'email', 'email bounced (pretend world)');
      await engine.log(leadId, 'note', 'email', 'system', { text: 'Email bounced; address suppressed.' });
      bouncedAt.set(leadId, deliveries.length);
      return;
    }
    const lead = (await engine.getLead(leadId))!;
    if (person.persona === 'call_interested') {
      if ((heard.get(leadId) ?? 0) > 1) { await engine.markBooked(leadId, new Date(now + 3 * 86_400_000).toISOString(), 'webhook'); return; }
    }
    const said = person.persona === 'call_interested' ? { text: 'Yes, Tuesday works for me.' } : SAID[person.persona]!;
    const via = deliveries.filter((d) => d.leadId === leadId && d.channel !== 'voice').at(-1)?.channel ?? 'email';
    await acceptInbound(engine, via === 'whatsapp' ? { channel: 'whatsapp', phone: lead.phone ?? undefined, providerMessageId: `in-${leadId}-${now}`, text: said.text } : { channel: 'email', email: person.email, providerMessageId: `in-${leadId}-${now}`, ...said });
    if (person.persona === 'asks_to_stop') { await processInbound(engine); stoppedAt.set(leadId, deliveries.length); }
  }

  /** A pretend business directory: every listed business has a website that shows one email address. */
  const services: AssistantServices = {
    prospecting: {
      resolveSource: async () => ({
        sourceKind: 'fake' as const, keySource: 'server' as const,
        source: {
          name: 'pretend', source: 'fake' as const,
          async search() {
            searches++;
            const candidates: ProspectCandidate[] = listed.map((b, i) => ({ name: b.name, address: null, city: 'Pune', state: null, phone: b.phone, website: b.domain ? `https://${b.domain}` : null, sourceId: `biz-${i}`, sourceUrl: null, categories: ['clinic'], rawMatchHints: { fetchedAt: new Date(now).toISOString(), durableIdOnly: false, expiresAt: new Date(now + 86_400_000).toISOString() } }));
            return { candidates, nextPageToken: null, costInr: 0, pagesFetched: 1, source: 'fake' as const };
          },
        },
      }),
      llm: { async generate() { return { text: JSON.stringify({ match: 'yes', reason: 'A clinic.', confidence: 'high' }), toolCalls: [] }; } },
      fetchSiteFn: async (website: string) => { const host = new URL(website).host; return [{ url: `${website}/contact`, title: '', description: '', text: `Write to us: info@${host}` }]; },
    },
  };

  const tool = (name: string) => MISSION_TOOLS.find((t) => t.name === name)!;
  const asOwner = () => backgroundContext({ db: engine.db, engine, userId: 'owner', role: 'owner', services, now: () => new Date(now) });

  /** What happened, then the server's own order of work. */
  async function tick() {
    pending.sort((a, b) => a.at - b.at || a.order - b.order);
    while (pending[0] && pending[0].at <= now) { const next = pending.shift()!; await (next.what === 'call' ? callResult(next.leadId) : react(next.leadId)); }
    await processInbound(engine);
    await runReplies(engine);
    await runAgents(engine, { rng });
    await runTeam(engine, { find: missionFinder({ db: engine.db, services, now: () => new Date(now) }, engine) });
    await engine.runDueWakeups();
  }

  function restart() { restarts++; boot(); }

  return {
    async addPerson(name, persona) {
      const n = people.size + 1;
      const id = `sim-${String(n).padStart(3, '0')}`;
      const email = `person${n}@example.com`;
      await engine.createLead({ id, name, email, consent: 'inbound', wakeAt: null });
      const person = { id, name, email, persona };
      people.set(id, person);
      return person;
    },
    async startResponder() {
      await saveSetting(sdb, { agentId: null, enabled: true, audience: 'everyone', newPeoplePerDay: 200, autonomy: 'acts_alone', instructions: '', channels: ['email'], bookingLink: null }, new Date(now));
    },
    async launchEmailAgent({ name, steps }) {
      const plan = normalizeSteps(steps.map((text, i) => ({ text, kind: 'email' as const, timing: `Day ${i * 2 + 1}` })));
      if (!plan.ok) throw new Error(plan.error);
      stepTexts.push(...steps);
      const id = 'ag_sim';
      await insertAgent(sdb, { id, name, template: 'follow_up', status: 'running', autonomy: 'acts_alone', goal: name, schedule: DEFAULT_SCHEDULE, channels: ['email'], allowedTools: toolsForChannels(['email']), stopRules: DEFAULT_STOP_RULES, budgetInr: 500 }, plan.steps, new Date(now));
      await enrollLeads(engine, (await getAgent(sdb, id))!, await getSteps(sdb, id), [...people.keys()]);
      return id;
    },
    async startMission(m) {
      await base.query(`INSERT INTO users (id, email, email_norm) VALUES ('owner','owner@example.com','owner@example.com') ON CONFLICT DO NOTHING`);
      await base.query(`INSERT INTO memberships (workspace_id, user_id, role) VALUES ($1,'owner','owner') ON CONFLICT DO NOTHING`, [WS]);
      await recordAck(base, WS, { userId: 'owner', role: 'owner', at: new Date(now) }); // the pretend owner has accepted the responsibility note
      const steps = m.steps.map((x) => (typeof x === 'string' ? { kind: 'email' as const, text: x, timing: undefined } : x));
      listed.push(...m.businesses.map((b, i) => {
        const n = listed.length + i + 1;
        const byPhone = b.phoneOnly || b.persona.startsWith('call_');
        // a reserved ending and a made-up number block: neither can reach anyone from here (there is no network)
        return { name: b.name, persona: b.persona, domain: byPhone ? null : `clinic${n}.pretend.test`, phone: byPhone ? `+9198765${String(40000 + n)}` : null };
      }));
      stepTexts.push(...steps.map((x) => x.text));
      const propose = tool('propose_mission'); const launch = tool('launch_mission');
      const deadline = m.deadlineInDays ? new Date(now + m.deadlineInDays * 86_400_000).toISOString().slice(0, 10) : undefined;
      const planned = (await propose.execute(propose.input.parse({
        name: m.name, outcome: { kind: 'bookings', label: 'meetings booked' }, target: m.target, ...(deadline ? { deadline } : {}), audience: 'Clinics in Pune', audienceCap: m.audienceCap,
        closedWhen: 'they book a meeting', find: { query: 'dental clinics', location: 'Pune' }, window: { from: '00:00', to: '23:59', days: 'every_day' },
        steps: steps.map((x, i) => ({ text: x.text, kind: x.kind, ...(x.kind === 'email' ? { subject: i ? 'A second note' : 'A short hello' } : {}), ...(x.timing ?? (i ? 'Day 3' : '') ? { timing: x.timing ?? 'Day 3' } : {}) })),
      }), asOwner())) as { missionId: string };
      await launch.execute(launch.input.parse({ missionId: planned.missionId }), asOwner());
      return planned.missionId;
    },
    async mission(id) { return missionDetail(sdb, await settle(sdb, (await getMission(sdb, id))!, new Date(now)), new Date(now)); },
    searches: () => searches,
    reviewCalls: () => reviews,
    undo: (missionId, changeId) => undoChange(sdb, missionId, changeId, new Date(now)),
    crashOnNextSend(kind, name) { crashOn = kind ?? 'any'; crashFor = name ?? null; },
    restart,
    async run({ days, stepMinutes = 20 }) {
      const until = now + days * 86_400_000;
      while (now < until) {
        const death = new Promise<'died'>((resolve) => { died = () => resolve('died'); });
        if ((await Promise.race([tick(), death])) === 'died') restart();
        died = null;
        now += stepMinutes * 60_000;
      }
    },
    async deliverTwiceForTest(leadId) {
      const lead = (await engine.getLead(leadId))!;
      for (let i = 0; i < 2; i++) await adapter.send(lead, { body: 'The same words' });
    },
    async report() {
      const problems: string[] = [];
      const seen = new Set<string>();
      deliveries.forEach((d, i) => {
        const who = people.get(d.leadId)?.name ?? d.leadId;
        const key = `${d.leadId}\u0000${d.body}`;
        if (seen.has(key)) problems.push(`${who} got the same message twice: ${d.body.slice(0, 60)}`);
        seen.add(key);
        if (i >= (stoppedAt.get(d.leadId) ?? Infinity)) problems.push(`${who} was messaged after asking us to stop`);
        if (i >= (bouncedAt.get(d.leadId) ?? Infinity)) problems.push(`${who} was messaged after their address bounced`);
      });
      const unconfirmed = await sdb.query<{ leadId: string }>(`SELECT lead_id AS "leadId" FROM outbound_messages WHERE workspace_id=$WS AND state IN ('unknown','sending') ORDER BY lead_id`);
      const handoffs = await sdb.query<{ leadId: string; reason: string }>(`SELECT lead_id AS "leadId", reason FROM handoffs WHERE workspace_id=$WS ORDER BY id`);
      const bookings = (await sdb.query<{ id: string }>(`SELECT id FROM leads WHERE workspace_id=$WS AND status='BOOKED' ORDER BY id`)).map((r) => r.id);
      return { deliveries: [...deliveries], restarts, problems, unconfirmed, handoffs, bookings };
    },
    async close() { if (closed) return; closed = true; await base.close(); },
  };
}
