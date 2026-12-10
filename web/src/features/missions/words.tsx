import type { Mission } from '@/api/types';
import { Pill } from '@/features/agents/parts';

const ENDED = { target_reached: 'Target reached', deadline_passed: 'Ended: deadline passed', stopped_by_owner: 'Stopped by you' } as const;
export function MissionState({ mission }: { mission: Pick<Mission, 'status' | 'endedReason'> }) {
  if (mission.status === 'ended') return <Pill tone={mission.endedReason === 'target_reached' ? 'ok' : ''} dot>{ENDED[mission.endedReason ?? 'stopped_by_owner']}</Pill>;
  return mission.status === 'running' ? <Pill tone="ok" dot>Running</Pill> : mission.status === 'paused' ? <Pill dot>Paused</Pill> : <Pill tone="info" dot>Not started</Pill>;
}
export const achievedWords = (m: Pick<Mission, 'progress'>) => (m.progress.target ? `${m.progress.achieved} of ${m.progress.target}` : String(m.progress.achieved));
export const daysWords = (n: number | null) => (n === null ? '' : n === 0 ? 'Last day or over' : n === 1 ? '1 day left' : `${n} days left`);
