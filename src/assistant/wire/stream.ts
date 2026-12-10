import type { Block } from '../blocks.js';
import type { AssistantEvent, Risk } from '../types.js';

// AssistantEvent -> the chunk vocabulary web/src/api/chat-types.ts (StreamChunk) consumes. The shapes are duplicated here on
// purpose (the backend does not import from web/); test/assistant/wire.test.ts pins them to the web types' key sets.

export type WebChannel = 'email' | 'whatsapp' | 'voice';
export type WebBlockType = 'lead_table' | 'plan_card' | 'setup_form' | 'approval_card' | 'test_run_preview' | 'chart' | 'call_transcript' | 'notice' | 'setup_checklist' | 'workflow_preview' | 'prompt' | 'start_card' | 'prospect_review';

export type StreamChunk =
  | { type: 'start'; messageId: string }
  | { type: 'text-start'; id: string }
  | { type: 'text-delta'; id: string; delta: string }
  | { type: 'text-end'; id: string }
  | { type: 'tool-input-available'; toolCallId: string; toolName: string; label: string; access: 'read' | 'write'; input?: Record<string, unknown> }
  | { type: 'tool-output-available'; toolCallId: string; output: string }
  | { type: 'tool-output-error'; toolCallId: string; errorText: string }
  | { type: 'tool-approval-request'; toolCallId: string; approvalId: string }
  | { type: `data-${WebBlockType}`; id: string; data: Record<string, unknown> }
  | { type: 'error'; errorText: string }
  | { type: 'finish' };

const readable = (name: string) => { const s = name.replace(/[_-]+/g, ' ').trim(); return s ? s[0]!.toUpperCase() + s.slice(1) : 'Working'; };
const CHANNELS = new Set(['email', 'whatsapp', 'voice', 'instagram', 'facebook']);

/** Our block vocabulary -> the web's. Blocks the web has no card for yet degrade to a notice (never dropped silently). */
export function blockToWeb(b: Block): { type: WebBlockType; data: Record<string, unknown> } {
  const w = blockToWebInner(b);
  return b.updated ? { ...w, data: { ...w.data, updated: true } } : w;
}
function blockToWebInner(b: Block): { type: WebBlockType; data: Record<string, unknown> } {
  switch (b.type) {
    case 'notice': return { type: 'notice', data: { v: 1, level: b.level, ...(b.title ? { title: b.title } : {}), text: b.text, ...(b.action ? { action: b.action } : {}) } };
    case 'setup_checklist': return { type: 'setup_checklist', data: { v: 1, title: b.title, items: b.items, progress: b.progress, ...(b.action ? { action: b.action } : {}) } };
    case 'workflow_preview': return { type: 'workflow_preview', data: { v: 1, title: b.title, trigger: b.trigger, steps: b.steps } };
    case 'prompt': return { type: 'prompt', data: { v: 1, promptKind: b.promptKind, promptId: b.promptId, question: b.question, ...(b.multi ? { multi: true } : {}), ...(b.options ? { options: b.options } : {}), ...(b.fields ? { fields: b.fields } : {}) } };
    case 'lead_table': return { type: 'lead_table', data: { v: 1, ...(b.title ? { title: b.title } : {}), ...(b.total !== undefined ? { total: b.total } : {}), rows: b.rows.map((r) => ({ id: r.leadId, name: r.name, ...(r.company ? { company: r.company } : {}), status: r.status, ...(r.channel ? { channel: r.channel } : {}), ...(r.lastActivity ? { lastActivity: r.lastActivity } : {}), ...(r.note ? { note: r.note } : {}) })), ...(b.actions ? { actions: b.actions } : {}) } };
    case 'chart': return { type: 'chart', data: { v: 1, kind: b.kind === 'line' ? 'line' : 'bar', title: b.title, ...(b.unit ? { unit: b.unit } : {}), points: b.points } };
    case 'call_transcript': return { type: 'call_transcript', data: { v: 1, contactName: b.leadName ?? 'Contact', durationSec: b.durationSec ?? 0, outcome: b.intent ?? (b.answered ? 'Answered' : 'No answer'), ...(b.summary ? { summary: b.summary } : {}), lines: b.lines.map((l) => ({ who: l.who === 'ai' ? 'agent' : 'contact', text: l.text })) } };
    case 'campaign_plan': return { type: 'plan_card', data: { v: 1, planId: b.id ?? 'plan', name: b.title, summary: `${b.audience.count} people. ${b.audience.description}`, steps: b.steps.map((s, i) => ({ id: `s${i + 1}`, text: s.intent, channel: s.channel })), stopWhen: b.safeguards, status: 'draft' } };
    case 'approval_card': return { type: 'approval_card', data: { v: 1, approvalId: b.toolCallId ?? String(b.approvalId ?? ''), title: b.summary, channel: b.channel ?? 'email', recipient: b.leadName ?? '', ...(b.subject ? { subject: b.subject } : {}), body: b.body ?? b.summary, ...(b.policyNotes?.length ? { why: b.policyNotes.join(' ') } : {}), status: b.status === 'blocked' ? 'skipped' : b.status === 'rejected' ? 'denied' : b.status, testMode: true } };
    case 'plan_card': case 'setup_form': case 'test_run_preview': case 'start_card': case 'prospect_review': { const { type, id: _id, ...data } = b; return { type, data: data as Record<string, unknown> }; }
    default: return { type: 'notice', data: { v: 1, level: 'info', title: readable((b as Block).type), text: 'Nimbus shared a result that cannot be drawn as a card here.' } };
  }
}

/**
 * Stateful converter. Text is bracketed with text-start/text-end ids; a tool call closes any open text; `approval_request`
 * becomes the web's tool-input-available (card data in `input`) + tool-approval-request pair, keyed by the tool call id.
 * Always ends with exactly one `finish`.
 */
export async function* toStreamChunks(events: AsyncIterable<AssistantEvent>): AsyncGenerator<StreamChunk> {
  let mid = 'a_unknown', n = 0, openText: string | null = null, finished = false;
  const risks = new Map<string, Risk | 'unknown'>();
  const names = new Map<string, string>();
  const labels = new Map<string, string>();
  const id = (p: string) => `${mid}_${p}${++n}`;
  const closeText = function* (): Generator<StreamChunk> { if (openText) { yield { type: 'text-end', id: openText }; openText = null; } };

  for await (const e of events) {
    switch (e.type) {
      case 'start': mid = e.messageId; yield { type: 'start', messageId: e.messageId }; break;
      case 'step': case 'usage': break;
      case 'text_delta':
        if (!openText) { openText = id('t'); yield { type: 'text-start', id: openText }; }
        yield { type: 'text-delta', id: openText, delta: e.text };
        break;
      case 'tool_call_start': risks.set(e.toolCallId, e.risk); names.set(e.toolCallId, e.name); labels.set(e.toolCallId, readable(e.name)); break;
      case 'tool_call_args': {
        yield* closeText();
        const risk = risks.get(e.toolCallId) ?? 'unknown';
        yield { type: 'tool-input-available', toolCallId: e.toolCallId, toolName: e.name, label: labels.get(e.toolCallId) ?? readable(e.name), access: risk === 'read' ? 'read' : 'write', ...(e.args && typeof e.args === 'object' && !Array.isArray(e.args) ? { input: e.args as Record<string, unknown> } : {}) };
        break;
      }
      case 'tool_call_result':
        yield* closeText();
        yield e.ok ? { type: 'tool-output-available', toolCallId: e.toolCallId, output: e.summary } : { type: 'tool-output-error', toolCallId: e.toolCallId, errorText: e.error?.message ?? e.summary };
        break;
      case 'block': {
        yield* closeText();
        const w = blockToWeb(e.block);
        yield { type: `data-${w.type}`, id: e.block.id ?? id('b'), data: w.data };
        break;
      }
      case 'approval_request': {
        yield* closeText();
        const a = e.args && typeof e.args === 'object' ? (e.args as Record<string, unknown>) : {};
        // The web's approval card is message shaped (channel, recipient, body). Tool approvals reuse it until a tool variant exists.
        const card = { v: 1, approvalId: e.toolCallId, title: e.summary, channel: CHANNELS.has(String(a.channel)) ? String(a.channel) : 'email', recipient: typeof a.to === 'string' ? a.to : typeof a.recipient === 'string' ? a.recipient : '', body: e.summary, why: `Needs your approval (${e.risk}).`, status: 'pending', tool: e.name };
        yield { type: 'tool-input-available', toolCallId: e.toolCallId, toolName: 'request_approval', label: 'Asking for your approval', access: 'write', input: card };
        yield { type: 'tool-approval-request', toolCallId: e.toolCallId, approvalId: e.toolCallId };
        break;
      }
      case 'error': yield* closeText(); yield { type: 'error', errorText: e.message }; break;
      case 'finish': yield* closeText(); if (!finished) { finished = true; yield { type: 'finish' }; } break;
    }
  }
  yield* closeText();
  if (!finished) yield { type: 'finish' };
}

/** One SSE frame per chunk (AI SDK UI message stream framing) and the [DONE] terminator. */
export const sseFrame = (c: StreamChunk) => `data: ${JSON.stringify(c)}\n\n`;
export const SSE_DONE = 'data: [DONE]\n\n';
