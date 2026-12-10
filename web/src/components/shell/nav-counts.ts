import { useAgents, useApprovals, useContacts, useThreads } from '@/api/hooks';
import type { NavKey } from './nav';

/** Small counts next to nav items. Nimbus = things waiting for the owner (peach), Agents, People, Inbox = conversations needing the owner. Integrations has none. */
export function useNavCounts(): Partial<Record<NavKey, number>> {
  const needsYou = useApprovals('pending').data?.length;
  const agents = useAgents().data?.length;
  const people = useContacts().data?.length;
  const inbox = useThreads('all').data?.filter((t) => t.needsOwner).length;
  return { nimbus: needsYou, agents, people, inbox };
}
export const countLabel = (label: string, n: number | undefined, key: NavKey) => (n ? `${label}, ${n} ${key === 'nimbus' ? 'waiting for you' : key === 'inbox' ? 'need you' : ''}`.trim() : label);
