import { createContext, useContext } from 'react';

/** What a block may ask the chat to do. Blocks never import the store directly, so they render in tests and /design with a stub. */
export interface ChatActions {
  sendText: (text: string) => void;
  respondApproval: (approvalId: string, decision: 'approve' | 'deny' | 'skip', editedBody?: string) => void;
  submitForm: (formId: string, values: Record<string, string>) => void;
  action: (type: 'approve_plan' | 'start_agent' | 'run_test', id: string) => void;
  parseCsv: (name: string, text: string) => Promise<{ columns: string[]; rows: string[][]; total: number }>;
  /** The inline switch on the start card: saves "Send on its own" / "Ask me before sending" on the plan before it is started. */
  setPlanAutonomy: (planId: string, autonomy: 'asks_first' | 'acts_alone') => Promise<void>;
  /** The one-time responsibility note on the start card: records who accepted, when and which wording. */
  acknowledge: (version: number) => Promise<void>;
}
const noop = () => {};
export const defaultChatActions: ChatActions = { sendText: noop, respondApproval: noop, submitForm: noop, action: noop, parseCsv: async () => ({ columns: [], rows: [], total: 0 }), setPlanAutonomy: async () => {}, acknowledge: async () => {} };
export const ChatActionsContext = createContext<ChatActions>(defaultChatActions);
export const useChatActions = () => useContext(ChatActionsContext);
