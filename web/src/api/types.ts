/** Domain types shared by the API client, mock backend and screens. They mirror the planned /api/v1 JSON shapes. */
export type Role = 'owner' | 'admin' | 'member' | 'viewer';
export type SocialKind = 'instagram' | 'facebook';
export type ChannelKind = 'whatsapp' | 'email' | 'call' | SocialKind;
export type Autonomy = 'asks_first' | 'acts_alone';

export interface User { id: string; name: string; email: string }
export interface Workspace { id: string; name: string; city: string; plan: string; business: string }
export interface Member { id: string; name: string; email: string; role: Role; lastActive: string }
export interface Session { user: User; workspaceId: string; /** The person's role in the active workspace, when the server says. A viewer cannot change settings. */ role?: Role }

export type StepKind = 'voice' | 'whatsapp' | 'email' | 'wait';
/** One step of an agent's plan. `text` is what it does; `kind` and `timing` are optional (older steps only have text). */
export interface AgentStep { id: string; text: string; kind?: StepKind; timing?: string }
export type ScheduleDays = 'every_day' | 'weekdays' | 'mon_sat' | 'monday';
/** When the agent may contact people (IST). Times are 24-hour "HH:MM". */
export interface ScheduleWindow { days: ScheduleDays; from: string; to: string }
/** The agent stops working on a person when any enabled rule happens. */
export interface StopRules { booked: boolean; optedOut: boolean; replied: boolean }
export interface FlowNode { id: string; label: string; count: number; needsOwner: number; kind: 'trigger' | 'message' | 'call' | 'wait' | 'condition' | 'end' }
export interface Agent {
  /** Heads-ups from the last 24 hours (free sending mode). Information only. */ warnings?: SendingWarning[];
  id: string;
  name: string;
  template: 'lead_outreach' | 'follow_up' | 'reminders' | 'custom' | 'responder';
  status: 'running' | 'paused' | 'draft';
  autonomy: Autonomy;
  goal: string;
  schedule: string;
  channels: ChannelKind[];
  allowedTools: string[];
  budget: { usedInr: number; limitInr: number; period: 'day' };
  today: { contacted: number; replied: number; meetings: number };
  steps: AgentStep[];
  flow: FlowNode[];
  window: ScheduleWindow;
  stopRules: StopRules;
  createdAt: string;
  /** Last 14 days, oldest first; the last value is today. */
  daily: { contacted: number[]; replied: number[] };
  meetingsThisWeek: number;
  spend7dInr: number;
  health: { score: number; note: string };
  /** The REAL next send and any hold (from the schedule the server keeps, never from the steps' delays). Absent for agents that are not running. */
  next?: AgentNext | null;
  /** Set only on the answer to a change of autonomy: what switching to "Send on its own" did to the messages that were waiting. */
  autonomyChange?: AutonomyChange;
  /** Archived by the owner (a merged duplicate): hidden from the list. */ archived?: boolean;
  /** People in the flow now, and ever. */ people?: { inFlow: number; ever: number };
  /** The last real send. */ lastSendAt?: string | null;
  /** How it answers people who write in. */ replies?: AgentReplies;
}
export type ReplyAudience = 'everyone' | 'contacts' | 'campaigns';
export interface AgentReplies {
  /** For a responder this follows Start and Pause; for other agents it is the "Answer replies" switch. */ enabled: boolean;
  audience: ReplyAudience; newPeoplePerDay: number; instructions: string; bookingLink: string | null;
  /** The channels on which new people reach this responder. */ answersNewPeopleOn: ChannelKind[];
}
export interface AgentHold { leadId: string; person: string; messageNumber: number; until: string; reason: string; rule: string | null; text: string; fix?: 'test_contact' }
export interface AgentNext { at: string | null; messageNumber: number | null; waitingForYou: number; text: string; holds: AgentHold[] }
export interface AutonomyChange { released: number; sent: number; held: { person: string; reason: string; until: string; text: string }[]; text: string; changed: boolean }
export interface AgentTemplate { id: Agent['template']; name: string; description: string; defaultSteps: string[] }
export interface NewAgentInput { name: string; template: Agent['template']; goal?: string; steps?: string[]; channels?: ChannelKind[]; autonomy?: Autonomy }

export type ContactStatus = 'new' | 'contacted' | 'replied' | 'meeting_booked' | 'opted_out' | 'customer';
export interface Contact {
  id: string; name: string; company: string; phone: string; email: string; city: string;
  source: string; addedAt: string; status: ContactStatus; agentId?: string; agentName?: string; lastTouchAt?: string; note?: string;
  /** The owner's own or a test number: messages to it are not held by the spacing and daily-limit rules. */
  testContact?: boolean;
}

/** One line in a person's timeline (newest first from the API). */
export interface ContactEvent { id: string; at: string; kind: 'added' | 'assigned' | 'message' | 'call' | 'status'; text: string; channel?: ChannelKind; by?: 'contact' | 'agent' | 'owner' }

export interface ThreadMessage {
  id: string; direction: 'in' | 'out'; by: 'contact' | 'agent' | 'owner'; channel: ChannelKind; text: string; at: string; /** The channel was not connected, so this never left. */ notSent?: boolean; /** Tappable buttons sent under it (Instagram and Facebook). */ pills?: string[];
  call?: { durationSec: number; outcome: string; lines: { who: 'agent' | 'contact'; text: string }[] };
}
export interface InboxThread {
  id: string; contactId: string; contactName: string; company: string; channel: ChannelKind; lastMessageAt: string; preview: string;
  handler: 'ai' | 'owner'; needsOwner: boolean; unread: number; agentName?: string; messages: ThreadMessage[];
}

export interface Approval {
  id: string; agentId: string; agentName: string; contactId: string; contactName: string; channel: ChannelKind;
  subject?: string; body: string; why: string; createdAt: string; status: 'pending' | 'approved' | 'denied';
  /** Real backend: 'tool' = a parked assistant action (summary + risk, no message), 'message' = a drafted message. */
  kind?: 'tool' | 'message'; risk?: 'read' | 'write-internal' | 'outbound' | 'irreversible'; summary?: string; tool?: string; expiresAt?: string;
  /** Set by `decide` on the real backend: what happened, to show in the thread. */
  result?: DecisionResult;
}
export interface DecisionResult { status: 'executed' | 'rejected'; summary: string; blocks: { id: string; type: string; data: unknown }[]; outcome?: 'sent' | 'held' | 'approved'; heldBecause?: string }

export interface FeedItem {
  id: string; kind: 'activity' | 'needs_you' | 'milestone'; at: string; agentId?: string; agentName?: string;
  text: string; detail?: string; approvalId?: string; status?: 'open' | 'done';
  /** What this item adds to the "since you were last here" briefing. */
  stats?: { replies?: number; meetings?: number; calls?: number };
}
/** One thing Nimbus remembers. Groups follow the Memory tab: Your business, How you like things, About people. */
export type MemoryGroup = 'business' | 'preferences' | 'people';
export interface MemoryItem { id: string; group: MemoryGroup; text: string; source: string }
/** The collapsed "Yesterday" row at the top of the thread. */
export interface DaySummary { label: string; headline: string; detail: string }
export interface HomeStats { contactedToday: number; repliesToday: number; meetingsThisWeek: number; spendTodayInr: number; waitingOnYou: number }
/** One thing an agent did. `text` is the action in plain words; `why` explains it in a sentence. */
export interface ActivityEvent { id: string; agentId: string; at: string; text: string; why: string; contactName?: string; channel?: ChannelKind; result?: string }

export interface WorkspaceSettings {
  channels: { whatsapp: ChannelConn; email: ChannelConn; voice: ChannelConn };
  integrations: { id: string; name: string; connected: boolean; keyHint?: string }[];
  playbook: string;
  billing: { plan: string; note: string };
  paused: boolean;
}
export interface ChannelConn { connected: boolean; label: string; detail?: string }

/** Channel connections shown on Integrations. Mock only: secrets (tokens, passwords) are never stored or returned, only a "saved" flag. */
/** How many more a channel can safely send today (WhatsApp: ramp by number age minus the last 24 hours; email: the inbox cap). remaining null = no limit set. */
export interface SafeToday { cap: number | null; sent: number; remaining: number | null; pausedReason?: string; /** The pause is the error circuit breaker: the owner can press Resume. */ circuitOpen?: boolean; /** Safeguards off: the cap is only a typical safe level, nothing is held back. */ informational?: boolean }
/** A heads-up (free sending mode): sent anyway, and the owner is told once with the numbers. */
export interface SendingWarning { code: string; message: string; advice: string; count: number; agentId: string | null; at: string }
export interface SendingState {
  mode: 'free' | 'guarded'; paceBursts: boolean; honorOptOuts: boolean; canEdit: boolean; ackRequired: boolean; ackVersion: number; ackText: string;
  ack: { by: string; role: string; at: string; version: number } | null; warnings: SendingWarning[];
  capacity: { whatsapp: SafeToday; email: SafeToday };
}
export type WhatsappStatus = 'not_connected' | 'waiting' | 'connected';
/** A business's connected Instagram and Facebook accounts. `available` is false when the platform has not switched this on. */
export interface SocialState { available: boolean; connected: boolean; accounts: { id: string; platform: string; username: string; active: boolean }[]; /** Why the accounts could not be listed. */ problem?: string; }
export interface ChannelsState {
  whatsapp: { status: WhatsappStatus; mode: 'qr' | 'api' | null; safeToday?: SafeToday; number?: string; lastMessage?: string; phoneNumberId?: string; tokenSaved?: boolean; webhookUrl: string;
    /** Real backend only: QR payload while pairing (admins only), plus extra saved flags. */
    qr?: string | null; /** Real backend: the QR drawn by the server as an SVG string (admins only, while waiting). */ qrSvg?: string | null; appSecretSaved?: boolean; verifyTokenSaved?: boolean; templateSet?: boolean };
  email: { connected: boolean; /** Real backend: connected = can send and receive; waiting = can send, replies are not set up yet; paused = sign-in failed. */ status?: 'not_connected' | 'waiting' | 'connected' | 'paused'; /** Plain-English reason the server cannot send yet or why checking paused. */ problem?: string; safeToday?: SafeToday; provider: 'google' | 'zoho' | 'resend' | 'smtp' | 'emailingagents'; host?: string; port?: string; username?: string; secretSaved?: boolean; fromName?: string; fromEmail?: string; replyTo?: string; lastTest?: string; inboundConfigured?: boolean; responderWarnsAll?: boolean };
  /** `status` 'Test mode' is how the server says voice is not set up for this business: the UI shows "Not set up yet". */
  voice: {
    managed: true; status: 'Good' | 'Needs attention' | 'Test mode'; number: string | null; callsToday: number;
    /** Real backend, customer workspaces (unit 7.1): ready = a voice agent can really place calls; incomplete = set up but our team is still finishing it; none = nothing set up. */
    state?: 'ready' | 'incomplete' | 'none';
    profile?: { name: string; numberMasked: string } | null;
    /** Every voice agent our team set up for this business (read only here). Numbers are masked. */
    profiles?: { name: string; number: string; isDefault: boolean; purpose: string[] }[];
    queuedToday?: number; lastCall?: string | null; lastFailure?: { at: string; reason: string } | null;
  };
}
/** For `emailingagents`: `secret` is the owner's organization API key (used once, never stored) and `inboxName` the optional part before the @; the sender fields are not used. */
export interface EmailInput { provider: 'google' | 'zoho' | 'resend' | 'smtp' | 'emailingagents'; host?: string; port?: string; username?: string; secret?: string; inboxName?: string; fromName: string; fromEmail: string; replyTo?: string }
export interface MxDetectResult { provider: 'google' | 'zoho' | 'other' | 'none'; mxHosts: string[] }
export interface WhatsappApiInput { phoneNumberId: string; token: string; appSecret?: string; verifyToken?: string; templateName?: string; templateLang?: string }
export interface InviteInfo { email: string; workspaceName: string; inviter: string; role: Member['role'] }

/** How the owner knows the people in an imported list (maps to the backend `consent`). */
export type ImportConsent = 'inbound' | 'existing_contact' | 'cold';
export interface ImportInput { csv: string; consent: ImportConsent; /** Optional do-not-call list (one number per line, or a phone column). */ dnd?: string }
export interface ImportResult {
  created: number; duplicates: number; skipped: number; consent: ImportConsent;
  /** First 50 invalid rows (row = line in the file, header is 1) with a plain-English reason. */
  invalid: { row: number; reason: string }[]; invalidCount: number; warnings?: string[]; dnd?: { loaded: number; invalid: number };
}

export type Confidence = 'low' | 'medium' | 'high';
export type SourceMethod = 'website' | 'grounded_search' | 'google_places' | 'fake';
export type EnrichmentRunStatus = 'running' | 'completed' | 'failed' | 'skipped' | 'capped';

export interface SourceAttempt {
  method: SourceMethod;
  ok: boolean;
  factsFound: number;
  costInr: number;
  error?: string;
}

export interface EnrichmentRun {
  workspaceId: string;
  id: string;
  leadId: string;
  status: EnrichmentRunStatus;
  startedAt: string;
  finishedAt: string | null;
  sourcesTried: SourceAttempt[];
  costInr: number;
  error: string | null;
}

export interface EnrichmentFact {
  field: string;
  value: unknown;
  sourceUrl: string;
  method: SourceMethod;
  confidence: Confidence;
  fetchedAt: string;
  expiresAt: string;
  runId?: string | null;
}

export interface FactAlternative {
  value: unknown;
  confidence: Confidence;
  sourceUrl: string;
  method: SourceMethod;
  fetchedAt: string;
}

export interface ResolvedFieldFacts {
  field: string;
  primary: EnrichmentFact;
  alternatives: FactAlternative[];
  hasConflict: boolean;
  all: EnrichmentFact[];
}

export interface LeadEnrichmentSummaryFact {
  value: unknown;
  confidence: Confidence;
  sourceUrl: string;
  method: SourceMethod;
  fetchedAt: string;
  conflicts?: FactAlternative[];
}

export interface LeadEnrichmentSummary {
  updatedAt: string;
  facts: Record<string, LeadEnrichmentSummaryFact>;
}

export interface EnrichmentSettings {
  enabled: boolean;
  confidenceThreshold: Confidence;
  dailyCapRuns: number;
  dailyCapInr: number;
  monthlyCapRuns: number;
  monthlyCapInr: number;
  allowedSources: SourceMethod[];
  ttlDays: number;
  timezone: string;
}

export interface EnrichmentUsage {
  dailyRuns: number;
  dailyInr: number;
  monthlyRuns: number;
  monthlyInr: number;
  dayStart: string;
  monthStart: string;
  timezone: string;
}

export interface EnrichmentState {
  settings: EnrichmentSettings;
  usage: EnrichmentUsage;
  recentRuns: EnrichmentRun[];
  canEdit: boolean;
}

export type EnrichmentSettingsPatch = Partial<
  Pick<EnrichmentSettings, 'enabled' | 'confidenceThreshold' | 'dailyCapRuns' | 'dailyCapInr' | 'monthlyCapRuns' | 'monthlyCapInr' | 'allowedSources'>
>;

export interface EnrichmentPreviewRequest {
  leadIds?: string[];
  agentId?: string;
}

export interface EnrichmentPreview {
  eligibleCount: number;
  skippedCount: number;
  skippedReasons: { leadId: string; name: string; reason: string }[];
  estimatedCostInr: number;
  usage: EnrichmentUsage;
  caps: {
    dailyCapRuns: number;
    dailyCapInr: number;
    monthlyCapRuns: number;
    monthlyCapInr: number;
  };
  wouldExceedCap: boolean;
}

export interface EnrichmentRunBatchResult {
  results: { leadId: string; status: EnrichmentRunStatus; factsFound: number; costInr: number; reason?: string }[];
  summary: {
    total: number;
    completed: number;
    skipped: number;
    capped: number;
    failed: number;
    factsFound: number;
    totalCostInr: number;
  };
  usage: EnrichmentUsage;
}

export interface ContactEnrichment {
  facts: ResolvedFieldFacts[];
  summary: LeadEnrichmentSummary | null;
  runs: EnrichmentRun[];
}

export interface EnrichContactResult {
  result: {
    status: EnrichmentRunStatus;
    run: EnrichmentRun;
    factsFound: number;
    reason?: string;
  };
  facts: ResolvedFieldFacts[];
  summary: LeadEnrichmentSummary | null;
  runs: EnrichmentRun[];
}

export interface CallListFilters {
  agentId?: string;
  outcome?: string;
  from?: string;
  to?: string;
  q?: string;
  cursor?: string;
  limit?: number;
}

export interface CallListItem {
  id: string;
  leadId: string;
  personName: string;
  phoneMasked: string;
  agentId: string | null;
  agentName: string | null;
  stepPosition: number | null;
  startedAt: string;
  endedAt: string | null;
  durationSec: number;
  outcome: string;
  outcomeLabel: string;
  answered: boolean;
  hasTranscript: boolean;
  hasRecording: boolean;
}

export interface CallsSummary {
  callsMade: number;
  answered: number;
  answeredShare: number;
  avgAnsweredSec: number;
  totalConnectedMinutes: number;
  byDay: { day: string; callsMade: number; answered: number; connectedMinutes: number }[];
  answeredDefinition: string;
}

export interface CallsListResult {
  items: CallListItem[];
  nextCursor: string | null;
  summary: CallsSummary;
}

export interface CallDetail {
  id: string;
  leadId: string;
  personName: string;
  phone: string | null;
  agentId: string | null;
  agentName: string | null;
  stepPosition: number | null;
  startedAt: string;
  endedAt: string | null;
  durationSec: number;
  outcome: string;
  outcomeLabel: string;
  answered: boolean;
  transcript: string | null;
  recordingUrl: string | null;
}

/** A mission (unit 14): a result the owner asked for, with progress counted from the records. */
export interface Mission {
  id: string; name: string; status: 'draft' | 'running' | 'paused' | 'ended'; endedReason: 'target_reached' | 'deadline_passed' | 'stopped_by_owner' | null;
  goal: string; outcome: { kind: 'bookings' | 'replies' | 'marked'; label: string }; target: number | null; deadline: string | null;
  audience: string; audienceCap: number; offer: string; agentId: string | null;
  estimate: { basis: 'history' | 'none'; lines: string[] };
  progress: { people: number; contacted: number; replied: number; booked: number; stopped: number; undelivered: number; achieved: number; target: number | null; daysLeft: number | null };
}
export interface MissionDetail extends Mission {
  plan: { version: number; goal: string; steps: { text: string; channel: string | null; after: string }[]; assumptions: string[]; changeIf: string[] } | null;
  board: { kind: 'task' | 'decision' | 'change' | 'note'; text: string; state: 'open' | 'done'; at: string }[];
  people: { id: string; name: string; done: boolean; booked: boolean }[];
  /** Changes the mission made to its own messages (unit 17). */
  changes?: { id: number; kind: 'wording' | 'timing'; message: number; state: 'trying' | 'kept' | 'reverted' | 'applied' | 'undone'; reason: string; result: string; at: string; was: string; now: string; canUndo: boolean }[];
}

/** Credits of the open workspace (owners and admins only). View only. */
export interface CreditsView {
  days: number; from: string; to: string;
  balance: number; added: number; corrected: number; usedEver: number; usedInPeriod: number;
  items: { sku: string; label: string; unit: string; count: number; quantity: number; credits: number; paidBy: 'credits' | 'you' | 'not_charged' }[];
  agents: { name: string; credits: number }[];
  daily: { day: string; credits: number }[];
  history: { at: string; kind: 'added' | 'correction' | 'refund'; credits: number; note: string }[];
  notPriced: number;
}
