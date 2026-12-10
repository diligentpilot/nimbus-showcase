import type { Approval, DecisionResult } from '../types';
import type { ChatRequest, ChatThread, StreamChunk, ToolPart, UIMessage, UIPart } from '../chat-types';
import { approvalToPart, toDataPart } from '../chat-blocks';
import { ApiError } from './errors';
import type { Transport } from './transport';

/** Nimbus over the real backend: SSE stream, stored thread, pending approvals and decisions (see docs/team/api-v1.md, "Nimbus thread and approvals"). */

/* ------------------------------------------------------------------ SSE */

/**
 * Yields the data payload of each server-sent-events frame. Frames may be split across network chunks anywhere (even inside a
 * multi-byte character), so bytes are decoded as a stream and a frame ends only at a blank line. A final frame without the blank line is still delivered.
 */
export async function* sseData(body: ReadableStream<Uint8Array> | null, signal?: AbortSignal): AsyncGenerator<string> {
  if (!body) return;
  const reader = body.getReader();
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
  const dec = new TextDecoder();
  let buf = '';
  const frame = (raw: string): string | null => {
    const data: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue; // comment or keep-alive
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    return data.length ? data.join('\n') : null;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      for (let m = /\r?\n\r?\n/.exec(buf); m; m = /\r?\n\r?\n/.exec(buf)) {
        const f = frame(buf.slice(0, m.index));
        buf = buf.slice(m.index + m[0].length);
        if (f !== null) yield f;
      }
    }
    buf += dec.decode();
    const last = frame(buf);
    if (last !== null) yield last;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    void reader.cancel().catch(() => {});
  }
}

const CHANNELS = new Set(['email', 'whatsapp', 'call', 'instagram', 'facebook']);
const RISKS = new Set(['read', 'write-internal', 'outbound', 'irreversible']);

/**
 * One parsed frame -> the web StreamChunk, or null to ignore it. Block types the app has no card for degrade to a notice.
 * The backend's tool approval arrives as a `request_approval` row shaped like a message card: it is turned into the tool variant
 * (summary + risk) so the card does not pretend to be an email.
 */
export function toChunk(raw: unknown): StreamChunk | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  if (typeof c.type !== 'string') return null;
  const t: string = c.type;
  if (t.startsWith('data-')) {
    const p = toDataPart(t.slice(5), String(c.id ?? `b_${Math.random().toString(36).slice(2, 8)}`), c.data);
    return { type: p.type, id: p.id, data: p.data } as StreamChunk;
  }
  switch (t) {
    case 'start': return { type: 'start', messageId: String(c.messageId ?? '') };
    case 'text-start': case 'text-end': return { type: t, id: String(c.id ?? '') };
    case 'text-delta': return { type: 'text-delta', id: String(c.id ?? ''), delta: String(c.delta ?? '') };
    case 'tool-input-available': {
      const input = c.input && typeof c.input === 'object' ? (c.input as Record<string, unknown>) : undefined;
      const id = String(c.toolCallId ?? '');
      if (c.toolName === 'request_approval' && input) {
        const why = typeof input.why === 'string' ? input.why : '';
        const risk = /\(([a-z-]+)\)/.exec(why)?.[1] ?? '';
        const summary = String(input.title ?? input.body ?? 'Nimbus wants to do something');
        const card = { v: 1, kind: 'tool', approvalId: id, title: summary, channel: CHANNELS.has(String(input.channel)) ? input.channel : 'email', recipient: '', body: summary, ...(RISKS.has(risk) ? { risk } : {}), ...(typeof input.tool === 'string' ? { tool: input.tool } : {}), status: 'pending' };
        return { type: 'tool-input-available', toolCallId: id, toolName: 'request_approval', label: 'Asking for your approval', access: 'write', input: card };
      }
      return { type: 'tool-input-available', toolCallId: id, toolName: String(c.toolName ?? 'tool'), label: String(c.label ?? c.toolName ?? 'Working'), access: c.access === 'read' ? 'read' : 'write', ...(input ? { input } : {}) };
    }
    case 'tool-output-available': return { type: 'tool-output-available', toolCallId: String(c.toolCallId ?? ''), output: String(c.output ?? '') };
    case 'tool-output-error': return { type: 'tool-output-error', toolCallId: String(c.toolCallId ?? ''), errorText: String(c.errorText ?? 'That step did not work.') };
    case 'tool-approval-request': return { type: 'tool-approval-request', toolCallId: String(c.toolCallId ?? ''), approvalId: String(c.approvalId ?? c.toolCallId ?? '') };
    case 'approval-decided': return { type: 'approval-decided', toolCallId: String(c.toolCallId ?? ''), decision: c.decision === 'denied' ? 'denied' : 'approved' };
    case 'error': return { type: 'error', errorText: String(c.errorText ?? 'The assistant could not finish.') };
    case 'continuing': return { type: 'continuing' };
    case 'finish': return { type: 'finish' };
    default: return null;
  }
}

/** What the person types for a card tap: the backend has no separate handler, so every UI action goes through the stream as a plain user message. */
export function messageForRequest(req: ChatRequest): string {
  if (req.formResponse) {
    const entries = Object.entries(req.formResponse.values);
    if (entries.length === 1 && entries[0]![1].trim().toLowerCase() === 'later') return 'later';
    return entries.map(([k, v]) => `${k}: ${v}`).join('\n');
  }
  if (req.action) return req.action.type === 'approve_plan' ? 'Looks right, create it' : 'Start it';
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i]!;
    if (m.role === 'user') return m.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n').trim();
  }
  return '';
}

const notice = (title: string, text: string, level: 'info' | 'warning' | 'error' = 'warning'): StreamChunk[] =>
  [{ type: 'data-notice', id: `notice_${Date.now().toString(36)}`, data: { v: 1, level, title, text } }, { type: 'finish' }];

/** A failure before the stream starts becomes an in-thread notice (never only a toast). */
export function failureChunks(e: unknown): StreamChunk[] {
  const err = e instanceof ApiError ? e : null;
  if (err?.status === 503 && err.code === 'assistant_not_configured') return notice('Nimbus is not switched on yet', 'The assistant has not been set up on this server, so it cannot answer. Ask whoever manages the server to turn it on, then try again.');
  if (err?.status === 429) return notice('Slow down a little', 'You are sending messages quickly. Wait a few seconds, then try again.', 'info');
  if (err?.status === 403) return notice('You cannot talk to Nimbus here', 'Your role in this workspace is read only. Ask an owner or admin to change it.', 'error');
  return [{ type: 'error', errorText: err?.message || 'The assistant could not finish. Your message is saved, so you can try again.' }];
}

/** POST .../assistant/stream and turn the SSE frames into the same AsyncIterable of StreamChunk the mock produces. Stops quietly when `signal` aborts. */
export async function* streamAssistant(http: Transport, path: string, req: ChatRequest, signal: AbortSignal): AsyncGenerator<StreamChunk> {
  const message = messageForRequest(req);
  if (!message) { yield { type: 'error', errorText: 'There was nothing to send.' }; return; }
  let res: Response;
  try { res = await http.stream(path, { message }, signal); }
  catch (e) {
    if (signal.aborted) return;
    yield* failureChunks(e);
    return;
  }
  let ended = false;
  try {
    for await (const data of sseData(res.body, signal)) {
      if (signal.aborted) return;
      if (data.trim() === '[DONE]') { ended = true; break; }
      let parsed: unknown;
      try { parsed = JSON.parse(data); } catch { continue; }
      const chunk = toChunk(parsed);
      if (!chunk) continue;
      if (chunk.type === 'finish') ended = true;
      yield chunk;
    }
  } catch {
    if (signal.aborted) return;
    yield { type: 'error', errorText: 'The connection dropped before Nimbus finished. Your message is saved, so you can try again.' };
    return;
  }
  if (signal.aborted) return;
  if (!ended) yield { type: 'error', errorText: 'The connection dropped before Nimbus finished. Your message is saved, so you can try again.' };
}

/* ------------------------------------------------------------------ thread */

interface StoredToolCall { toolCallId: string; name: string; risk?: string; ok?: boolean; summary?: string; approval?: { state: 'pending' | 'approved' | 'rejected' | 'expired' } }
interface StoredMessage { id: string; role: 'user' | 'assistant'; content: string; createdAt: string; toolCalls?: StoredToolCall[]; blocks?: { id?: string; type: string; data: unknown }[] }
export interface ThreadResponse { conversationId: string | null; messages?: StoredMessage[]; hasMore?: boolean; approvals?: unknown[]; working?: boolean }

const readable = (name: string) => { const s = name.replace(/[_-]+/g, ' ').trim(); return s ? s[0]!.toUpperCase() + s.slice(1) : 'Working'; };

function toolPart(t: StoredToolCall): ToolPart | null {
  if (t.approval) {
    const a: Approval = { id: t.toolCallId, agentId: '', agentName: 'Nimbus', contactId: '', contactName: '', channel: 'email', body: t.summary ?? '', why: '', createdAt: '', status: 'pending', kind: 'tool', summary: t.summary ?? readable(t.name), tool: t.name, ...(t.risk && RISKS.has(t.risk) ? { risk: t.risk as Approval['risk'] } : {}) };
    const base = approvalToPart(a);
    if (t.approval.state === 'pending') return base;
    if (t.approval.state === 'approved') return { ...base, state: 'approved' };
    if (t.approval.state === 'rejected') return { ...base, state: 'denied' };
    return { type: 'tool', toolCallId: t.toolCallId, toolName: t.name, label: readable(t.name), access: 'write', state: 'error', output: 'This request expired before anyone decided it.' };
  }
  return { type: 'tool', toolCallId: t.toolCallId, toolName: t.name, label: readable(t.name), access: t.risk === 'read' ? 'read' : 'write', state: t.ok === false ? 'error' : 'done', ...(t.summary ? { output: t.summary } : {}) };
}

/** The stored single thread -> chat store messages (oldest first). Tool rows first, then text, then cards, as one turn is stored. */
export function mapThread(r: ThreadResponse): ChatThread | null {
  if (!r.conversationId) return null;
  const messages: UIMessage[] = (r.messages ?? []).map((m) => {
    const parts: UIPart[] = [];
    if (m.role === 'assistant') for (const t of m.toolCalls ?? []) { const p = toolPart(t); if (p) parts.push(p); }
    if (m.content) parts.push({ type: 'text', text: m.content });
    if (m.role === 'assistant') (m.blocks ?? []).forEach((b, i) => parts.push(toDataPart(b.type, b.id ?? `${m.id}_b${i}`, b.data)));
    return { id: m.id, role: m.role, createdAt: m.createdAt, status: 'done', parts };
  });
  return { id: r.conversationId, title: 'Nimbus', updatedAt: messages[messages.length - 1]?.createdAt ?? new Date().toISOString(), messages, working: !!r.working };
}

/* ------------------------------------------------------------------ approvals */

/** GET assistant/approvals rows -> Approval (oldest first, as the backend sends them). */
export function mapPending(rows: unknown[]): Approval[] {
  const out: Approval[] = [];
  for (const raw of rows) {
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const id = String(r.id ?? '');
    if (!id) continue;
    const risk = RISKS.has(r.risk) ? (r.risk as Approval['risk']) : undefined;
    if (r.kind === 'message') {
      const channel = r.channel === 'whatsapp' ? 'whatsapp' : r.channel === 'call' || r.channel === 'voice' ? 'call' : 'email';
      out.push({ id, agentId: '', agentName: 'Nimbus', contactId: String(r.leadId ?? ''), contactName: String(r.leadName ?? 'Someone'), channel, ...(r.subject ? { subject: String(r.subject) } : {}), body: String(r.body ?? ''), why: String(r.why ?? ''), createdAt: String(r.createdAt ?? ''), status: 'pending', kind: 'message', summary: String(r.summary ?? ''), ...(risk ? { risk } : {}) });
    } else {
      out.push({ id, agentId: '', agentName: 'Nimbus', contactId: '', contactName: '', channel: 'email', body: String(r.summary ?? ''), why: '', createdAt: String(r.createdAt ?? ''), status: 'pending', kind: 'tool', summary: String(r.summary ?? 'Nimbus wants to do something'), tool: String(r.tool ?? ''), ...(risk ? { risk } : {}), ...(r.expiresAt ? { expiresAt: String(r.expiresAt) } : {}) });
    }
  }
  return out;
}

/** A failed decision as an ApiError with a plain reason the card can show. The status says whether the card can be tried again. */
export function decisionError(e: unknown): ApiError {
  if (!(e instanceof ApiError)) return new ApiError(0, 'network', 'We could not reach the server. Nothing was changed. Try again.');
  const s = e.status;
  if (s === 403) return new ApiError(s, e.code, 'Your role does not allow you to approve this. Ask an owner or admin.', e.details);
  if (s === 404) return new ApiError(s, e.code, 'This request is no longer there. It may already have been handled.', e.details);
  if (s === 409) return new ApiError(s, e.code, 'This was already decided.', e.details);
  if (s === 410) return new ApiError(s, e.code, 'This request expired. Ask Nimbus to prepare it again.', e.details);
  if (s === 422) return new ApiError(s, e.code, `Approved, but it could not go through. ${e.message}`.trim(), e.details);
  if (s === 429) return new ApiError(s, e.code, 'You are deciding too fast. Wait a moment and try again.', e.details);
  return e;
}

/** POST assistant/approvals/:id/decision. Edits are only sent for drafted messages (numeric ids); parked assistant actions are decided as they are. */
export async function decideApproval(http: Transport, base: string, id: string, decision: 'approve' | 'deny', editedBody?: string): Promise<Approval> {
  const isDraft = /^\d+$/.test(id);
  const body: Record<string, unknown> = { decision };
  if (decision === 'approve' && isDraft && editedBody?.trim()) body.editedArgs = { body: editedBody.trim() };
  let r: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  try { r = await http.post(`${base}/assistant/approvals/${encodeURIComponent(id)}/decision`, body); }
  catch (e) { throw decisionError(e); }
  const blocks = Array.isArray(r.blocks) ? (r.blocks as { id?: string; type: string; data: unknown }[]).map((b, i) => ({ id: b.id ?? `${id}_b${i}`, type: b.type, data: b.data })) : [];
  const result: DecisionResult = {
    status: r.status === 'rejected' ? 'rejected' : 'executed', summary: String(r.summary ?? (decision === 'approve' ? 'Approved.' : 'Declined.')), blocks,
    ...(r.outcome ? { outcome: r.outcome } : {}), ...(r.heldBecause ? { heldBecause: String(r.heldBecause) } : {}),
  };
  return { id, agentId: '', agentName: 'Nimbus', contactId: '', contactName: '', channel: 'email', body: '', why: '', createdAt: '', status: decision === 'approve' ? 'approved' : 'denied', kind: r.kind === 'message' ? 'message' : 'tool', result };
}
