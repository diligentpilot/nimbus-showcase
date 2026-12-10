import type { UIMessage } from '@/api/chat-types';

export interface HomeChip { key: 'go' | 'create' | 'replies' | 'can' | 'import' | 'connect' | 'status' | 'reach' | 'look'; label: string; /** Peach pip: this one needs the owner. */ pip?: boolean }

/** The example sentence for "Create an agent" (also what the create flow in the mock assistant recognises). */
export const CREATE_SENTENCE = 'Reach out to my leads: voice call first, then WhatsApp, then email, repeat every 2 days until they book a meeting or opt out.';

export type OpenCard = 'approval' | 'plan' | 'setup' | 'test' | null;
/** Which card (if any) the last Nimbus message holds that waits for the owner. Chips hide meanwhile, and the status line follows it. */
export function openCardKind(messages: UIMessage[]): OpenCard {
  const last = [...messages].reverse().find((m) => m.role === 'assistant');
  if (!last) return null;
  for (const p of last.parts) {
    if (p.type === 'tool' && p.state === 'approval-requested') return 'approval';
    if (p.type === 'data-plan_card' && (p.data as { status?: string }).status !== 'approved') return 'plan';
    if (p.type === 'data-setup_form' && (p.data as { status?: string }).status !== 'submitted') return 'setup';
    if (p.type === 'data-test_run_preview' && (p.data as { status?: string }).status !== 'started') return 'test';
  }
  return null;
}
export const hasOpenCard = (messages: UIMessage[]) => openCardKind(messages) !== null;

/** Chips for the arrival (three) and, in conversation mode, the contextual chips above the composer. */
export type HomeStage = 'fresh' | 'noPeople' | 'noAgent' | 'running';

/** The first thing a brand-new owner sees: ONE question with three big options. */
export const WELCOME_OPTIONS: HomeChip[] = [{ key: 'reach', label: 'Reach out to people' }, { key: 'connect', label: 'Connect WhatsApp or email' }, { key: 'look', label: 'Just look around' }];
export const WELCOME_QUESTION = 'What do you want to do first?';

/** Where the business is: nothing yet, no people, people but no agent, or an agent running. */
export function stageOf({ people, agents, running }: { people: number; agents: number; running: number }): HomeStage {
  return running > 0 ? 'running' : agents > 0 ? 'noAgent' : people > 0 ? 'noAgent' : 'noPeople';
}

export function homeChips({ needsYou, running, openCard, stage }: { needsYou: number; running: boolean; openCard: boolean; stage?: HomeStage }): HomeChip[] {
  if (running || openCard) return [];
  if (needsYou === 0 && stage === 'noPeople') return [{ key: 'import', label: 'Import my people' }, { key: 'connect', label: 'Connect WhatsApp or email' }, { key: 'can', label: 'What can you do?' }];
  if (needsYou === 0 && stage === 'noAgent') return [{ key: 'create', label: 'Create an agent' }, { key: 'connect', label: 'Connect WhatsApp or email' }, { key: 'can', label: 'What can you do?' }];
  if (needsYou === 0 && stage === 'running') return [{ key: 'status', label: 'How is it going?' }, { key: 'replies', label: 'Show replies' }, { key: 'create', label: 'Create an agent' }];
  return needsYou > 0
    ? [{ key: 'go', label: 'Go through it', pip: true }, { key: 'create', label: 'Create an agent' }, { key: 'replies', label: 'Show replies' }]
    : [{ key: 'replies', label: 'Show replies' }, { key: 'create', label: 'Create an agent' }, { key: 'can', label: 'What can you do?' }];
}
