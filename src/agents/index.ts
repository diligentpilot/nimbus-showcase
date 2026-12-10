import { existsSync, readFileSync } from 'node:fs';
import { geminiFromEnv } from '../llm/gemini.js';
import type { Researcher, Strategist, Triage, Writer } from '../types.js';
import { makeResearcher } from './researcher.js';
import { makeStrategist } from './strategist.js';
import { makeTriage } from './triage.js';
import { makeWriter } from './writer.js';

/** A live config attaches a function under this symbol on its env object; it returns the newest saved playbook. */
export const PLAYBOOK_SYMBOL = Symbol.for('gtm.playbook');

export function loadPlaybook(env: NodeJS.ProcessEnv): string {
  const live = (env as any)[PLAYBOOK_SYMBOL];
  if (typeof live === 'function') return live();
  const p = env.PLAYBOOK_PATH || './playbook.md';
  try {
    if (existsSync(p)) return readFileSync(p, 'utf8');
  } catch {
    /* ignore */
  }
  return '';
}

// Returns {} when no API key is set so the engine falls back to the baseline cadence.
// RESEARCH_MODE=off|web|grounded; default web when an LLM is configured.
export function researchModeFromEnv(env: NodeJS.ProcessEnv): 'off' | 'web' | 'grounded' {
  const m = (env.RESEARCH_MODE || 'web').toLowerCase();
  return m === 'off' || m === 'grounded' ? m : 'web';
}

export function createAgents(env: NodeJS.ProcessEnv): { strategist?: Strategist; triage?: Triage; writer?: Writer; researcher?: Researcher } {
  const strat = geminiFromEnv(env, 'strategist');
  const fast = geminiFromEnv(env, 'fast');
  if (!strat || !fast) return {};
  const mode = researchModeFromEnv(env);
  return {
    ...(mode === 'off' ? {} : {
      researcher: makeResearcher(fast, {
        mode,
        fetchDeps: env.RESEARCH_USER_AGENT ? { userAgent: env.RESEARCH_USER_AGENT } : undefined,
      }),
    }),
    strategist: makeStrategist(strat),
    triage: makeTriage(fast),
    writer: makeWriter(fast, { get senderName() { return env.SENDER_NAME; }, get companyName() { return env.COMPANY_NAME; } }),
  };
}
