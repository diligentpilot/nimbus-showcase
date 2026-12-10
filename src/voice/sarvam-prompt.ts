import { fileURLToPath } from 'node:url';
import { voiceAgentDefinition, callVariables } from './agent.js';
import { SARVAM_OUTPUT_VARIABLES } from '../channels/sarvam.js';
import type { LeadContext } from '../types.js';

// Prints everything to paste into the Sarvam dashboard (Agent canvas, Variables tab, Tools tab).
//   npx tsx src/voice/sarvam-prompt.ts
// Sarvam has no API to create/edit the agent (verified in their OpenAPI), so this is a manual step.

type Env = Record<string, string | undefined>;

// Input variables = exactly the keys the adapter sends (callVariables). Campaign cohorts reject variables the agent does not define.
export function sarvamInputVariables(env: Env): string[] {
  const dummy: LeadContext = {
    lead: { id: '', name: '', company: null, email: null, phone: null, status: 'ACTIVE', attrs: {}, consent: 'cold', createdAt: '' },
    timeline: [], now: '', stepsDone: { email: 0, whatsapp: 0, voice: 0 }, channelsAvailable: [], playbook: '',
  };
  return Object.keys(callVariables(dummy, '', env as NodeJS.ProcessEnv));
}

// Reuses the Bolna prompt text (voiceAgentDefinition fills `{placeholders}`); Sarvam placeholder syntax is ASSUMED to be {{name}}.
// If the dashboard wants something else, re-insert each variable with the `@` picker.
export function sarvamPrompt(env: Env): string {
  const def = voiceAgentDefinition(env as NodeJS.ProcessEnv) as any;
  const base: string = def.agent_prompts.task_1.system_prompt;
  const converted = base.replace(/\{([a-z_]+)\}/g, '{{$1}}');
  return `${converted}

TOOLS (Sarvam)
- To record a confirmed meeting call tool:book_slot. To record a do-not-contact request call tool:trigger_dnc.
- Never read out the lead_id or any internal variable.

AFTER THE CALL
- Fill the output variables: do_not_contact = yes only if the person asked not to be contacted again, otherwise no; booked_at = the agreed meeting time as ISO 8601 with +05:30 offset, empty if none; interest; notes; and for inbound enquiry calls qualification_summary, interest_level (high/medium/low/none), budget and timeline.`;
}

export function sarvamOutputVariables(): { name: string; type: string; values?: string[]; extractionPrompt: string }[] {
  return [
    { name: 'do_not_contact', type: 'Enum', values: ['yes', 'no'], extractionPrompt: 'yes if the person asked not to be called or contacted again (stop calling, remove my number, do not disturb, call mat karo); otherwise no. Default: no.' },
    { name: 'booked_at', type: 'String', extractionPrompt: 'If a specific meeting day and time was agreed, the time as ISO 8601 with +05:30 offset, e.g. 2026-11-05T15:00:00+05:30. Otherwise leave empty. Never guess.' },
    { name: 'interest', type: 'Enum', values: ['interested', 'not_now', 'not_interested', 'unclear'], extractionPrompt: 'How interested the person was in a meeting.' },
    { name: 'notes', type: 'String', extractionPrompt: 'One sentence summary of the call.' },
    { name: 'qualification_summary', type: 'String', extractionPrompt: 'Inbound enquiry calls only: one or two sentences on what the person is looking for and how serious they are. Empty if no qualification questions were answered.' },
    { name: 'interest_level', type: 'Enum', values: ['high', 'medium', 'low', 'none'], extractionPrompt: 'Inbound enquiry calls only: how keen the person is to proceed. Leave empty if the call was not an enquiry call.' },
    { name: 'budget', type: 'String', extractionPrompt: 'Inbound enquiry calls only: the budget or price range the person stated, in their words. Empty if not stated. Never guess.' },
    { name: 'timeline', type: 'String', extractionPrompt: 'Inbound enquiry calls only: when the person wants to buy/start, in their words. Empty if not stated. Never guess.' },
  ];
}

export function sarvamToolDefinitions(env: Env): Record<string, unknown>[] {
  const root = `${(env.PUBLIC_URL || 'https://YOUR-PUBLIC-URL').replace(/\/$/, '')}/voice-tools`;
  // Auth: Bearer SARVAM_WEBHOOK_SECRET (store it under Sarvam Settings > Secrets, then pick Auth: bearer). The server also accepts
  // the secret as a path segment: <root>/<secret>/<tool>, for dashboards where bearer is awkward.
  const common = { lifecycle: 'run (During conversation)', method: 'POST', auth: 'bearer token = SARVAM_WEBHOOK_SECRET (from Secrets)', max_wait_seconds: 10 };
  return [
    {
      name: 'book_slot',
      description: 'Record a confirmed meeting slot with the founder. Call only after the person agrees to a specific day and time.',
      ...common,
      url: `${root}/book_slot`,
      body: { lead_id: '@lead_id', booked_at: '<ISO 8601 datetime with +05:30 offset, supplied by the agent>' },
      if_it_fails: 'Say you will have the team confirm the time by message, then continue.',
    },
    {
      name: 'trigger_dnc',
      description: 'Call immediately when the person asks not to be contacted again. Then apologise briefly and end the call.',
      ...common,
      url: `${root}/trigger_dnc`,
      body: { lead_id: '@lead_id', reason: '<what the person said, supplied by the agent>' },
      if_it_fails: 'Apologise, say they will not be called again, and end the call.',
    },
  ];
}

export function renderSarvamSetup(env: Env): string {
  const outputs = sarvamOutputVariables().map((o) => `  - ${o.name} (${o.type}${o.values ? ': ' + o.values.join(' / ') : ''}): ${o.extractionPrompt}`).join('\n');
  return [
    '=== 1. INPUT VARIABLES (Variables tab > Input). Create ALL of these, exact names, any default value ===',
    sarvamInputVariables(env).map((v) => `  - ${v}`).join('\n'),
    '',
    '=== 2. AGENT SYSTEM PROMPT (paste into the agent instructions) ===',
    sarvamPrompt(env),
    '',
    `=== 3. OUTPUT VARIABLES (Variables tab > Output). The webhook parser reads exactly: ${SARVAM_OUTPUT_VARIABLES.join(', ')} ===`,
    outputs,
    '',
    '=== 4. API TOOLS (Tools tab). Names must match the prompt ===',
    JSON.stringify(sarvamToolDefinitions(env), null, 2),
    '',
    'NOTE: Sarvam documents neither the tool-body serialisation nor how agent-supplied parameters map into the body. In the tool editor',
    'put lead_id as @lead_id and add booked_at / reason as fields the agent fills, then press Test against your server.',
  ].join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log(renderSarvamSetup(process.env));
}
