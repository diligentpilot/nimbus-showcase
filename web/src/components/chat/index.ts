// HEAVY barrel (assistant-ui, markdown, blocks). Code that runs on first paint must import from './store-context',
// './panel-context' or './actions' directly, never from here.
export { ChatStoreProvider, useChatStore, useChatState } from './store-context';
export { ChatRuntime } from './runtime';
export { AssistantPanelProvider, useAssistantPanel } from './panel-context';
export { useChatActions, ChatActionsContext, type ChatActions } from './actions';
export { RenderBlock, blockRegistry, blockToText, ApprovalCard } from './blocks';
