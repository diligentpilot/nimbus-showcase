/** Instagram and Facebook are each their own channel; both answer only people who wrote or commented first. */
export const SOCIAL_CHANNELS = ['instagram', 'facebook'] as const;
export type SocialChannel = (typeof SOCIAL_CHANNELS)[number];
export const isSocial = (c: unknown): c is SocialChannel => (SOCIAL_CHANNELS as readonly unknown[]).includes(c);
export const SOCIAL_NAME: Record<SocialChannel, string> = { instagram: 'Instagram', facebook: 'Facebook' };
export type Channel = 'email' | 'whatsapp' | 'voice' | SocialChannel;
export type LeadStatus = 'NEW' | 'ACTIVE' | 'BOOKED' | 'DNC' | 'COMPLETED';

export interface Lead {
  id: string;
  name: string;
  company: string | null;
  email: string | null;
  phone: string | null; // E.164, e.g. +919876543210
  status: LeadStatus;
  attrs: Record<string, unknown>; // enrichment + anything imported
  consent: 'inbound' | 'existing_contact' | 'cold' | 'owner_provided'; // where the lead came from (owner_provided: the owner said who to message; recorded in free sending mode)
  createdAt: string;
}

export type EventKind =
  | 'lead_created'
  | 'message_sent'
  | 'message_received'
  | 'call_placed'
  | 'call_queued'
  | 'call_ended'
  | 'decision'
  | 'policy_block'
  | 'policy_warning'
  | 'approval_pending'
  | 'dnc'
  | 'booked'
  | 'wake'
  | 'handoff'
  | 'research'
  | 'note'
  | 'error';

export interface LeadEvent {
  id: number;
  leadId: string;
  ts: string;
  kind: EventKind;
  channel: Channel | null;
  direction: 'in' | 'out' | 'system';
  payload: Record<string, unknown>;
}

// What an agent may ask the system to do. Agents only ever produce Actions;
// the engine runs each one through the policy layer before executing it.
export type Action =
  | {
      type: 'send_message'; channel: 'email' | 'whatsapp' | SocialChannel; intent: string; subject?: string; body?: string;
      pills?: string[]; // short tappable buttons under a social direct message
      tag?: string; // inbound cadence step id (logged on the event so the cadence can tell which steps are done)
      // If policy blocks this (e.g. WhatsApp throttle), run this instead rather than stalling. Still policy-checked.
      fallback?: { channel: 'email'; intent: string; subject?: string; body?: string };
    }
  | { type: 'place_call'; objective: string; tag?: string }
  | { type: 'schedule_wake'; at: string; reason: string } // ISO time
  | { type: 'escalate'; note: string } // request a human handoff (one open per lead; pauses this lead's automation until a human resolves it)
  | { type: 'mark_dnc'; reason: string }
  | { type: 'complete'; reason: string }; // end of cadence, no response

export interface Decision {
  actions: Action[];
  rationale: string;
}

export interface LeadContextEnrichmentFact {
  field: string;
  value: unknown;
  confidence: 'low' | 'medium' | 'high';
  sourceUrl: string;
  method: string;
}

export interface LeadContext {
  lead: Lead;
  timeline: LeadEvent[]; // oldest first
  now: string; // ISO
  stepsDone: { email: number; whatsapp: number; voice: number };
  channelsAvailable: Channel[]; // channels the policy layer would currently allow for this lead
  playbook: string; // client playbook / tone / offer text
  touchTags?: string[]; // tags of cadence steps already issued (sent, called, or queued for approval)
  research?: ResearchBrief; // company research done once before the first decision (absent if skipped/failed)
  enrichment?: LeadContextEnrichmentFact[]; // threshold-meeting, non-expired public business facts
}

// Public-business research on the lead's COMPANY only (never the person). See docs/RESEARCH.md.
export interface ResearchBrief {
  companySummary: string;
  whatTheyDo: string;
  recentSignals: { text: string; sourceUrl: string }[];
  likelyPainPoints: string[];
  personalizationHooks: string[];
  doNotMention: string[];
  confidence: 'low' | 'medium' | 'high';
  sources: { url: string; title: string }[];
  researchedAt: string; // ISO
}
export type Researcher = (lead: Lead) => Promise<ResearchBrief | null>;

export type Intent = 'dnc' | 'interested' | 'booked' | 'objection' | 'not_now' | 'unclear';

export interface TriageResult {
  intent: Intent;
  note: string;
}

// Agent function signatures: the contract the agents/ folder implements.
export type Strategist = (ctx: LeadContext) => Promise<Decision>;
export type Triage = (text: string, channel: Channel, ctx: LeadContext) => Promise<TriageResult>;
export type Writer = (
  ctx: LeadContext,
  action: Extract<Action, { type: 'send_message' }>,
) => Promise<{ subject?: string; body: string }>;

export interface SendResult {
  ok: boolean;
  externalId?: string;
  error?: string;
  // Email only: the provider refused THIS recipient (invalid, blocked or suppressed). The engine suppresses the address.
  recipientRefused?: boolean;
  uncertain?: boolean; // the message may have gone out
  pillsDropped?: boolean; // the words went out, the platform would not take the buttons
}

// Every channel implements this. Inbound webhooks are normalised by the
// channel module and passed to Engine.handleInbound.
export interface ChannelAdapter {
  channel: Channel;
  dryRun?: boolean; // true for adapters that only record (FakeAdapter): events from them are marked dryRun
  meterSku?: string; // set when this adapter is billed differently from the channel's usual SKU (see src/credits/skus.ts)
  send(lead: Lead, msg: { subject?: string; body: string; pills?: string[] }): Promise<SendResult>;
  // voice only
  placeCall?(lead: Lead, objective: string, ctx: LeadContext): Promise<SendResult>;
}

// Answers captured by the voice agent on an inbound enquiry call (see src/qualification.ts).
export interface Qualification {
  summary?: string;
  interestLevel?: 'high' | 'medium' | 'low' | 'none' | 'unknown';
  budget?: string;
  timeline?: string;
  notes?: string;
  capturedAt?: string;
}

// A request for a human ("Needs you"). At most one is open per lead; while open, that lead's automation is paused.
export interface Handoff {
  id: number;
  leadId: string;
  reason: string;
  summary: string;
  status: 'open' | 'resolved';
  resolution: 'resume' | 'booked' | 'closed' | 'dnc' | null;
  createdAt: string;
  resolvedAt: string | null;
}
export type HandoffResolution = 'resume' | 'booked' | 'closed' | 'dnc';
