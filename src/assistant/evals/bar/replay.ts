import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { ReplayScenario } from '../../incidents.js';
import { REPLAY_DIR } from '../../../cli/incidents.js';
import { act, check, say, type BarSession, type Scenario } from './dsl.js';

// `npm run incidents -- replay <id>` writes a scenario file (the owner's messages and the model's recorded tool sequence). Every file in
// evals/bar/replays/ becomes a permanent member of the bar: it replays the failing turn through the real route and requires that the turn now
// ends in words, within the step budget, with no repeated cards. The tool arguments were redacted when stored, so a replay checks the harness
// (guards, resolvers, fallbacks), not the original data.

export function loadReplays(dir = REPLAY_DIR): ReplayScenario[] {
  try { return readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as ReplayScenario); } catch { return []; }
}

export async function runReplay(s: BarSession, r: ReplayScenario): Promise<void> {
  const msgs = r.ownerMessages;
  for (const m of msgs.slice(0, -1)) await s.turn(m, [say('Noted.')], { skipChecks: true });
  let n = 0;
  const plays = r.steps.filter((st) => st.tools.length).slice(0, r.expect.maxSteps - 1).map((st) => act('', ...st.tools.map((t): [string, string, unknown] => [`rp${++n}`, t.name, t.args])));
  const t = await s.turn(msgs[msgs.length - 1]!, [...plays, say('I looked into that and here is where it stands.')]);
  check(t.modelSteps <= r.expect.maxSteps, `replay used ${t.modelSteps} steps`);
}

export const replayScenarios = (dir?: string): Scenario[] => loadReplays(dir).map((r) => ({ id: r.id, group: 'replay', title: r.title, run: (s: BarSession) => runReplay(s, r) }));
