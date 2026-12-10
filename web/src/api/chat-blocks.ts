import type { Approval } from './types';
import type { ApprovalCardBlock, BlockByType, BlockType, DataPart, ToolPart } from './chat-types';

/** Light helpers shared by the real client and the chat store (no UI imports, safe on first paint). */

export const KNOWN_BLOCKS: readonly BlockType[] = ['lead_table', 'plan_card', 'setup_form', 'approval_card', 'test_run_preview', 'chart', 'call_transcript', 'notice', 'setup_checklist', 'workflow_preview', 'prompt', 'start_card', 'prospect_review'];
export const isBlockType = (t: string): t is BlockType => (KNOWN_BLOCKS as readonly string[]).includes(t);

const readable = (name: string) => { const s = name.replace(/[_-]+/g, ' ').trim(); return s ? s[0]!.toUpperCase() + s.slice(1) : 'Result'; };

/** A block type the app has no card for degrades to an info notice (never dropped, never a crash). */
export function toDataPart(type: string, id: string, data: unknown): DataPart {
  if (isBlockType(type) && data && typeof data === 'object') return { type: `data-${type}`, id, data: { v: 1, ...(data as object) } as BlockByType[BlockType] };
  return { type: 'data-notice', id, data: { v: 1, level: 'info', title: readable(type), text: 'Nimbus shared a result that cannot be drawn as a card here.' } };
}

/** Plain words for how far an action reaches. Shown on the tool approval card. */
export const RISK_LABEL: Record<NonNullable<ApprovalCardBlock['risk']>, string> = {
  read: 'Only looks things up',
  'write-internal': 'Changes something in your workspace',
  outbound: 'Contacts someone outside your business',
  irreversible: 'Cannot be undone',
};

/** The inline card for a pending approval (a parked assistant action or a drafted message). */
export function approvalToCard(a: Approval, progress?: { n: number; of: number }): ApprovalCardBlock {
  const prog = progress ? { progress } : {};
  if (a.kind === 'tool') {
    const summary = a.summary || a.body || 'Nimbus wants to do something';
    return { v: 1, kind: 'tool', approvalId: a.id, title: summary, channel: 'email', recipient: '', body: summary, ...(a.risk ? { risk: a.risk } : {}), ...(a.tool ? { tool: a.tool } : {}), status: 'pending', ...prog };
  }
  return { v: 1, kind: 'message', approvalId: a.id, title: a.summary || `Reply to ${a.contactName}`, channel: a.channel, recipient: a.contactName, ...(a.subject ? { subject: a.subject } : {}), body: a.body, ...(a.why ? { why: a.why } : {}), status: 'pending', ...prog };
}

/** The tool part Thread draws as an approval card (toolName `request_approval`). */
export function approvalToPart(a: Approval, progress?: { n: number; of: number }): ToolPart {
  return { type: 'tool', toolCallId: a.id, toolName: 'request_approval', label: 'Asking for your approval', access: 'write', state: 'approval-requested', approvalId: a.id, input: approvalToCard(a, progress) as unknown as Record<string, unknown> };
}
