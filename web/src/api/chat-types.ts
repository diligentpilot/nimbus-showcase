import type { ChannelKind } from './types';
/**
 * Chat message + stream shapes. These follow the AI SDK "UI message stream" vocabulary
 * (text-start/delta/end, tool-input-available, tool-output-available, tool-approval-request, data-* parts, finish)
 * so the real backend can emit the same chunks over SSE (see docs/research/chat-harness-oss.md and docs/team/assistant-contract.md).
 */
export type BlockType = 'lead_table' | 'plan_card' | 'setup_form' | 'approval_card' | 'test_run_preview' | 'chart' | 'call_transcript' | 'notice' | 'setup_checklist' | 'workflow_preview' | 'prompt' | 'start_card' | 'prospect_review';

export interface LeadTableBlock { v: 1; updated?: boolean; title?: string; total?: number; rows: { id: string; name: string; company?: string; status: string; channel?: string; lastActivity?: string; note?: string }[]; actions?: { label: string; prompt: string }[] }
export interface PlanCardBlock { v: 1; planId: string; name: string; summary?: string; steps: { id: string; text: string; channel?: string; timing?: string }[]; stopWhen: string[]; status?: 'draft' | 'approved'; /** Plain facts under the steps (when it runs, who approves, the daily limit). */ details?: string[]; /** Setup still missing before it can start, in plain words. */ missing?: string[] }
/** `choice` = option buttons that answer at once (question cards); `connect` = one button (plus Later) in question cards, a select in classic forms. */
export interface SetupField { name: string; label: string; type: 'text' | 'email' | 'url' | 'csv' | 'select' | 'connect' | 'choice'; required?: boolean; options?: { value: string; label: string; hint?: string }[]; placeholder?: string; help?: string; /** Question card heading when it differs from `label` (the label is used in the done pill). */ question?: string; /** Button text for `connect` and text questions. */ button?: string }
export interface SetupFormBlock { v: 1; formId: string; title: string; intro?: string; done?: { label: string }[]; fields: SetupField[]; submitLabel?: string; status?: 'open' | 'submitted'; values?: Record<string, string>; /** Set for one-question-at-a-time setup cards ("1 of 3"); `answer` is the done-pill text once answered. */ step?: { n: number; of: number }; answer?: string }
export type ToolRisk = 'read' | 'write-internal' | 'outbound' | 'irreversible';
export interface ApprovalCardBlock {
  v: 1; approvalId: string; title: string; channel: ChannelKind; recipient: string; subject?: string; body: string; why?: string; status: 'pending' | 'approved' | 'denied' | 'edited_approved' | 'skipped'; /** Walk-through position: "1 of 3". */ progress?: { n: number; of: number };
  /** 'tool' = a parked assistant action (summary, risk, Approve / Not now); otherwise a drafted message. */ kind?: 'tool' | 'message'; risk?: ToolRisk; tool?: string;
  /** Live decision state set by the chat store: a request is in flight, the server said no (plain reason), and whether the card can no longer be decided. */ busy?: boolean; error?: string; closed?: boolean;
}
export interface TestRunBlock { v: 1; runId: string; agentName: string; people: { name: string; company?: string; channel: string; sample?: boolean }[]; totalPeople: number; messages: { to: string; channel: string; text: string; /** Real backend: messages are grouped by person; a message the sending rules would hold says why. */ person?: string; subject?: string; held?: boolean; reason?: string; retryAt?: string }[]; status?: 'preview' | 'started'; nothingSent?: boolean }
/** What approving "Approve and start" does (real backend, drawn next to start_agent's approval): the plan, the channels and whether each is connected, and the first messages. Information only. */
export interface StartCardBlock {
  v: 1; agentId: string; agentName: string; goal?: string; channels: { channel: string; name: string; connected: boolean }[];
  steps: { id: string; text: string; channel?: string; timing?: string }[]; schedule: string; autonomy: 'asks_first' | 'acts_alone'; stopWhen: string[];
  totalPeople: number; sample?: boolean; messages: { to: string; channel: string; text: string; person?: string; subject?: string; held?: boolean; reason?: string }[]; nextLine: string; audience?: string; notes?: string[];
  /** A plan that is not started yet: show the inline switch "Send on its own" / "Ask me before sending" (agentId is then the plan id). */ switchable?: boolean;
  /** A normal contact whose cadence the spacing rules would hold: offer "this is my own number". */ testContactOffer?: { leadId: string; name: string };
  /** Free sending mode: what the owner should know about the real audience and the account (max 3 lines, detail collapsed). Information only. */ headsUp?: { lines: string[]; detail: string[] };
  /** The one-time responsibility note: shown until a person accepts it. */ ack?: { version: number; text: string; button: string };
  /** Preflight (the real code run on a throwaway copy): will this work, who is enrolled, every send with its time. */
  check?: { verdict: 'ready' | 'ready_with_heads_up' | 'will_not_work'; line: string; blockers: string[]; headsUps: string[]; sends: { when: string; person: string; channel: string; text: string }[]; moreSends?: number; fixes: { id: string; label: string; href?: string }[]; note?: string };
  /** A change to an agent that already exists: what differs and what happens to the people already in it. */
  change?: { kind: 'update' | 'resume' | 'merge'; title: string; diff: { label: string; from?: string; to: string }[]; impact: string[] };
  outcome?: string;
}
/** One of Nimbus's jobs for the owner (GET assistant/jobs): the plain-words line, e.g. "Working on: Send hi to Prakhar · step 2 of 3 · waiting for you: confirm who already knows you". */
export interface OwnerJob { id: string; goal: string; status: 'planning' | 'working' | 'waiting_on_owner' | 'blocked' | 'done' | 'failed' | 'cancelled'; line: string; step: number; steps: number; waiting: string | null; updatedAt: string }
export interface ChartBlock { v: 1; updated?: boolean; kind: 'bar' | 'line'; title: string; unit?: string; points: { label: string; value: number }[] }
export interface CallTranscriptBlock { v: 1; contactName: string; durationSec: number; outcome: string; summary?: string; lines: { who: 'agent' | 'contact'; text: string }[] }
/** A button on a card: sends `prompt` as the next message, or opens `href` (a same-app path, validated by lib/safe-href). */
export interface CardAction { label: string; prompt?: string; href?: string }
export interface SetupChecklistBlock { v: 1; updated?: boolean; title: string; items: { id: string; label: string; done: boolean; detail?: string; action?: CardAction; changed?: boolean }[]; progress: { done: number; total: number }; action?: CardAction }
export interface WorkflowPreviewBlock { v: 1; title: string; trigger: string; steps: { id: string; label: string; kind: string; detail?: string }[] }
export interface PromptBlock { v: 1; promptKind: 'choice' | 'form'; promptId: string; question: string; multi?: boolean; options?: { value: string; label: string }[]; fields?: { name: string; label: string; type: string; required?: boolean; options?: { value: string; label: string }[] }[] }
export interface NoticeBlock { v: 1; level: 'info' | 'success' | 'warning' | 'error'; title?: string; text: string; action?: CardAction; /** A card with a link, for example to the new agent. */ link?: { label: string; href: string; secondary?: { label: string; href: string } } }

export interface ProspectReviewSample {
  id: string;
  name: string;
  area?: string | null;
  website?: string | null;
  phone?: string | null;
  email?: string | null;
  match: 'yes' | 'maybe' | 'no';
  confidence: 'high' | 'medium' | 'low';
  matchReason: string;
  channels: ('whatsapp' | 'call' | 'email')[];
  duplicate?: boolean;
}

export interface ProspectReviewBlock {
  v: 1;
  updated?: boolean;
  searchId: string;
  query: string;
  location: string;
  status: 'open' | 'added' | 'expired';
  source: 'google_places' | 'grounded_search' | 'fake';
  totalFound: number;
  matchedCount: number;
  selectedCount: number;
  maybeCount: number;
  duplicateCount: number;
  addedCount?: number;
  samples: ProspectReviewSample[];
  channels: { whatsapp: number; call: number; email: number; isHeuristic: true };
  estimatedCostInr: number;
  remainingDailySearches: number;
  remainingDailyAdds: number;
  dndHeadsUp: string;
  note?: string;
  actions?: { label: string; prompt: string }[];
}

export interface BlockByType {
  lead_table: LeadTableBlock; plan_card: PlanCardBlock; setup_form: SetupFormBlock; approval_card: ApprovalCardBlock;
  test_run_preview: TestRunBlock; chart: ChartBlock; call_transcript: CallTranscriptBlock; notice: NoticeBlock;
  setup_checklist: SetupChecklistBlock; workflow_preview: WorkflowPreviewBlock; prompt: PromptBlock; start_card: StartCardBlock;
  prospect_review: ProspectReviewBlock;
}
export type Block = { [K in BlockType]: { type: K; data: BlockByType[K] } }[BlockType];

export interface ToolPart {
  type: 'tool'; toolCallId: string; toolName: string; label: string; access: 'read' | 'write';
  state: 'running' | 'done' | 'error' | 'approval-requested' | 'approved' | 'denied' | 'skipped';
  input?: Record<string, unknown>; output?: string; approvalId?: string;
  /** Approval decision state (real backend): in flight, plain reason when it failed, and no longer decidable. */ busy?: boolean; error?: string; closed?: boolean;
}
export interface TextPart { type: 'text'; text: string }
export interface DataPart { type: `data-${BlockType}`; id: string; data: BlockByType[BlockType] }
export interface FilePart { type: 'file'; name: string; size: number; preview?: { columns: string[]; rows: string[][]; total: number } }
export type UIPart = TextPart | ToolPart | DataPart | FilePart;

export interface UIMessage { id: string; role: 'user' | 'assistant'; parts: UIPart[]; createdAt: string; status?: 'streaming' | 'done' | 'stopped' | 'error'; error?: string; /** A prompt Nimbus is started with (a chip tap): sent to the model but not drawn as a bubble. */ hidden?: boolean; /** Sent while Nimbus was still working: waits and goes out when the current turn finishes. */ queued?: boolean }

export type StreamChunk =
  | { type: 'start'; messageId: string }
  | { type: 'text-start'; id: string }
  | { type: 'text-delta'; id: string; delta: string }
  | { type: 'text-end'; id: string }
  | { type: 'tool-input-available'; toolCallId: string; toolName: string; label: string; access: 'read' | 'write'; input?: Record<string, unknown> }
  | { type: 'tool-output-available'; toolCallId: string; output: string }
  | { type: 'tool-output-error'; toolCallId: string; errorText: string }
  | { type: 'tool-approval-request'; toolCallId: string; approvalId: string }
  /** The server applied the owner's plain yes or no in chat as their decision on a waiting card. */
  | { type: 'approval-decided'; toolCallId: string; decision: 'approved' | 'denied' }
  | { type: `data-${BlockType}`; id: string; data: BlockByType[BlockType] }
  | { type: 'error'; errorText: string }
  /** This turn ran out of steps and Nimbus is carrying on in the background. */
  | { type: 'continuing' }
  | { type: 'finish' };

export interface ChatRequest {
  threadId: string;
  messages: UIMessage[];
  trigger: 'submit' | 'regenerate';
  approvals?: { approvalId: string; decision: 'approve' | 'deny' | 'skip'; editedBody?: string }[];
  formResponse?: { formId: string; values: Record<string, string> };
  action?: { type: 'approve_plan' | 'start_agent' | 'run_test'; id: string };
}
export interface ChatThread { id: string; title: string; updatedAt: string; messages: UIMessage[]; /** Nimbus is still working on the last request. */ working?: boolean }
export type ChatThreadMeta = Pick<ChatThread, 'id' | 'title' | 'updatedAt'>;
