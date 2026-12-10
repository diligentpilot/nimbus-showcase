import type { ThreadMessageLike } from '@assistant-ui/react';
import type { DataPart, ToolPart, UIMessage } from '@/api/chat-types';

/** Our UIMessage -> assistant-ui ThreadMessageLike. Blocks travel as `data-*` parts, tool rows as `tool-call` parts. */
export function convertMessage(m: UIMessage): ThreadMessageLike {
  const content: ThreadMessageLike['content'] = m.parts.map((p) => {
    if (p.type === 'text') return { type: 'text' as const, text: p.text };
    if (p.type === 'file') return { type: 'data-file' as const, data: p };
    if (p.type === 'tool') return toolCall(p);
    const d = p as DataPart;
    return { type: d.type, id: d.id, data: d.data };
  });
  const status: ThreadMessageLike['status'] | undefined =
    m.role === 'user' ? undefined
      : m.status === 'streaming' ? { type: 'running' }
      : m.status === 'stopped' ? { type: 'incomplete', reason: 'cancelled' }
      : m.status === 'error' ? { type: 'incomplete', reason: 'error', error: m.error ?? 'error' }
      : { type: 'complete', reason: 'stop' };
  return { id: m.id, role: m.role, createdAt: new Date(m.createdAt), content: content.length ? content : [{ type: 'text', text: '' }], status, metadata: { custom: { raw: m } } };
}

function toolCall(p: ToolPart) {
  const decided = p.state === 'approved' || p.state === 'denied' || p.state === 'skipped';
  return {
    type: 'tool-call' as const,
    toolCallId: p.toolCallId,
    toolName: p.toolName,
    args: (p.input ?? {}) as Record<string, never>,
    result: p.state === 'done' ? (p.output ?? 'done') : p.state === 'error' ? (p.output ?? 'error') : decided ? { decision: p.state === 'approved' ? 'approve' : p.state === 'skipped' ? 'skip' : 'deny', editedBody: p.output } : undefined,
    isError: p.state === 'error',
    approval: p.approvalId ? { id: p.approvalId, ...(decided ? { approved: p.state === 'approved' } : {}) } : undefined,
    // our own metadata for the row renderer
    ...({ artifact: { label: p.label, access: p.access, state: p.state, busy: p.busy, error: p.error, closed: p.closed } } as object),
  };
}
