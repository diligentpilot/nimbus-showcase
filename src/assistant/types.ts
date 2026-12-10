import type { Db } from '../db.js';
import type { Block } from './blocks.js';
import type { AssistantServices } from './services.js';
import type { GtmRepo } from './repo.js';
import type { Engine } from '../engine.js';
import type { WorkspaceRuntime } from '../runtime/workspaces.js';

export type Role = 'owner' | 'admin' | 'member' | 'viewer';
export const ROLE_RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };
export const roleAtLeast = (r: Role, min: Role) => (ROLE_RANK[r] ?? -1) >= ROLE_RANK[min];

export type Risk = 'read' | 'write-internal' | 'outbound' | 'irreversible';

/** Everything a tool may touch. Tools must only reach tenant data through `repo` (scoped to workspaceId). */
export interface ToolContext {
  db: Db;
  workspaceId: string;
  userId: string;
  role: Role;
  signal: AbortSignal;
  repo: GtmRepo;
  services: AssistantServices;
  conversationId: string;
  now: () => Date;
  /** The workspace's engine (built lazily by the runtime manager). Absent in unit tests that do not need it. */
  getEngine?: () => Promise<Engine>;
  /** The workspace runtime: engine, policy, env, channel state. */
  getRuntime?: () => Promise<WorkspaceRuntime>;
  /** Emit a generative-UI block next to the current tool call (the turn turns it into a `block` event). */
  emitBlock?: (block: Block) => void;
}

// ---------------------------------------------------------------------------------------------------------------------
// Internal event stream. The wire adapters (src/assistant/wire/*) translate these; nothing else should.
// ---------------------------------------------------------------------------------------------------------------------
export type FinishReason = 'stop' | 'awaiting_approval' | 'max_steps' | 'aborted' | 'error' | 'budget';

export type AssistantEvent =
  | { type: 'start'; conversationId: string; messageId: string }
  | { type: 'step'; n: number }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call_start'; toolCallId: string; name: string; risk: Risk | 'unknown' }
  | { type: 'tool_call_args'; toolCallId: string; name: string; args: unknown }
  | { type: 'tool_call_result'; toolCallId: string; name: string; ok: boolean; summary: string; durationMs: number; error?: { code: string; message: string } }
  | { type: 'block'; block: Block; toolCallId?: string }
  | { type: 'approval_request'; toolCallId: string; name: string; risk: Risk; args: unknown; summary: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number; costUsd: number }
  | { type: 'error'; code: string; message: string; retryable: boolean }
  | { type: 'finish'; reason: FinishReason; steps: number };

export interface Attachment { artifactId: string; name?: string; mime?: string }

export interface ApprovalDecision {
  toolCallId: string;
  decision: 'approve' | 'reject';
  /** Where the decision came from, written into the audit trail ('chat_confirmation' = the owner's yes/no typed in chat and applied by the server). */
  source?: string;
  /** Optional edited arguments (re-validated against the tool schema). */
  editedArgs?: unknown;
}

export interface TurnInput {
  conversationId?: string;
  /** New user text. Omit when only resolving approvals. */
  message?: string;
  attachments?: Attachment[];
  approvals?: ApprovalDecision[];
}

export interface Limits {
  maxSteps: number;
  stepTimeoutMs: number;
  toolTimeoutMs: number;
  maxToolOutputChars: number;
  maxToolsPerStep: number;
  maxUserMessageChars: number;
  historyCharBudget: number;
  summariseAfterMessages: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxSteps: 5,
  stepTimeoutMs: 60_000,
  toolTimeoutMs: 30_000,
  maxToolOutputChars: 6_000,
  maxToolsPerStep: 6,
  maxUserMessageChars: 8_000,
  historyCharBudget: 48_000,
  summariseAfterMessages: 40,
};
