import type { ToolCallMessagePartProps } from '@assistant-ui/react';
import type { ApprovalCardBlock } from '@/api/chat-types';
import { ApprovalCard } from './blocks/ApprovalCard';

interface Live { busy?: boolean; error?: string; closed?: boolean }

/**
 * Tool UI for `request_approval`. The buttons call assistant-ui's respondToApproval, which flows through
 * onRespondToToolApproval in runtime.tsx into ChatStore.respondApproval (mock: a continuation stream; real: the decision route).
 * `busy`, `error` and `closed` come from the store through the tool part's metadata, so a refusal shows on the card itself.
 */
export function ApprovalTool(props: ToolCallMessagePartProps) {
  const base = props.args as unknown as ApprovalCardBlock;
  const live = ((props as unknown as { artifact?: Live }).artifact ?? {}) as Live;
  const data: ApprovalCardBlock = { ...base, ...(live.busy ? { busy: true } : {}), ...(live.error ? { error: live.error } : {}), ...(live.closed ? { closed: true } : {}) };
  const res = props.result as { decision?: 'approve' | 'deny' | 'skip'; editedBody?: string } | undefined;
  const decision = res?.decision ? { decision: res.decision, editedBody: res.editedBody } : undefined;
  return (
    <ApprovalCard
      data={data}
      decision={decision}
      onDecide={(d, body) => { void props.respondToApproval({ approved: d === 'approve', text: d === 'skip' ? 'skip' : d === 'deny' ? 'deny' : body }); }}
    />
  );
}
