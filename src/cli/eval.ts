// Replay eval: npx tsx src/cli/eval.ts <leads.json>
// leads.json: array of LeadContext (or { contexts: LeadContext[] }). Needs GEMINI_API_KEY, else uses baseline.
import { readFileSync } from 'node:fs';
import { makeStrategist } from '../agents/strategist.js';
import { loadPlaybook } from '../agents/index.js';
import { baselineStrategist } from '../baseline.js';
import { geminiFromEnv } from '../llm/gemini.js';
import type { Decision, LeadContext } from '../types.js';

export function violations(ctx: LeadContext, d: Decision): string[] {
  const v: string[] = [];
  const now = new Date(ctx.now).getTime();
  for (const a of d.actions) {
    if (a.type === 'send_message' && !ctx.channelsAvailable.includes(a.channel)) v.push(`send_message on unavailable channel ${a.channel}`);
    if (a.type === 'place_call' && !ctx.channelsAvailable.includes('voice')) v.push('place_call but voice unavailable');
    if (a.type === 'schedule_wake' && !(new Date(a.at).getTime() > now)) v.push(`schedule_wake not in future: ${a.at}`);
  }
  const last = d.actions[d.actions.length - 1];
  const hasDnc = d.actions.some((a) => a.type === 'mark_dnc');
  if (hasDnc && d.actions.length > 1) v.push('mark_dnc combined with other actions');
  if (!hasDnc && last && last.type !== 'schedule_wake' && last.type !== 'complete' && last.type !== 'escalate') v.push('does not end with schedule_wake/complete');
  if (d.actions.length === 0) v.push('no actions');
  const touches = d.actions.filter((a) => a.type === 'send_message' || a.type === 'place_call').length;
  if (touches > 2) v.push(`too many touches (${touches})`);
  return v;
}

async function main() {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: npx tsx src/cli/eval.ts <leads.json>');
    process.exit(2);
  }
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const contexts: LeadContext[] = Array.isArray(raw) ? raw : raw.contexts;
  const llm = geminiFromEnv(process.env, 'strategist');
  const playbook = loadPlaybook(process.env);
  if (!llm) console.warn('GEMINI_API_KEY not set: evaluating the baseline strategist only.');
  const strategist = llm ? makeStrategist(llm) : baselineStrategist;
  let bad = 0;
  for (const c of contexts) {
    const ctx = { ...c, playbook: c.playbook || playbook };
    const d = await strategist(ctx);
    const v = violations(ctx, d);
    if (v.length) bad++;
    console.log(`\n== ${ctx.lead.name} (${ctx.lead.company ?? '-'}) channels=[${ctx.channelsAvailable}] steps=${JSON.stringify(ctx.stepsDone)}`);
    console.log(`rationale: ${d.rationale}`);
    for (const a of d.actions) console.log('  ', JSON.stringify(a));
    console.log(v.length ? `  VIOLATIONS: ${v.join('; ')}` : '  ok');
  }
  console.log(`\n${contexts.length} contexts, ${bad} with violations`);
  process.exit(bad ? 1 : 0);
}

import { fileURLToPath } from 'node:url';
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) void main();
