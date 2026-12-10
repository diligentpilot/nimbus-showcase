import { useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { AssistantRuntimeProvider, useExternalStoreRuntime, type AppendMessage } from '@assistant-ui/react';
import { useApi } from '@/api/provider';
import type { FilePart, UIMessage } from '@/api/chat-types';
import { convertMessage } from './convert';
import { CsvAttachmentAdapter } from './attachments';
import { ChatActionsContext, type ChatActions } from './actions';
import { useChatStore } from './store-context';

const attachmentAdapter = new CsvAttachmentAdapter();

/**
 * HEAVY half of the chat: assistant-ui runtime (external store) over the shell's ChatStore, plus the actions context for blocks.
 * assistant-ui is imported only in src/components/chat/*; to swap the chat engine, replace this file and Thread.tsx.
 * Loaded lazily (dynamic import) on first interaction, so Home arrival does not pay for it.
 */
export function ChatRuntime({ children }: { children: ReactNode }) {
  const store = useChatStore();
  const api = useApi();
  const state = useSyncExternalStore(store.subscribe, store.getState);

  const runtime = useExternalStoreRuntime<UIMessage>({
    messages: state.messages,
    isRunning: state.running,
    convertMessage,
    onNew: async (m: AppendMessage) => {
      const text = m.content.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n');
      const files: FilePart[] = [];
      for (const a of m.attachments ?? []) {
        const csv = a.content.find((c) => c.type === 'text') as { text: string } | undefined;
        const preview = csv ? await api.chat.parseCsv(a.name, csv.text) : undefined;
        files.push({ type: 'file', name: a.name, size: csv?.text.length ?? 0, preview });
      }
      await store.send(text, files);
    },
    onEdit: async (m: AppendMessage) => {
      const text = m.content.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n');
      if (m.sourceId) await store.edit(m.sourceId, text);
    },
    onReload: async (parentId) => { await store.regenerate(parentId); },
    onCancel: async () => { store.stop(); },
    onRespondToToolApproval: async ({ approvalId, approved, text }) => { await store.respondApproval(approvalId, approved ? 'approve' : text === 'skip' ? 'skip' : 'deny', approved ? text || undefined : undefined); },
    adapters: { attachments: attachmentAdapter },
  });

  const actions = useMemo<ChatActions>(() => ({
    sendText: (t) => void store.send(t),
    respondApproval: (id, d, body) => void store.respondApproval(id, d, body),
    submitForm: (id, v) => void store.submitForm(id, v),
    action: (t, id) => void store.action(t, id),
    parseCsv: (n, t) => api.chat.parseCsv(n, t),
    setPlanAutonomy: (id, a) => api.chat.setPlanAutonomy(id, a),
    acknowledge: async (v) => { await api.sending.acknowledge(v); },
  }), [store, api]);

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ChatActionsContext.Provider value={actions}>{children}</ChatActionsContext.Provider>
    </AssistantRuntimeProvider>
  );
}
