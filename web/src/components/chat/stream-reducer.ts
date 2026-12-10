import { toDataPart } from '@/api/chat-blocks';
import type { DataPart, StreamChunk, ToolPart, UIMessage, UIPart } from '@/api/chat-types';

/** Pure reducer: applies one stream chunk to an assistant message. Replays of a recorded SSE fixture go through here (see chat.test.ts). */
export function applyChunk(msg: UIMessage, chunk: StreamChunk): UIMessage {
  const parts: UIPart[] = [...msg.parts];
  switch (chunk.type) {
    case 'start':
    case 'text-end':
    case 'finish':
      return chunk.type === 'finish' ? { ...msg, status: msg.status === 'streaming' ? 'done' : msg.status } : msg;
    case 'text-start':
      parts.push({ type: 'text', text: '' });
      return { ...msg, parts };
    case 'text-delta': {
      const last = parts[parts.length - 1];
      if (last?.type === 'text') parts[parts.length - 1] = { ...last, text: last.text + chunk.delta };
      else parts.push({ type: 'text', text: chunk.delta });
      return { ...msg, parts };
    }
    case 'tool-input-available':
      parts.push({ type: 'tool', toolCallId: chunk.toolCallId, toolName: chunk.toolName, label: chunk.label, access: chunk.access, state: 'running', input: chunk.input });
      return { ...msg, parts };
    case 'tool-output-available':
      return { ...msg, parts: parts.map((p) => (p.type === 'tool' && p.toolCallId === chunk.toolCallId ? { ...p, state: 'done', output: chunk.output } as ToolPart : p)) };
    case 'tool-output-error':
      return { ...msg, parts: parts.map((p) => (p.type === 'tool' && p.toolCallId === chunk.toolCallId ? { ...p, state: 'error', output: chunk.errorText } as ToolPart : p)) };
    case 'tool-approval-request':
      return { ...msg, parts: parts.map((p) => (p.type === 'tool' && p.toolCallId === chunk.toolCallId ? { ...p, state: 'approval-requested', approvalId: chunk.approvalId } as ToolPart : p)) };
    case 'error':
      return { ...msg, status: 'error', error: chunk.errorText };
    default: {
      if (chunk.type.startsWith('data-')) {
        const c = chunk as DataPart;
        const i = parts.findIndex((p) => p.type === c.type && (p as DataPart).id === c.id);
        const next: DataPart = toDataPart(c.type.slice(5), c.id, c.data); // unknown block types degrade to a notice
        if (i >= 0) parts[i] = next; else parts.push(next);
        return { ...msg, parts };
      }
      return msg;
    }
  }
}

export function messageText(m: UIMessage): string {
  return m.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n');
}
