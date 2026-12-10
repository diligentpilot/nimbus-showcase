import type { ReactNode } from 'react';
import { HomeMessages } from './Thread';
import { ChatRuntime } from './runtime';

/** Lazy entry for Nimbus Home: the chat engine (assistant-ui, markdown, blocks) behind one dynamic import. `top` is the day-summary row. */
export default function HomeConversation({ top }: { top?: ReactNode }) {
  return <ChatRuntime><HomeMessages top={top} /></ChatRuntime>;
}
