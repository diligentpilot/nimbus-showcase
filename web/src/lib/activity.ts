import type { Agent, Approval, FeedItem, MemoryGroup, MemoryItem } from '@/api/types';
import { formatTime, timeAgo } from './format';

/** Pure builders for the Activity / Memory popover (unit-tested). */

export interface WorkingRow { id: string; tone: 'ok' | 'wait'; name: string; text: string }
export interface RecentRow { id: string; when: string; text: string }

/** "Working on": one row per running agent. Peach dot (wait) when that agent is waiting for the owner. */
export function buildWorkingOn(agents: Agent[], approvals: Approval[]): WorkingRow[] {
  return agents.filter((a) => a.status === 'running').map((a) => {
    const waiting = approvals.filter((p) => p.status === 'pending' && p.agentId === a.id).length;
    return waiting > 0
      ? { id: a.id, tone: 'wait' as const, name: a.name, text: `waiting on you for ${waiting} ${waiting === 1 ? 'reply' : 'replies'}` }
      : { id: a.id, tone: 'ok' as const, name: a.name, text: a.today.contacted > 0 ? `reached ${a.today.contacted} ${a.today.contacted === 1 ? 'person' : 'people'} today` : 'is ready for the next lead' };
  });
}

/** "Recent": newest first; clock time today, otherwise "Yesterday" or "2 d ago". */
export function buildRecent(feed: FeedItem[], now: Date, limit = 5): RecentRow[] {
  return [...feed].sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit).map((f) => {
    const ageH = (now.getTime() - Date.parse(f.at)) / 3_600_000;
    const sameDay = new Date(f.at).toDateString() === now.toDateString();
    return { id: f.id, when: sameDay ? formatTime(f.at) : ageH < 48 ? 'Yesterday' : timeAgo(f.at, now.getTime()), text: f.text };
  });
}

export const MEMORY_GROUPS: { id: MemoryGroup; title: string }[] = [
  { id: 'business', title: 'Your business' },
  { id: 'preferences', title: 'How you like things' },
  { id: 'people', title: 'About people' },
];
export const MEMORY_NOTE = 'Everything here comes from what you told me. Forget anything and I will stop using it.';

/** Groups the memory items in the fixed display order, dropping empty groups. */
export function groupMemory(items: MemoryItem[]): { id: MemoryGroup; title: string; items: MemoryItem[] }[] {
  return MEMORY_GROUPS.map((g) => ({ ...g, items: items.filter((m) => m.group === g.id) })).filter((g) => g.items.length > 0);
}
