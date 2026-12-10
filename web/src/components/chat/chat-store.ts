import type { ApiClient } from '@/api/client';
import type { ChatRequest, ChatThreadMeta, DataPart, FilePart, ToolPart, UIMessage, UIPart } from '@/api/chat-types';
import { toDataPart } from '@/api/chat-blocks';
import { applyChunk, messageText } from './stream-reducer';

export interface ChatState {
  threads: ChatThreadMeta[];
  activeId: string;
  messages: UIMessage[];
  running: boolean;
  loading: boolean;
  /** Nimbus is carrying on with the last request after its turn ended. */
  working: boolean;
}

const MAX_CHECKS = 400; // about twenty minutes at the normal pace

type RunExtra = Partial<Pick<ChatRequest, 'approvals' | 'formResponse' | 'action' | 'trigger'>>;

const uid = (p: string) => `${p}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-3)}`;

/**
 * Framework-agnostic chat state. It owns messages, the active thread and the run loop, and talks ONLY to ApiClient.chat.
 * assistant-ui (components/chat/runtime.tsx) is a thin view over this store, so the UI layer can be swapped
 * (for example to @ai-sdk/react useChat) without touching state or the backend contract.
 */
const START_LIKE = new Set(['launch_agent', 'start_agent', 'update_agent', 'resume_agent', 'merge_agents']);

export class ChatStore {
  private state: ChatState = { threads: [], activeId: uid('th'), messages: [], running: false, loading: true, working: false };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private subs = new Set<() => void>();
  private abort: AbortController | null = null;
  private persisted = new Set<string>();
  /** Work that arrived while a turn was running: sent one by one, in order, when the current turn finishes. */
  private queue: { extra: RunExtra; msgId?: string }[] = [];

  constructor(private api: ApiClient, private onDataChanged: () => void = () => {}, private checkEveryMs = 3000) {}

  subscribe = (cb: () => void) => { this.subs.add(cb); return () => { this.subs.delete(cb); }; };
  getState = () => this.state;
  private set(patch: Partial<ChatState>) { this.state = { ...this.state, ...patch }; this.subs.forEach((s) => s()); }

  async init() {
    const threads = await this.api.chat.threads.list();
    threads.forEach((t) => this.persisted.add(t.id));
    // One continuous thread per person: resume the most recent one (there is no "New chat").
    const latest = threads[0] ? await this.api.chat.threads.get(threads[0].id) : null;
    this.set(latest && !this.state.messages.length ? { threads, activeId: latest.id, messages: latest.messages, loading: false } : { threads, loading: false });
    if (latest?.working) this.watch();
  }

  /** Reads the stored thread until Nimbus has finished, so what it adds appears without a reload. */
  private watch(checks = 0) {
    this.unwatch();
    if (!this.api.chat.threads.latest) return;
    if (!this.state.working) this.set({ working: true });
    this.timer = setTimeout(async () => {
      const t = await this.api.chat.threads.latest!().catch(() => null);
      if (!this.state.working) return; // the owner has since said something new
      if (t && !this.state.running) this.set({ activeId: t.id, messages: t.messages });
      if (t && !t.working) { this.set({ working: false }); this.onDataChanged(); return; }
      if (checks < MAX_CHECKS) this.watch(checks + 1); else this.set({ working: false });
    }, this.checkEveryMs);
  }
  private unwatch() { clearTimeout(this.timer); }

  newThread() { this.stop(); this.set({ activeId: uid('th'), messages: [], running: false }); }

  async switchThread(id: string) {
    if (id === this.state.activeId) return;
    this.stop();
    const t = await this.api.chat.threads.get(id);
    this.set({ activeId: id, messages: t?.messages ?? [], running: false });
  }

  async rename(id: string, title: string) {
    await this.api.chat.threads.rename(id, title);
    this.set({ threads: this.state.threads.map((t) => (t.id === id ? { ...t, title } : t)) });
  }

  async remove(id: string) {
    await this.api.chat.threads.remove(id);
    this.persisted.delete(id);
    const threads = this.state.threads.filter((t) => t.id !== id);
    if (id === this.state.activeId) { this.stop(); this.set({ threads, activeId: uid('th'), messages: [] }); } else this.set({ threads });
  }

  /** Send a user message. `files` are parsed CSV previews attached through the composer. */
  async send(text: string, files: FilePart[] = [], opts: { hidden?: boolean } = {}) {
    const clean = text.trim();
    if (!clean && !files.length) return;
    const user: UIMessage = { id: uid('u'), role: 'user', createdAt: new Date().toISOString(), status: 'done', ...(opts.hidden ? { hidden: true } : {}), parts: [...files, ...(clean ? [{ type: 'text' as const, text: clean }] : [])] };
    // A message sent while Nimbus is still working is never dropped or allowed to cut the turn short: it waits ("Queued") and goes out next.
    if (this.state.running) {
      this.set({ messages: [...this.state.messages, { ...user, queued: true }] });
      this.queue.push({ extra: {}, msgId: user.id });
      return;
    }
    this.set({ messages: [...this.state.messages, user] });
    await this.run({});
  }

  /** Replace a user message with edited text and re-run from there (earlier messages are kept, later ones dropped). */
  async edit(messageId: string, text: string) {
    const i = this.state.messages.findIndex((m) => m.id === messageId);
    if (i < 0) return;
    const old = this.state.messages[i]!;
    this.dropQueue(); this.stop(); // editing replaces the running answer on purpose
    const kept = old.parts.filter((p) => p.type === 'file');
    const user: UIMessage = { ...old, parts: [...kept, { type: 'text', text }] };
    this.set({ messages: [...this.state.messages.slice(0, i), user] });
    await this.run({});
  }

  /** Regenerate the assistant answer that follows `parentId` (or the last one). */
  async regenerate(parentId?: string | null) {
    this.dropQueue(); this.stop();
    let msgs = this.state.messages;
    if (parentId) { const i = msgs.findIndex((m) => m.id === parentId); if (i >= 0) msgs = msgs.slice(0, i + 1); }
    while (msgs.length && msgs[msgs.length - 1]!.role === 'assistant') msgs = msgs.slice(0, -1);
    if (!msgs.length) return;
    this.set({ messages: msgs });
    await this.run({ trigger: 'regenerate' });
  }

  /** Stop the running turn (the partial answer stays, marked "Stopped by you"). Messages already queued still go out afterwards. */
  stop() { this.abort?.abort(); }
  private dropQueue() { const ids = new Set(this.queue.map((q) => q.msgId)); this.queue = []; if (ids.size) this.set({ messages: this.state.messages.filter((m) => !ids.has(m.id)) }); }

  /** Approve / edit-and-approve / skip ("ask me later") / deny a pending approval card. Marks the card, then continues the conversation. */
  async respondApproval(approvalId: string, decision: 'approve' | 'deny' | 'skip', editedBody?: string) {
    if (this.api.mode === 'real') return this.decideReal(approvalId, decision, editedBody);
    this.patchParts((p) => p.type === 'tool' && p.approvalId === approvalId, (p) => ({ ...p, state: decision === 'approve' ? 'approved' : decision === 'skip' ? 'skipped' : 'denied', output: editedBody ?? undefined } as UIPart));
    if (this.state.running) { this.queue.push({ extra: { approvals: [{ approvalId, decision, editedBody }] } }); return; }
    await this.run({ approvals: [{ approvalId, decision, editedBody }] });
  }

  /**
   * Real backend: the decision route runs the action (no model turn). Skip only hides the card for now (it stays pending on the server).
   * The card shows "working", then the outcome; a refusal stays on the card as plain text. What the action produced is added as a new assistant message.
   */
  private async decideReal(approvalId: string, decision: 'approve' | 'deny' | 'skip', editedBody?: string) {
    const isCard = (p: UIPart) => p.type === 'tool' && p.approvalId === approvalId;
    if (decision === 'skip') { this.patchParts(isCard, (p) => ({ ...p, state: 'skipped' }) as UIPart); return; }
    const current = this.state.messages.flatMap((m) => m.parts).find(isCard) as ToolPart | undefined;
    if (current?.busy) return;
    this.patchParts(isCard, (p) => ({ ...p, busy: true, error: undefined }) as UIPart);
    try {
      const a = await this.api.approvals.decide(approvalId, decision, editedBody);
      const r = a.result;
      this.patchParts(isCard, (p) => ({ ...p, busy: false, error: undefined, state: decision === 'approve' ? 'approved' : 'denied', output: r?.summary }) as UIPart);
      const parts: UIPart[] = [];
      if (r?.outcome === 'held') parts.push(toDataPart('notice', `held_${approvalId}`, { level: 'warning', title: 'Approved, but not sent yet', text: r.heldBecause || r.summary }));
      // a start or change decision shows its outcome on the SAME card ("Started: 1 person, first message ..."): no separate "Approved: ..." message
      else if (r?.summary && !START_LIKE.has(String((current?.input as { tool?: string } | undefined)?.tool))) parts.push({ type: 'text', text: r.summary });
      (r?.blocks ?? []).forEach((b, i) => {
        const bid = b.id || `${approvalId}_r${i}`;
        if (b.type === 'prospect_review' && this.patchProspectReview(bid, b.data)) return;
        parts.push(toDataPart(b.type, bid, b.data));
      });
      if (parts.length) this.set({ messages: [...this.state.messages, { id: uid('a'), role: 'assistant', createdAt: new Date().toISOString(), status: 'done', parts }] });
      this.onDataChanged();
    } catch (e) {
      const status = (e as { status?: number }).status ?? 0;
      const text = (e as { message?: string }).message || 'That did not work. Nothing was changed. Try again.';
      // 404, 409, 410 and 422 mean this card can never be decided again; anything else can be retried.
      this.patchParts(isCard, (p) => ({ ...p, busy: false, error: text, ...([404, 409, 410, 422].includes(status) ? { closed: true } : {}) }) as UIPart);
    }
  }

  async submitForm(formId: string, values: Record<string, string>) {
    this.patchData('setup_form', (d) => (d as { formId: string }).formId === formId, (d) => ({ ...d, status: 'submitted', values }));
    if (this.state.running) { this.queue.push({ extra: { formResponse: { formId, values } } }); return; }
    await this.run({ formResponse: { formId, values } });
  }

  async action(type: NonNullable<ChatRequest['action']>['type'], id: string) {
    if (type === 'approve_plan') this.patchData('plan_card', (d) => (d as { planId: string }).planId === id, (d) => ({ ...d, status: 'approved' }));
    if (type === 'start_agent' || type === 'run_test') this.patchData('test_run_preview', (d) => (d as { runId: string }).runId === id, (d) => ({ ...d, status: 'started' }));
    if (this.state.running) { this.queue.push({ extra: { action: { type, id } } }); return; }
    await this.run({ action: { type, id } });
  }

  private patchParts(match: (p: UIPart) => boolean, fn: (p: UIPart) => UIPart) {
    this.set({ messages: this.state.messages.map((m) => (m.parts.some(match) ? { ...m, parts: m.parts.map((p) => (match(p) ? fn(p) : p)) } : m)) });
  }
  // eslint-disable-next-line -eslint/no-explicit-any
  private patchData(type: string, match: (d: any) => boolean, fn: (d: any) => any) {
    this.patchParts((p) => p.type === `data-${type}` && match((p as DataPart).data), (p) => ({ ...(p as DataPart), data: fn((p as DataPart).data) }) as UIPart);
  }

  private patchProspectReview(id: string, data: unknown): boolean {
    const exists = this.state.messages.some((m) =>
      m.parts.some((p) => p.type === 'data-prospect_review' && (p as DataPart).id === id),
    );
    if (!exists) return false;
    this.patchParts(
      (p) => p.type === 'data-prospect_review' && (p as DataPart).id === id,
      () => toDataPart('prospect_review', id, data),
    );
    return true;
  }

  private async run(extra: RunExtra, queuedId?: string) {
    this.abort?.abort(); // only reached when nothing is running, or by edit/regenerate which stopped it on purpose
    const ctl = new AbortController();
    this.abort = ctl;
    this.unwatch(); // a new request replaces whatever was still carrying on
    if (this.state.working) this.set({ working: false });
    let continuing = false;
    const threadId = this.state.activeId;
    const placeholder: UIMessage = { id: uid('a'), role: 'assistant', createdAt: new Date().toISOString(), parts: [], status: 'streaming' };
    // A queued message is released now: it and everything before it is history; anything queued after it keeps waiting below the answer.
    let all = this.state.messages;
    if (queuedId) all = all.map((m) => (m.id === queuedId ? { ...m, queued: false } : m));
    const cut = queuedId ? all.findIndex((m) => m.id === queuedId) + 1 : all.length;
    const history = all.slice(0, cut);
    this.set({ messages: [...history, placeholder, ...all.slice(cut)], running: true });
    const update = (fn: (m: UIMessage) => UIMessage) => {
      if (this.state.activeId !== threadId) return;
      this.set({ messages: this.state.messages.map((m) => (m.id === placeholder.id ? fn(m) : m)) });
    };
    try {
      const req: ChatRequest = { threadId, messages: history, trigger: 'submit', ...extra };
      for await (const chunk of this.api.chat.stream(req, ctl.signal)) {
        if (ctl.signal.aborted) break;
        if (chunk.type === 'approval-decided') { // the owner's yes or no, applied by the server: mark the waiting card in an earlier message
          this.patchParts((p) => p.type === 'tool' && p.approvalId === chunk.toolCallId, (p) => ({ ...p, state: chunk.decision === 'approved' ? 'approved' : 'denied', busy: false }) as UIPart);
          continue;
        }
        if (chunk.type === 'data-prospect_review' && this.patchProspectReview(chunk.id, chunk.data)) {
          continue;
        }
        if (chunk.type === 'continuing') { continuing = true; continue; }
        update((m) => applyChunk(m, chunk));
      }
      update((m) => (ctl.signal.aborted ? { ...m, status: 'stopped' } : m.status === 'streaming' ? { ...m, status: 'done' } : m));
    } catch {
      update((m) => ({ ...m, status: 'error', error: 'The assistant could not finish. Your message is saved, so you can try again.' }));
    } finally {
      if (this.abort === ctl) this.abort = null;
      if (this.state.activeId === threadId && this.abort === null) this.set({ running: false });
      await this.persist(threadId);
      if (extra.approvals || extra.action || extra.formResponse) this.onDataChanged();
      const next = this.abort === null && this.state.activeId === threadId ? this.queue.shift() : undefined;
      if (next) await this.run(next.extra, next.msgId);
      else if (continuing && this.state.activeId === threadId) this.watch();
    }
  }

  private async persist(threadId: string) {
    if (this.state.activeId !== threadId || !this.state.messages.length) return;
    const first = this.state.messages.find((m) => m.role === 'user');
    const title = (first ? messageText(first) || 'Attached file' : 'New chat').slice(0, 48);
    const existing = this.state.threads.find((t) => t.id === threadId);
    const meta: ChatThreadMeta = { id: threadId, title: existing?.title ?? title, updatedAt: new Date().toISOString() };
    await this.api.chat.threads.upsert({ ...meta, messages: this.state.messages });
    this.persisted.add(threadId);
    this.set({ threads: [meta, ...this.state.threads.filter((t) => t.id !== threadId)] });
  }
}
