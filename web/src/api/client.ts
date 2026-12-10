import type {
  ActivityEvent, Agent, Autonomy, ChannelsState, ContactEnrichment, EmailInput, EnrichContactResult, EnrichmentPreview, EnrichmentPreviewRequest, EnrichmentRunBatchResult, EnrichmentSettingsPatch, EnrichmentState, InviteInfo, SocialKind, SocialState, WhatsappApiInput, AgentStep, AgentTemplate, Approval, ChannelKind, Contact, ImportInput, ImportResult, ContactEvent, ContactStatus, ThreadMessage, DaySummary, FeedItem, HomeStats, InboxThread, Member, MemoryItem, NewAgentInput, SendingState, Session, Workspace, WorkspaceSettings,
} from './types';
import type { ChatRequest, ChatThread, ChatThreadMeta, OwnerJob, StreamChunk } from './chat-types';

/**
 * The ONLY surface screens may use to talk to a backend. It mirrors the planned /api/v1 endpoints.
 * Mock implementation: src/api/mock/*. A real implementation (fetch + SSE) replaces it by changing ONE provider in src/api/provider.tsx.
 */
/** One page of the Agents list. `state` is the derived state the page shows (working, finished, paused, attention, draft); archived agents are left out. */
export interface AgentPageQuery { limit?: number; offset?: number; q?: string; state?: 'working' | 'finished' | 'paused' | 'attention' | 'draft' }
export interface AgentPage { agents: Agent[]; total: number }
export interface ContactQuery { search?: string; status?: ContactStatus | 'all'; agentId?: string }

export interface ApiClient {
  /** Which backend this is. The real one has no demo data, so a few screens drop their demo copy. */
  readonly mode: 'mock' | 'real';
  session: {
    /** GET /api/v1/session */ current(): Promise<Session | null>;
    /** POST /api/v1/auth/login */ login(email: string, password: string): Promise<Session>;
    /** POST /api/v1/auth/signup. Resolves to null when the server asks the person to verify their email first (no session yet). */ signup(input: { name: string; email: string; password: string; business: string }): Promise<Session | null>;
    /** POST /api/v1/auth/verify-email { token } */ verifyEmail(token: string): Promise<void>;
    /** POST /api/v1/auth/logout */ logout(): Promise<void>;
    /** POST /api/v1/auth/forgot (always succeeds so addresses are not revealed) */ forgot(email: string): Promise<void>;
    /** POST /api/v1/auth/reset */ reset(token: string, password: string): Promise<void>;
    /** GET /api/v1/invites/:token (rejects when the invite is invalid or expired) */ invite(token: string): Promise<InviteInfo>;
    /** POST /api/v1/invites/:token/accept */ acceptInvite(token: string, input: { name: string; password: string }): Promise<Session>;
    /** POST /api/v1/auth/accept-invite { token } (signed in; the verified email must match the invite). Switches to the invited workspace and resolves to the new session. */ joinWithInvite(token: string): Promise<Session>;
    /** The business name typed at sign-up, kept only to prefill the first-run screen ('' when unknown). */ suggestedBusinessName(): string;
    getWorkspaceId(): string;
    /** Subscribe to workspace switches (query caches are keyed by workspace id). */
    subscribe(cb: () => void): () => void;
  };
  workspaces: {
    /** GET /api/v1/workspaces */ list(): Promise<Workspace[]>;
    /** POST /api/v1/workspaces/:id/switch */ switchTo(id: string): Promise<void>;
    /** POST /api/v1/workspaces */ create(name: string): Promise<Workspace>;
    /** GET /api/v1/members */ members(): Promise<Member[]>;
  };
  channels: {
    /** GET /api/v1/channels */ get(): Promise<ChannelsState>;
    /** POST /api/v1/channels/whatsapp/pair: starts QR pairing (status becomes "waiting"). */ startWhatsappPairing(): Promise<ChannelsState>;
    /** Mock only: stands in for the phone scanning the code. */ confirmWhatsappPairing(): Promise<ChannelsState>;
    /** PUT /api/v1/channels/whatsapp/api */ connectWhatsappApi(input: WhatsappApiInput): Promise<ChannelsState>;
    /** PUT /api/v1/channels/email */ saveEmail(input: EmailInput): Promise<ChannelsState>;
    /** GET /api/v1/channels/email/detect */ detectEmailProvider(email: string): Promise<import('./types').MxDetectResult>;
    /** POST /api/v1/channels/email/test (`recorded`: the address is not connected, so nothing left) */ sendTestEmail(to: string): Promise<{ recorded: boolean; sent?: boolean }>;
    /** GET /api/v1/channels/{instagram,facebook} */ social(platform: SocialKind): Promise<SocialState>;
    /** POST /api/v1/channels/{platform}/connect: the platform's sign-in page. */ socialSignIn(platform: SocialKind): Promise<{ url: string }>;
    /** DELETE /api/v1/channels/{platform} */ disconnectSocial(platform: SocialKind): Promise<void>;
    /** DELETE /api/v1/channels/:channel */ disconnect(channel: 'whatsapp' | 'email'): Promise<ChannelsState>;
  };
  home: {
    /** GET /api/v1/feed */ feed(): Promise<FeedItem[]>;
    /** GET /api/v1/stats */ stats(): Promise<HomeStats>;
    /** GET /api/v1/summary/yesterday */ yesterday(): Promise<DaySummary>;
  };
  memory: {
    /** GET /api/v1/memory: what Nimbus remembers (never includes forgotten items). */ list(): Promise<MemoryItem[]>;
    /** DELETE /api/v1/memory/:id: forgotten items are never used again. */ forget(id: string): Promise<void>;
  };
  agents: {
    /** GET /api/v1/agents */ list(): Promise<Agent[]>;
    /** GET /api/v1/agents?limit&offset&q&state&archived=hide (server-side search, filter and paging) */ page(q?: AgentPageQuery): Promise<AgentPage>;
    /** GET /api/v1/agents/:id */ get(id: string): Promise<Agent | null>;
    /** GET /api/v1/agent-templates */ templates(): Promise<AgentTemplate[]>;
    /** POST /api/v1/agents */ create(input: NewAgentInput): Promise<Agent>;
    /** PATCH /api/v1/agents/:id */ update(id: string, patch: Partial<Pick<Agent, 'name' | 'status' | 'autonomy' | 'goal' | 'schedule' | 'window' | 'stopRules' | 'budget' | 'channels' | 'allowedTools' | 'replies'>>): Promise<Agent>;
    /** PUT /api/v1/agents/:id/steps */ setSteps(id: string, steps: AgentStep[]): Promise<Agent>;
    /** GET /api/v1/agents/:id/activity */ activity(id: string): Promise<ActivityEvent[]>;
    /** GET /api/v1/agents/:id/flow/:nodeId/people */ peopleAtNode(id: string, nodeId: string): Promise<Contact[]>;
  };
  contacts: {
    /** GET /api/v1/contacts */ list(q?: ContactQuery): Promise<Contact[]>;
    /** POST /api/v1/people/import (text CSV + how the owner knows them; optional DND list). */ import(input: ImportInput): Promise<ImportResult>;
    /** GET /api/v1/contacts/:id */ get(id: string): Promise<Contact | null>;
    /** GET /api/v1/contacts/:id/timeline: newest first. */ timeline(id: string): Promise<ContactEvent[]>;
    /** GET /api/v1/contacts/:id/transcript: every message and call across channels, oldest first. */ transcript(id: string): Promise<ThreadMessage[]>;
    /** PATCH /api/v1/people/:id { testContact }: "my own number". Member and above. `retried`: held agent messages tried again now. */ setTestContact(id: string, on: boolean): Promise<{ testContact: boolean; retried: number }>;
  };
  inbox: {
    /** GET /api/v1/threads?channel= */ list(channel?: ChannelKind | 'all'): Promise<InboxThread[]>;
    /** GET /api/v1/threads/:id */ get(id: string): Promise<InboxThread | null>;
    /** POST /api/v1/threads/:id/handler { handler } */ setHandler(id: string, handler: 'ai' | 'owner'): Promise<InboxThread>;
    /** POST /api/v1/threads/:id/messages. `notSent`: the channel is not connected, so the reply was kept but did not go out. */ reply(id: string, text: string): Promise<InboxThread & { notSent?: boolean }>;
  };
  approvals: {
    /** GET /api/v1/approvals?status= */ list(status?: Approval['status'] | 'all'): Promise<Approval[]>;
    /** POST /api/v1/approvals/:id/decision */ decide(id: string, decision: 'approve' | 'deny', editedBody?: string): Promise<Approval>;
  };
  sending: {
    /** GET /api/v1/workspaces/:id/sending */ get(): Promise<SendingState>;
    /** PUT .../sending (owner or admin) */ set(patch: Partial<Pick<SendingState, 'mode' | 'paceBursts' | 'honorOptOuts'>>): Promise<SendingState>;
    /** POST .../sending/acknowledge (a signed-in person): records who, when and which wording. */ acknowledge(version: number): Promise<SendingState>;
    /** POST .../sending/resume: lifts the WhatsApp error pause. */ resumeWhatsapp(): Promise<SendingState>;
  };
  enrichment: {
    /** GET /api/v1/workspaces/:id/enrichment */ get(): Promise<EnrichmentState>;
    /** PUT /api/v1/workspaces/:id/enrichment */ update(patch: EnrichmentSettingsPatch): Promise<EnrichmentState>;
    /** POST /api/v1/workspaces/:id/enrichment/preview */ preview(input: EnrichmentPreviewRequest): Promise<EnrichmentPreview>;
    /** POST /api/v1/workspaces/:id/enrichment/run */ run(input: EnrichmentPreviewRequest): Promise<EnrichmentRunBatchResult>;
    /** GET /api/v1/workspaces/:id/people/:lead/enrichment */ forContact(leadId: string): Promise<ContactEnrichment>;
    /** POST /api/v1/workspaces/:id/people/:lead/enrichment */ enrichContact(leadId: string): Promise<EnrichContactResult>;
    /** POST /api/v1/workspaces/:id/people/:lead/enrichment/apply */ applyToContact(leadId: string, input: { field: 'business_email' | 'business_phone'; value?: string }): Promise<{ contact: Contact }>;
  };
  settings: {
    /** GET /api/v1/settings */ get(): Promise<WorkspaceSettings>;
    /** PATCH /api/v1/settings */ update(patch: Partial<WorkspaceSettings>): Promise<WorkspaceSettings>;
    /** POST /api/v1/pause { paused } */ setPaused(paused: boolean): Promise<void>;
  };
  chat: {
    /** POST /api/v1/chat (SSE, AI SDK UI message stream). Must stop when `signal` aborts. */
    stream(req: ChatRequest, signal: AbortSignal): AsyncIterable<StreamChunk>;
    threads: {
      /** GET /api/v1/chat/threads */ list(): Promise<ChatThreadMeta[]>;
      /** GET /api/v1/chat/threads/:id */ get(id: string): Promise<ChatThread | null>;
      /** A fresh copy of the stored thread, while Nimbus carries on after a turn. Null when it could not be read. */ latest?(): Promise<ChatThread | null>;
      /** Real backend persists on finish server-side, so this may be a no-op there. */ upsert(thread: ChatThread): Promise<void>;
      /** PATCH /api/v1/chat/threads/:id */ rename(id: string, title: string): Promise<void>;
      /** DELETE /api/v1/chat/threads/:id */ remove(id: string): Promise<void>;
    };
    /** POST /api/v1/chat/parse-csv: preview for an attached CSV (mock parses locally). */
    parseCsv(name: string, text: string): Promise<{ columns: string[]; rows: string[][]; total: number }>;
    /** GET assistant/jobs: Nimbus's open (and just finished) jobs, in plain words. */
    jobs(): Promise<OwnerJob[]>;
    /** POST assistant/plans/:id/autonomy: the inline switch on the start card (the plan is not started yet). */
    setPlanAutonomy(planId: string, autonomy: Autonomy): Promise<void>;
  };
  missions?: {
    /** GET missions: approved missions, newest first. */
    list(): Promise<import('./types').Mission[]>;
    get(id: string): Promise<import('./types').MissionDetail | null>;
    /** POST missions/:id/pause | resume | stop */
    act(id: string, action: 'pause' | 'resume' | 'stop'): Promise<import('./types').MissionDetail>;
    /** POST missions/:id/people/:lead/done: only for results that cannot be counted from the records. */
    markDone(id: string, leadId: string): Promise<import('./types').MissionDetail>;
    /** POST missions/:id/changes/:change/undo: stops using a change; nothing sent is taken back. */
    undoChange(id: string, changeId: number): Promise<import('./types').MissionDetail>;
  };
  credits?: {
    /** GET credits?days= : balance, what used it and what was added. Owners and admins only (403 otherwise). */
    get(days: number): Promise<import('./types').CreditsView>;
  };
  calls?: {
    list(f?: import('./types').CallListFilters): Promise<import('./types').CallsListResult>;
    get(id: string): Promise<import('./types').CallDetail | null>;
    exportCsv(f?: import('./types').CallListFilters): Promise<string>;
  };
}
