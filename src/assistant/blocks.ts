import { z } from 'zod';

// Generative-UI block schema. Versioned: every block carries `v`. Additive changes keep v; breaking changes bump it.
// All strings are PLAIN TEXT (lead-written text may appear in them): renderers must use textContent / escaped markdown, never raw HTML.
export const BLOCK_SCHEMA_VERSION = 1 as const;

const s = (n: number) => z.string().max(n);
const id = s(80).optional();
/** `updated`: this card replaces an earlier one in the thread whose data changed (set by the server's card discipline, never by the model). */
const base = { v: z.literal(BLOCK_SCHEMA_VERSION), id, updated: z.boolean().optional() };
const channel = z.enum(['email', 'whatsapp', 'voice', 'instagram', 'facebook']);
const action = z.object({ label: s(60), prompt: s(300) }); // clicking sends `prompt` as the next user message

/**
 * Same-app paths a card button may open. Must start with /app/ and name a known screen; never an external URL, a protocol-relative
 * path, a backslash or a dot segment. Mirrored in web/src/lib/safe-href.ts.
 */
const KNOWN_APP_PATH = /^\/app\/(?:|nimbus|home|agents(?:\/[A-Za-z0-9_-]{1,80})?|people(?:\/[A-Za-z0-9_-]{1,80})?|inbox|integrations|settings)\/?(?:\?open=(?:whatsapp|email|voice))?$/;
export const isSafeAppHref = (h: unknown): h is string => typeof h === 'string' && h.length <= 200 && !/[\\\s]|\.\./.test(h) && !h.startsWith('//') && KNOWN_APP_PATH.test(h);
/** A button that either sends `prompt` as the next message or opens a same-app page (`href`, validated). */
const navAction = z.object({ label: s(60), prompt: s(300).optional(), href: s(200).optional() })
  .refine((a) => (a.prompt !== undefined) !== (a.href !== undefined), { message: 'give a prompt or an href, not both' })
  .refine((a) => a.href === undefined || isSafeAppHref(a.href), { message: 'href must be a known path inside the app (starting with /app/)' });

export const leadTableBlock = z.object({
  ...base, type: z.literal('lead_table'),
  title: s(120).optional(),
  rows: z.array(z.object({
    leadId: s(80), name: s(200), company: s(200).nullish(), status: s(40),
    channel: channel.nullish(), lastActivity: s(200).nullish(), note: s(300).nullish(), badge: s(40).nullish(),
  })).max(100),
  total: z.number().int().nonnegative().optional(),
  actions: z.array(action).max(4).optional(),
});

export const approvalCardBlock = z.object({
  ...base, type: z.literal('approval_card'),
  approvalId: z.number().int().optional(), // engine approvals row (kind message|call)
  toolCallId: s(80).optional(), // chat-level approval of a tool call (kind tool)
  kind: z.enum(['message', 'call', 'tool']),
  status: z.enum(['pending', 'approved', 'rejected', 'blocked']),
  risk: z.enum(['read', 'write-internal', 'outbound', 'irreversible']),
  summary: s(400),
  leadId: s(80).optional(), leadName: s(200).optional(),
  channel: channel.optional(), subject: s(300).optional(), body: s(5000).optional(),
  policyNotes: z.array(s(300)).max(10).optional(), // why a rule held it, in plain language
});

export const campaignPlanBlock = z.object({
  ...base, type: z.literal('campaign_plan'),
  title: s(160),
  audience: z.object({ count: z.number().int().nonnegative(), reachable: z.number().int().nonnegative().optional(), description: s(300) }),
  steps: z.array(z.object({ day: z.number().int().nonnegative(), channel, intent: s(300) })).min(1).max(12),
  safeguards: z.array(s(200)).max(10),
  needsApproval: z.boolean(),
});

export const callTranscriptBlock = z.object({
  ...base, type: z.literal('call_transcript'),
  leadId: s(80), leadName: s(200).optional(), answered: z.boolean(),
  durationSec: z.number().nonnegative().optional(), intent: s(40).optional(), summary: s(600).optional(),
  lines: z.array(z.object({ who: z.enum(['ai', 'lead']), text: s(1000) })).max(200),
});

export const chartBlock = z.object({
  ...base, type: z.literal('chart'),
  kind: z.enum(['bar', 'line', 'funnel']),
  title: s(160), unit: s(20).optional(),
  points: z.array(z.object({ label: s(60), value: z.number() })).min(1).max(60),
});

export const setupChecklistBlock = z.object({
  ...base, type: z.literal('setup_checklist'),
  title: s(160),
  items: z.array(z.object({ id: s(60), label: s(160), done: z.boolean(), detail: s(300).optional(), action: navAction.optional(), changed: z.boolean().optional() })).max(20),
  action: navAction.optional(), // the single most useful next step
  progress: z.object({ done: z.number().int().nonnegative(), total: z.number().int().nonnegative() }),
});

export const workflowPreviewBlock = z.object({
  ...base, type: z.literal('workflow_preview'),
  title: s(160), trigger: s(200),
  steps: z.array(z.object({
    id: s(40), label: s(120), kind: z.enum(['message', 'wait', 'condition', 'handoff', 'call', 'task']), detail: s(300).optional(),
  })).min(1).max(20),
});

export const noticeBlock = z.object({
  ...base, type: z.literal('notice'),
  level: z.enum(['info', 'success', 'warning', 'error']),
  title: s(120).optional(), text: s(800),
  action: navAction.optional(),
});

// form / choice prompt: the user's answer comes back as the next user message (the UI formats it as `field: value` lines).
export const promptBlock = z.object({
  ...base, type: z.literal('prompt'),
  promptKind: z.enum(['choice', 'form']),
  promptId: s(60), question: s(300), multi: z.boolean().optional(),
  options: z.array(z.object({ value: s(80), label: s(120) })).max(12).optional(),
  fields: z.array(z.object({
    name: s(40), label: s(120), type: z.enum(['text', 'textarea', 'select', 'number']), required: z.boolean().optional(),
    options: z.array(z.object({ value: s(80), label: s(120) })).max(20).optional(),
  })).max(10).optional(),
});

// Create-agent-by-sentence cards (unit 4.4). Same shapes as the web's plan_card / setup_form / test_run_preview (web/src/api/chat-types.ts),
// so the stream maps them one to one. Channels use the web words: whatsapp | email | call. They are drawn only by propose_agent,
// check_agent_setup and test_run_agent (render_block refuses them): the ids inside refer to a server-side draft.
const webChannel = s(20); // whatsapp | email | call
export const planCardBlock = z.object({
  ...base, type: z.literal('plan_card'),
  planId: s(80), name: s(160), summary: s(500).optional(),
  steps: z.array(z.object({ id: s(40), text: s(300), channel: webChannel.optional(), timing: s(80).optional() })).min(1).max(20),
  stopWhen: z.array(s(200)).max(10),
  status: z.enum(['draft', 'approved']).optional(),
  /** Plain facts shown under the steps: when it runs, who approves, the daily limit, what is missing. */
  details: z.array(s(200)).max(10).optional(),
  missing: z.array(s(80)).max(10).optional(),
});
const setupField = z.object({
  name: s(40), label: s(120), type: z.enum(['text', 'email', 'url', 'csv', 'select', 'connect', 'choice']), required: z.boolean().optional(),
  options: z.array(z.object({ value: s(80), label: s(120), hint: s(200).optional() })).max(20).optional(),
  placeholder: s(120).optional(), help: s(200).optional(), question: s(200).optional(), button: s(60).optional(),
});
export const setupFormBlock = z.object({
  ...base, type: z.literal('setup_form'),
  formId: s(80), title: s(160), intro: s(300).optional(),
  fields: z.array(setupField).min(1).max(10),
  submitLabel: s(60).optional(), status: z.enum(['open', 'submitted']).optional(),
  step: z.object({ n: z.number().int().min(1), of: z.number().int().min(1) }).optional(),
});
export const testRunPreviewBlock = z.object({
  ...base, type: z.literal('test_run_preview'),
  runId: s(80), agentName: s(160),
  people: z.array(z.object({ name: s(200), company: s(200).optional(), channel: s(60), sample: z.boolean().optional() })).max(3),
  totalPeople: z.number().int().nonnegative(),
  messages: z.array(z.object({
    to: s(120), channel: webChannel, text: s(2000),
    person: s(200).optional(), subject: s(300).optional(), held: z.boolean().optional(), reason: s(300).optional(), retryAt: s(40).optional(),
  })).max(30),
  status: z.enum(['preview', 'started']).optional(),
  nothingSent: z.literal(true).optional(),
});

/** Drawn only by the server (start_agent's approval step): what approving "Approve and start" does, in plain words. Information only: the buttons live on the approval card below it. */
export const startCardBlock = z.object({
  ...base, type: z.literal('start_card'),
  agentId: s(80), agentName: s(160), goal: s(500).optional(),
  channels: z.array(z.object({ channel: webChannel, name: s(40), connected: z.boolean() })).max(3),
  steps: z.array(z.object({ id: s(40), text: s(300), channel: webChannel.optional(), timing: s(80).optional() })).max(20),
  schedule: s(160), autonomy: z.enum(['asks_first', 'acts_alone']),
  stopWhen: z.array(s(200)).max(10),
  totalPeople: z.number().int().nonnegative(),
  sample: z.boolean().optional(),
  messages: z.array(z.object({
    to: s(120), channel: webChannel, text: s(2000), person: s(200).optional(), subject: s(300).optional(), held: z.boolean().optional(), reason: s(300).optional(),
  })).max(6),
  nextLine: s(300),
  /** Who it is for (names), exact timing notes and anything that would delay or hold a send, each a short plain sentence. */
  audience: s(300).optional(), notes: z.array(s(300)).max(8).optional(),
  /** A plan that is not started yet: the card shows the inline switch "Send on its own" / "Ask me before sending" (agentId is then the draft id). */
  switchable: z.boolean().optional(),
  /** A normal contact whose cadence the spacing rules would hold: the card offers "this is my own number" (the owner then answers Yes or No on the mark_test_contact card). */
  testContactOffer: z.object({ leadId: s(80), name: s(120) }).optional(),
  /** Free sending mode: what the owner should know about the real audience and the account (max 3 lines, detail collapsed). Information only. */
  headsUp: z.object({ lines: z.array(s(300)).max(3), detail: z.array(s(400)).max(6) }).optional(),
  /** The one-time responsibility note, shown until a person accepts it (the button records who, when and which wording). */
  ack: z.object({ version: z.number().int().positive(), text: s(1200), button: s(60) }).optional(),
  /** The preflight verdict (unit 6.11): the real code run in a throwaway copy, so "will this work" is answered before the owner decides. */
  check: z.object({
    verdict: z.enum(['ready', 'ready_with_heads_up', 'will_not_work']), line: s(500), blockers: z.array(s(300)).max(5), headsUps: z.array(s(300)).max(5),
    sends: z.array(z.object({ when: s(60), person: s(120), channel: s(20), text: s(300) })).max(6), moreSends: z.number().int().nonnegative().optional(),
    fixes: z.array(z.object({ id: s(40), label: s(80), href: s(200).optional() })).max(4), note: s(300).optional(),
  }).optional(),
  /** A change to an agent that already exists (edit, resume, merge): what is different and what happens to the people already in it. */
  change: z.object({
    kind: z.enum(['update', 'resume', 'merge']), title: s(200),
    diff: z.array(z.object({ label: s(80), from: s(300).optional(), to: s(300) })).max(12), impact: z.array(s(300)).max(6),
  }).optional(),
  /** Set by the server once the owner decided, so the SAME card shows the outcome ("Started: 1 person, first message at 19:26") instead of a new message. */
  outcome: s(300).optional(),
});

export const prospectReviewBlock = z.object({
  ...base,
  type: z.literal('prospect_review'),
  searchId: s(80),
  query: s(200),
  location: s(200),
  status: z.enum(['open', 'added', 'expired']),
  source: z.enum(['google_places', 'grounded_search', 'fake']),
  totalFound: z.number().int().nonnegative(),
  matchedCount: z.number().int().nonnegative(),
  selectedCount: z.number().int().nonnegative(),
  maybeCount: z.number().int().nonnegative(),
  duplicateCount: z.number().int().nonnegative(),
  addedCount: z.number().int().nonnegative().optional(),
  samples: z.array(z.object({
    id: s(80),
    name: s(200),
    area: s(200).nullish(),
    website: s(300).nullish(),
    phone: s(140).nullish(),
    email: s(240).nullish(),
    match: z.enum(['yes', 'maybe', 'no']),
    confidence: z.enum(['high', 'medium', 'low']),
    matchReason: s(300),
    channels: z.array(z.enum(['whatsapp', 'call', 'email'])).max(3),
    duplicate: z.boolean().optional(),
  })).max(10),
  channels: z.object({
    whatsapp: z.number().int().nonnegative(),
    call: z.number().int().nonnegative(),
    email: z.number().int().nonnegative(),
    isHeuristic: z.literal(true),
  }),
  estimatedCostInr: z.number().nonnegative(),
  remainingDailySearches: z.number().int().nonnegative(),
  remainingDailyAdds: z.number().int().nonnegative(),
  dndHeadsUp: s(300),
  note: s(300).optional(),
  actions: z.array(action).max(4).optional(),
});

export const blockSchema = z.discriminatedUnion('type', [
  leadTableBlock, approvalCardBlock, campaignPlanBlock, callTranscriptBlock, chartBlock,
  setupChecklistBlock, workflowPreviewBlock, noticeBlock, promptBlock, planCardBlock, setupFormBlock, testRunPreviewBlock, startCardBlock,
  prospectReviewBlock,
]);

export type Block = z.infer<typeof blockSchema>;
export type BlockType = Block['type'];
export const BLOCK_TYPES = blockSchema.options.map((o) => o.shape.type.value) as BlockType[];

/** Validate an untrusted object as a block. Fills `v`. Returns a result, never throws. */
export function parseBlock(input: unknown): { ok: true; block: Block } | { ok: false; error: string } {
  const withV = input && typeof input === 'object' ? { v: BLOCK_SCHEMA_VERSION, ...(input as object) } : input;
  const r = blockSchema.safeParse(withV);
  if (r.success) return { ok: true, block: r.data };
  return { ok: false, error: r.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ') };
}

/** Build a block without hand-writing `v`. Throws on invalid input (programmer error in our own tools). */
export function mkBlock<T extends BlockType>(type: T, props: Omit<Extract<Block, { type: T }>, 'type' | 'v'>): Extract<Block, { type: T }> {
  const r = parseBlock({ type, ...props });
  if (!r.ok) throw new Error(`invalid ${type} block: ${r.error}`);
  return r.block as Extract<Block, { type: T }>;
}
