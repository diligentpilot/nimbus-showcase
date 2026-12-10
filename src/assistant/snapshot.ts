import { snapshotLines, type Job } from './jobs.js';
import type { GtmRepo } from './repo.js';
import type { AssistantServices } from './services.js';
import type { VoiceStatus } from '../voice/profiles.js';
import { warningLine, type WarningRow } from '../sending.js';

// The workspace snapshot: a few lines of COUNTS the server builds from the tenant-scoped repo and puts in the system context every turn, so
// most questions ("is my agent ready?", "how many people?") need no tool call. Counts and fixed labels only: no person, company or agent
// name, no message text, no address, no secret. That is also why it is trusted: nothing a lead or an importer wrote can reach it.

export interface Snapshot { text: string; facts: SnapshotFacts }
export interface SnapshotFacts {
  people: number; byStatus: Record<string, number>;
  channels: { whatsapp: ChannelState; email: ChannelState; voice: ChannelState };
  agents: { status: string; autonomy: string; n: number }[];
  waiting: { drafts: number; handoffs: number; parked: number };
  /** People whose next agent message a sending rule is holding until later. */
  held: number;
  lastActivityAt: string | null;
  /** More WhatsApp messages the number can safely send today (null = unknown or no limit). */
  whatsappSafeToday: number | null;
}
export type ChannelState = 'connected' | 'waiting' | 'not_connected';

export interface SnapshotInput {
  repo: GtmRepo;
  services: AssistantServices;
  /** The workspace's live channels (dryRun = not connected). Absent when no runtime is wired. */
  channels?: () => Promise<{ dryRun: Record<'email' | 'whatsapp' | 'voice', boolean> }>;
  /** Voice from the workspace's voice profiles (customer workspaces). Absent: voice follows `channels`. */
  voice?: () => Promise<VoiceStatus>;
  /** How many more each channel can safely send today (WhatsApp ramp by number age, email inbox cap). Absent when no runtime is wired. */
  capacity?: () => Promise<{ whatsapp: { cap: number | null; sent: number; remaining: number | null; pausedReason?: string }; email: { cap: number | null; remaining: number | null } }>;
  /** Tool calls parked for the owner in this workspace. */
  parkedCount?: () => Promise<number> | number;
  now: Date;
  /** The signed-in person (for their open plan). */
  userId?: string;
  /** The open jobs of this conversation (the job ledger, unit 6.7). */
  jobs?: () => Promise<Job[]>;
  /** The workspace's sending mode and the heads-ups from the last 24 hours (free mode). */
  sending?: () => Promise<{ mode: 'free' | 'guarded'; honorOptOuts: boolean; warnings: WarningRow[] }>;
}

/** Voice in one clause: profile names and counts only (call voice_status for numbers and the last problem). */
function voiceSnapshot(v: VoiceStatus): string {
  if (v.state === 'none') return 'not set up yet (our team enables it): a plan with a call step cannot place calls';
  if (v.state === 'incomplete') return 'set up but not finished by our team yet: no calls go out until it is';
  const names = v.profiles.map((p) => `${p.name}${p.isDefault ? ' (default)' : ''}`).join(', ');
  return `live, managed by the team (voice agents: ${names}; ${v.queuedToday} calls queued today${v.failuresToday ? `, ${v.failuresToday} problems` : ''})`;
}

const STATUS_LABEL: Record<string, string> = { NEW: 'new', ACTIVE: 'active', BOOKED: 'booked', DNC: 'do not contact', COMPLETED: 'completed' };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const CHANNEL_WORD: Record<ChannelState, string> = { connected: 'connected', waiting: 'waiting (phone not linked yet)', not_connected: 'not connected' };

export async function buildSnapshot(i: SnapshotInput): Promise<Snapshot | null> {
  try {
    const c = await i.repo.snapshotCounts(i.now);
    const dry = (await i.channels?.())?.dryRun;
    const pairing = i.services.whatsappPairing?.(i.repo.workspaceId);
    const wa: ChannelState = pairing === 'waiting' ? 'waiting' : pairing === 'connected' || (dry && !dry.whatsapp) ? 'connected' : 'not_connected';
    const vs = await i.voice?.().catch(() => undefined);
    const channels = { whatsapp: wa, email: (dry && !dry.email ? 'connected' : 'not_connected') as ChannelState, voice: (vs ? (vs.state === 'ready' ? 'connected' : 'not_connected') : dry && !dry.voice ? 'connected' : 'not_connected') as ChannelState };
    const voiceWords = vs ? voiceSnapshot(vs) : channels.voice === 'connected' ? 'live, managed by the team' : 'not set up yet (our team enables it)';
    const parked = Number((await i.parkedCount?.()) ?? 0);
    const safe = await i.capacity?.().catch(() => undefined);
    const facts: SnapshotFacts = { people: c.total, byStatus: c.byStatus, channels, agents: c.agents, waiting: { drafts: c.pendingDrafts, handoffs: c.openHandoffs, parked }, held: c.heldMessages, lastActivityAt: c.lastActivityAt, whatsappSafeToday: safe?.whatsapp.remaining ?? null };
    const status = Object.entries(c.byStatus).filter(([, n]) => n > 0).map(([k, n]) => `${STATUS_LABEL[k] ?? k.toLowerCase()} ${n}`).join(', ');
    const nAgents = c.agents.reduce((a, x) => a + x.n, 0);
    const agents = nAgents ? `${plural(nAgents, 'agent')}: ${c.agents.map((a) => `${a.n} ${a.status} (${a.autonomy === 'acts_alone' ? 'acts alone' : 'asks first'})`).join(', ')}` : 'none yet';
    const total = c.pendingDrafts + c.openHandoffs + parked;
    const sending = await i.sending?.().catch(() => undefined);
    const free = sending?.mode === 'free';
    let plan = '';
    const dr = i.userId ? await i.repo.openDraft(i.userId, i.now) : null;
    if (dr) {
      const miss: string[] = [];
      if (dr.channels.includes('whatsapp') && channels.whatsapp !== 'connected') miss.push('WhatsApp is not connected');
      if (dr.channels.includes('email') && channels.email !== 'connected') miss.push('email is not connected');
      let cold = 0, gone = 0;
      for (const id of dr.leadIds) { const l = await i.repo.getLead(id); if (!l) gone++; else if (!free && l.consent === 'cold' && dr.channels.some((x) => x !== 'email')) cold++; }
      if (cold) miss.push(`${plural(cold, 'person', 'people')} not yet confirmed as someone who knows the business (ask with confirm_existing_contact)`);
      if (gone) miss.push(`${plural(gone, 'person', 'people')} no longer in the list`);
      plan = `- Open plan: draft ${dr.id}. ${miss.length ? `Still missing: ${miss.join('; ')}.` : 'Nothing missing: preview it (test_run_agent) then launch_agent.'} Continue from here; do not call propose_agent again unless the owner changes the plan.\n`;
    }
    const text = [
      'WORKSPACE SNAPSHOT (trusted server data: counts only, taken at the start of this turn; call a tool only for names, details or fresher numbers):',
      `- People: ${c.total}${status ? ` (${status})` : ''}.`,
      `- Channels: WhatsApp ${CHANNEL_WORD[channels.whatsapp]}; email ${CHANNEL_WORD[channels.email]}; voice ${voiceWords}.`,
      `- Agents: ${agents}.`,
      ...(safe && free && (wa === 'connected' || safe.whatsapp.sent > 0) ? [`- WhatsApp today: ${safe.whatsapp.sent} sent; a typical safe level for this number is about ${safe.whatsapp.cap ?? 'unknown'} a day (information only, nothing is held back)${safe.whatsapp.pausedReason ? `. WhatsApp is paused (${safe.whatsapp.pausedReason}); the owner has a Resume button` : ''}.`] : []),
      ...(safe && !free && (wa === 'connected' || safe.whatsapp.sent > 0) ? [`- Sending capacity: ${safe.whatsapp.pausedReason ? `WhatsApp is paused (${safe.whatsapp.pausedReason}).` : `your WhatsApp number can safely send ${safe.whatsapp.remaining} more today${safe.whatsapp.cap !== null ? ` (up to ${safe.whatsapp.cap} a day, growing as the number ages)` : ''}`}${safe.email.remaining !== null ? `; the email inbox ${safe.email.remaining} more` : ''}. Agents pace each person by their plan; if more people are due than that, the rest are spread over the next sending windows, in order.`] : []),
      ...(plan ? [plan.trimEnd()] : []),
      ...(free ? [`- Sending mode: FREE. Nothing is blocked for consent, do-not-disturb, hours or limits; the owner is responsible and was told once. ${sending!.honorOptOuts ? 'People who asked to stop are still left out (the owner can change that).' : 'Honouring opt-outs is OFF: people who asked to stop are messaged too (the owner chose that).'}${sending!.warnings.length ? ` Heads-ups in the last 24 hours: ${warningLine(sending!.warnings)}. Mention at most once, briefly, as a statement; never as a question that waits for an answer.` : ''}`] : []),
      ...snapshotLines(await i.jobs?.().catch(() => [] as Job[]) ?? []),
      ...(c.heldMessages ? [`- Held by sending rules: ${plural(c.heldMessages, 'person', 'people')} waiting until later. Before saying when anything goes out, call get_agent and read nextSend.`] : []),
      `- Waiting for the owner: ${total === 0 ? 'nothing' : [c.pendingDrafts && plural(c.pendingDrafts, 'draft message'), c.openHandoffs && plural(c.openHandoffs, 'person', 'people') + ' to take over', parked && plural(parked, 'action') + ' to approve'].filter(Boolean).join(', ')}.`,
      `- Last activity: ${c.lastActivityAt ?? 'none yet'}.`,
    ].join('\n');
    return { text, facts };
  } catch { return null; } // the snapshot is a speed-up: never a reason to fail a turn
}
