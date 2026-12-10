import type { SocialService } from '../social/service.js';
import type { Engine } from '../engine.js';
import type { EnrichmentProvider } from '../enrichment/types.js';
import type { LLM } from '../llm/types.js';
import type { PolicyConfig } from '../policy.js';
import type { ProspectSource, ProspectSourceKind } from '../prospecting/types.js';
import type { FetchDeps, SitePage } from '../research/fetch.js';
import type { ResearchService } from '../research/toolkit/service.js';

// Everything the tools need from the rest of the server, injected so the assistant stays testable and tenant-agnostic.
// The lead wires real implementations in src/server.ts (or Backend 1's workspace container); tests pass small fakes.

export interface ArtifactStore {
  /** Uploaded file (CSV etc.) belonging to this workspace, or null. MUST be workspace-scoped by the implementation. */
  get(workspaceId: string, artifactId: string): Promise<{ id: string; name: string; mime: string; text: string } | null>;
}

export interface PlaybookStore {
  get(workspaceId: string): Promise<{ text: string; version: number | null } | null>;
  /** Append a new version (versioned history is the implementation's job). Return null if unsupported for this workspace. */
  set(workspaceId: string, text: string, userId: string): Promise<{ version: number } | null>;
}

export interface OutreachControl {
  isPaused(workspaceId: string): Promise<boolean> | boolean;
  setPaused(workspaceId: string, paused: boolean): Promise<void> | void;
}

export interface WorkspaceFacts {
  businessName?: string;
  description?: string;
  icp?: string;
  tone?: string;
  timezone?: string;
  playbookExcerpt?: string;
}

export interface SetupStatus {
  steps: { id: string; title: string; done: boolean; summary: string; details?: { label: string; value: string; ok?: boolean }[]; how?: string }[];
  testMode?: Partial<Record<'email' | 'whatsapp' | 'voice', boolean>>;
}

export interface CoreStore {
  addNote(ws: string, n: { userId: string; text: string; leadId?: string }): Promise<{ id: string }>;
  listNotes(ws: string, o: { leadId?: string; limit: number }): Promise<{ id: string; text: string; userId: string; leadId?: string; at: string }[]>;
  addTask(ws: string, t: { userId: string; title: string; dueAt?: string; leadId?: string }): Promise<{ id: string }>;
  listTasks(ws: string, o: { includeDone: boolean; limit: number }): Promise<{ id: string; title: string; done: boolean; dueAt?: string; leadId?: string }[]>;
  completeTask(ws: string, id: string): Promise<boolean>;
}

export interface AssistantServices {
  /** A business's connected Instagram and Facebook accounts. */
  social?: SocialService;
  engine?: Engine;
  policy?: PolicyConfig;
  env?: Record<string, string | undefined>;
  artifacts?: ArtifactStore;
  playbook?: PlaybookStore;
  outreach?: OutreachControl;
  /** Compact business facts for the system prompt. */
  facts?: (workspaceId: string) => Promise<WorkspaceFacts | null>;
  /** Channel setup status (the lead can wrap src/ops/conversations.ts buildSetup). MUST NOT contain secret values. */
  setup?: (workspaceId: string) => Promise<SetupStatus>;
  /** WhatsApp linked-phone state for a workspace (undefined when the workspace has no pairing). Used for the snapshot only. */
  whatsappPairing?: (workspaceId: string) => 'connected' | 'waiting' | 'not_connected' | undefined;
  /** Enrichment providers for this workspace (injected in tests to avoid real network/LLM calls). */
  enrichmentProviders?: (workspaceId: string) => EnrichmentProvider[];
  /** Prospecting dependencies for this workspace (injected in tests to avoid real Places/website/LLM calls). */
  prospecting?: {
    resolveSource: (workspaceId: string) => Promise<{ source: ProspectSource | null; sourceKind: ProspectSourceKind; keySource: 'workspace' | 'server' | null }>;
    llm?: LLM;
    fetchSiteFn?: (url: string, deps?: FetchDeps) => Promise<SitePage[]>;
    costPerLlmCallInr?: number;
  };
  core?: CoreStore;
  /** Web research (search, read pages and feeds, collect a list) charged in the business's credits. Not set: the research tools say it is not switched on. */
  research?: { create: (workspaceId: string) => ResearchService };
  /** Remembers which approvals the assistant created in a turn (see tools/registry.ts). One instance per server. */
  guard?: import('./tools/registry.js').ApprovalGuardLike;
}
