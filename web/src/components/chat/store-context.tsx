import { createContext, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useApi, useWorkspaceId } from '@/api/provider';
import { ChatStore, type ChatState } from './chat-store';

/**
 * LIGHT half of the chat: the ChatStore (plain TypeScript, no assistant-ui) lives at shell level so arrival, the composer on Home and
 * the slim panel all share ONE continuous thread without loading the chat engine. The engine (assistant-ui, markdown, blocks) is
 * loaded on demand by runtime.tsx; never import that file from code that runs on first paint.
 */
const StoreCtx = createContext<ChatStore | null>(null);
export const useChatStore = () => { const s = useContext(StoreCtx); if (!s) throw new Error('useChatStore must be used inside <ChatStoreProvider>'); return s; };
export const useChatState = (): ChatState => { const s = useChatStore(); return useSyncExternalStore(s.subscribe, s.getState); };

export function ChatStoreProvider({ children }: { children: ReactNode }) {
  const api = useApi();
  const ws = useWorkspaceId();
  const qc = useQueryClient();
  const store = useMemo(() => new ChatStore(api, () => { void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === ws }); }), [api, ws, qc]);
  useEffect(() => { void store.init(); }, [store]);
  return <StoreCtx.Provider value={store}>{children}</StoreCtx.Provider>;
}
