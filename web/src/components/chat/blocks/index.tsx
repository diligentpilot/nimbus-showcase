import { Component, type ComponentType, type ReactNode } from 'react';
import type { BlockByType, BlockType } from '@/api/chat-types';
import { blockToText } from './fallback';
import { LeadTable } from './LeadTable';
import { PlanCard } from './PlanCard';
import { SetupForm } from './SetupForm';
import { ApprovalCard } from './ApprovalCard';
import { TestRunPreview } from './TestRunPreview';
import { StartCard } from './StartCard';
import { Chart } from './Chart';
import { CallTranscript } from './CallTranscript';
import { Notice } from './Notice';
import { SetupChecklist } from './SetupChecklist';
import { WorkflowPreview } from './WorkflowPreview';
import { PromptCard } from './PromptCard';
import { ProspectReviewCard } from './ProspectReviewCard';
import { useChatActions } from '../actions';

export { blockToText } from './fallback';
export { ApprovalCard } from './ApprovalCard';

/** Approval blocks that arrive as data parts (not tool approvals) decide through the chat actions. */
function ApprovalBlock({ data }: { data: BlockByType['approval_card'] }) {
  const { respondApproval } = useChatActions();
  const decision = data.status === 'approved' || data.status === 'edited_approved' ? { decision: 'approve' as const } : data.status === 'denied' ? { decision: 'deny' as const } : undefined;
  return <ApprovalCard data={data} decision={decision} onDecide={(d, body) => respondApproval(data.approvalId, d, body)} />;
}

/**
 * THE block registry. To add a block type: 1) add its data type in api/chat-types.ts, 2) add a plain-text case in fallback.ts,
 * 3) write the component, 4) register it here. The thread picks it up automatically (parts named `data-<type>`).
 */
export const blockRegistry: { [K in BlockType]: ComponentType<{ data: BlockByType[K] }> } = {
  lead_table: LeadTable, plan_card: PlanCard, setup_form: SetupForm, approval_card: ApprovalBlock,
  test_run_preview: TestRunPreview, chart: Chart, call_transcript: CallTranscript, notice: Notice,
  setup_checklist: SetupChecklist, workflow_preview: WorkflowPreview, prompt: PromptCard, start_card: StartCard,
  prospect_review: ProspectReviewCard,
};

/** The plain-text fallback of a card that is unknown, invalid or crashed: a neutral card with the words, never a placeholder about missing cards. */
export function NeutralCard({ text }: { text: string }) {
  return <p className="my-2 whitespace-pre-wrap rounded-md border bg-muted px-3 py-2 text-sm" data-testid="block-fallback">{text}</p>;
}

class BlockBoundary extends Component<{ fallback: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? <NeutralCard text={this.props.fallback} /> : this.props.children;
  }
}

/** Renders any block by type; a crash or unknown type degrades to its plain-text fallback. */
export function RenderBlock<T extends BlockType>({ type, data }: { type: T; data: BlockByType[T] }) {
  const C = blockRegistry[type] as ComponentType<{ data: BlockByType[T] }> | undefined;
  const fb = blockToText(type, data);
  if (!C || !data || typeof data !== 'object') return <NeutralCard text={fb || 'This card cannot be shown here.'} />;
  return <BlockBoundary fallback={fb}><C data={data} /></BlockBoundary>;
}
