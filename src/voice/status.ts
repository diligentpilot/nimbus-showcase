import type { Db } from '../db.js';
import { localYmd, startOfLocalDay } from '../ops/ui-api.js';
import { voiceStatus, type VoiceStatus } from './profiles.js';

type Env = Record<string, string | undefined>;

/** Voice status of a customer workspace with "today" counted from local midnight in `tz` (default India). Used by Nimbus and the snapshot. */
export async function voiceStatusToday(db: Db, env: Env, ws: string, now: Date, tz = 'Asia/Kolkata'): Promise<VoiceStatus> {
  const [y, m, d] = localYmd(now, tz);
  return voiceStatus(db, env, ws, startOfLocalDay(y, m, d, tz));
}

/** The plain-words line about voice for the owner and for Nimbus (no ids, no keys). */
export function voiceLine(v: VoiceStatus): string {
  if (v.state === 'none') return 'Not set up yet. Our team will enable it';
  if (v.state === 'incomplete') return 'Set up, but our team is still finishing it. No calls go out until then';
  const names = v.profiles.length > 1 ? `${v.profiles.length} voice agents (default: ${v.primary?.name})` : v.primary?.name ?? 'Voice agent';
  return `Connected: ${names}${v.primary ? ` · ${v.primary.numberMasked}` : ''}`;
}
