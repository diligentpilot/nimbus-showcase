import { describe, expect, it, vi } from 'vitest';
import { createMockClient } from '@/api/mock/client';
import type { StreamChunk, UIMessage } from '@/api/chat-types';
import { applyChunk } from './stream-reducer';
import { ChatStore } from './chat-store';
import { convertMessage } from './convert';

const mk = () => createMockClient({ latencyMs: 0, persist: false, chunkDelayMs: 0 });
const empty: UIMessage = { id: 'm', role: 'assistant', parts: [], createdAt: '', status: 'streaming' };

describe('applyChunk', () => {
  it('assembles text, tool rows and data parts from a recorded stream', () => {
    const chunks: StreamChunk[] = [
      { type: 'start', messageId: 'm' },
      { type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'Hello ' }, { type: 'text-delta', id: 't', delta: 'there' }, { type: 'text-end', id: 't' },
      { type: 'tool-input-available', toolCallId: 'c', toolName: 'search', label: 'Searching', access: 'read' },
      { type: 'tool-output-available', toolCallId: 'c', output: '3 found' },
      { type: 'data-notice', id: 'n', data: { v: 1, level: 'info', text: 'one' } },
      { type: 'data-notice', id: 'n', data: { v: 1, level: 'info', text: 'two' } },
      { type: 'finish' },
    ];
    const m = chunks.reduce(applyChunk, empty);
    expect(m.status).toBe('done');
    expect(m.parts).toHaveLength(3);
    expect(m.parts[0]).toEqual({ type: 'text', text: 'Hello there' });
    expect(m.parts[1]).toMatchObject({ type: 'tool', state: 'done', output: '3 found' });
    expect(m.parts[2]).toMatchObject({ type: 'data-notice', data: { text: 'two' } }); // same id replaces
  });
});

describe('ChatStore with the mock assistant', () => {
  it('streams a lead table with a tool step and persists the thread', async () => {
    const api = mk();
    const store = new ChatStore(api);
    await store.init();
    await store.send('find new leads');
    const s = store.getState();
    expect(s.running).toBe(false);
    const a = s.messages[1]!;
    expect(a.status).toBe('done');
    expect(a.parts.map((p) => p.type)).toEqual(['tool', 'text', 'data-lead_table']);
    expect((await api.chat.threads.list())[0]!.title).toBe('find new leads');
  });

  it('approval round trip: approve updates the approvals queue and continues the chat', async () => {
    const api = mk();
    let changed = 0;
    const store = new ChatStore(api, () => changed++);
    await store.send('what is waiting for me');
    const tool = store.getState().messages[1]!.parts.find((p) => p.type === 'tool' && p.toolName === 'request_approval');
    expect(tool).toMatchObject({ state: 'approval-requested' });
    const approvalId = (tool as { approvalId: string }).approvalId;
    const before = (await api.approvals.list('pending')).length;
    await store.respondApproval(approvalId, 'approve', 'Edited quote text');
    const msgs = store.getState().messages;
    expect((msgs[1]!.parts.find((p) => p.type === 'tool' && p.toolName === 'request_approval') as { state: string }).state).toBe('approved');
    expect(msgs[2]!.parts.some((p) => p.type === 'data-notice')).toBe(true);
    expect((await api.approvals.list('pending')).length).toBe(before - 1);
    expect((await api.approvals.list('approved')).find((a) => a.id === approvalId)?.body).toBe('Edited quote text');
    expect(changed).toBe(1);
  });

  it('deny drops the draft', async () => {
    const api = mk();
    const store = new ChatStore(api);
    await store.send('quote');
    const id = (store.getState().messages[1]!.parts.find((p) => p.type === 'tool' && p.toolName === 'request_approval') as { approvalId: string }).approvalId;
    await store.respondApproval(id, 'deny');
    expect((await api.approvals.list('denied')).some((a) => a.id === id)).toBe(true);
  });

  it('create-agent flow: plan, three setup questions one at a time, test run, start, link to the new agent', async () => {
    const api = mk();
    const store = new ChatStore(api);
    await store.send('reach out to my leads: first a voice AI call, then a WhatsApp message, then an email, repeat every 2 days until they agree to a meeting or opt out');
    expect(store.getState().messages[1]!.parts.some((p) => p.type === 'data-plan_card')).toBe(true);
    await store.action('approve_plan', 'plan_1');
    const q = (i: number) => store.getState().messages[i]!.parts.find((p) => p.type === 'data-setup_form') as { data: { formId: string; step: { n: number; of: number }; fields: unknown[] } };
    expect(q(2).data).toMatchObject({ formId: 'setup_leads', step: { n: 1, of: 3 } });
    expect(q(2).data.fields).toHaveLength(1);
    await store.submitForm('setup_leads', { leads: 'existing' });
    expect(q(3).data).toMatchObject({ formId: 'setup_whatsapp', step: { n: 2, of: 3 } });
    await store.submitForm('setup_whatsapp', { whatsapp: 'connected' });
    expect(q(4).data).toMatchObject({ formId: 'setup_email', step: { n: 3, of: 3 } });
    await store.submitForm('setup_email', { email: 'sales@x.example' });
    const preview = store.getState().messages[5]!.parts.find((p) => p.type === 'data-test_run_preview') as { data: { messages: unknown[] } };
    expect(preview.data.messages).toHaveLength(3);
    const before = (await api.agents.list()).length;
    await store.action('start_agent', 'run_1');
    const notice = store.getState().messages[6]!.parts.find((p) => p.type === 'data-notice') as { data: { link: { href: string } } };
    expect(notice.data.link.href).toMatch(/^\/agents\/ag_/);
    const agents = await api.agents.list();
    expect(agents).toHaveLength(before + 1);
    expect(agents.find((a) => notice.data.link.href.endsWith(a.id))).toMatchObject({ status: 'running', autonomy: 'acts_alone' });
  });

  it('needs-you walk-through: one card at a time with "n of N", skip keeps the item, ends with everything done', async () => {
    const api = mk();
    const store = new ChatStore(api);
    const total = (await api.approvals.list('pending')).length;
    await store.send('Go through what needs me', [], { hidden: true });
    const card = (i: number) => store.getState().messages[i]!.parts.find((p) => p.type === 'tool' && p.toolName === 'request_approval') as unknown as { approvalId: string; input: { progress: { n: number; of: number } } };
    expect(store.getState().messages[0]!.hidden).toBe(true);
    expect(card(1).input.progress).toEqual({ n: 1, of: total });
    await store.respondApproval(card(1).approvalId, 'approve');
    expect(card(2).input.progress).toEqual({ n: 2, of: total });
    await store.respondApproval(card(2).approvalId, 'skip');
    expect((await api.approvals.list('pending')).some((a) => a.id === card(2).approvalId)).toBe(true); // skipped, not lost
    expect(card(3).input.progress).toEqual({ n: 3, of: total });
    await store.respondApproval(card(3).approvalId, 'approve');
    await store.respondApproval(card(4).approvalId, 'deny');
    const last = store.getState().messages[store.getState().messages.length - 1]!;
    expect(last.parts.some((p) => p.type === 'text' && /everything for now/.test(p.text))).toBe(true);
    expect(last.parts.some((p) => p.type === 'tool' && p.toolName === 'request_approval')).toBe(false);
  });

  it('resumes the most recent thread on init (one continuous thread)', async () => {
    const api = mk();
    const a = new ChatStore(api);
    await a.send('how did this week go');
    const b = new ChatStore(api);
    await b.init();
    expect(b.getState().activeId).toBe(a.getState().activeId);
    expect(b.getState().messages).toHaveLength(2);
  });

  it('stop marks the message stopped', async () => {
    const api = createMockClient({ latencyMs: 0, persist: false, chunkDelayMs: 5 });
    const store = new ChatStore(api);
    const run = store.send('hello');
    await new Promise((r) => setTimeout(r, 20));
    store.stop();
    await run;
    expect(store.getState().messages[1]!.status).toBe('stopped');
    expect(store.getState().running).toBe(false);
  });

  it('edit replaces later messages; regenerate re-runs; threads can be renamed and removed', async () => {
    const api = mk();
    const store = new ChatStore(api);
    await store.send('hello');
    await store.send('how did this week go');
    const first = store.getState().messages[0]!;
    await store.edit(first.id, 'find new leads');
    expect(store.getState().messages).toHaveLength(2);
    expect(store.getState().messages[1]!.parts.some((p) => p.type === 'data-lead_table')).toBe(true);
    await store.regenerate();
    expect(store.getState().messages).toHaveLength(2);
    const id = store.getState().activeId;
    await store.rename(id, 'Renamed');
    expect(store.getState().threads[0]!.title).toBe('Renamed');
    await store.remove(id);
    expect(store.getState().threads).toHaveLength(0);
    expect(store.getState().messages).toHaveLength(0);
  });

  it('converts messages for assistant-ui (data parts, tool calls, status)', async () => {
    const api = mk();
    const store = new ChatStore(api);
    await store.send('what is waiting for me');
    const like = convertMessage(store.getState().messages[1]!);
    const parts = like.content as unknown as { type: string; approval?: { id: string } }[];
    expect(parts.find((p) => p.type === 'tool-call' && p.approval)).toBeTruthy();
    expect(like.status).toMatchObject({ type: 'complete' });
  });
});

describe('real backend approvals (decision route, no model turn)', () => {
  const card = { type: 'tool', toolCallId: 'tc1', toolName: 'request_approval', label: 'Asking for your approval', access: 'write', state: 'approval-requested', approvalId: 'tc1', input: { v: 1, kind: 'tool', approvalId: 'tc1', title: 'Save it', channel: 'email', recipient: '', body: 'Save it', status: 'pending' } } as const;
  const setup = (decide: (id: string, d: 'approve' | 'deny', b?: string) => Promise<unknown>) => {
    const api = { ...mk(), mode: 'real' as const };
    api.approvals = { ...api.approvals, decide: decide as never };
    const store = new ChatStore(api);
    (store as unknown as { state: { messages: UIMessage[] } }).state.messages = [{ id: 'a1', role: 'assistant', createdAt: '', status: 'done', parts: [card as never] }];
    return store;
  };
  const toolPart = (s: ChatStore) => s.getState().messages[0]!.parts[0] as unknown as { state: string; busy?: boolean; error?: string; closed?: boolean; output?: string };

  it('approve calls the decision route, marks the card and adds what the action produced', async () => {
    let changed = 0;
    const api = { ...mk(), mode: 'real' as const };
    let seen: unknown[] = [];
    api.approvals = { ...api.approvals, decide: (async (...a: unknown[]) => { seen = a; return { id: 'tc1', status: 'approved', result: { status: 'executed', summary: 'Lead Outreach saved as a draft', blocks: [{ id: 'n1', type: 'notice', data: { level: 'success', title: 'Saved', text: 'Draft', link: { label: 'Open agent', href: '/agents/ag_9' } } }] } }; }) as never };
    const store = new ChatStore(api, () => changed++);
    (store as unknown as { state: { messages: UIMessage[] } }).state.messages = [{ id: 'a1', role: 'assistant', createdAt: '', status: 'done', parts: [card as never] }];
    await store.respondApproval('tc1', 'approve');
    expect(seen).toEqual(['tc1', 'approve', undefined]);
    expect(toolPart(store)).toMatchObject({ state: 'approved', busy: false, output: 'Lead Outreach saved as a draft' });
    const added = store.getState().messages[1]!;
    expect(added.parts.map((p) => p.type)).toEqual(['text', 'data-notice']);
    expect(changed).toBe(1);
    expect(store.getState().running).toBe(false);
  });
  it('a held send says so', async () => {
    const store = setup(async () => ({ result: { status: 'executed', summary: 'Approved', outcome: 'held', heldBecause: 'Outside sending hours', blocks: [] } }));
    await store.respondApproval('tc1', 'approve');
    expect(store.getState().messages[1]!.parts[0]).toMatchObject({ type: 'data-notice', data: { level: 'warning', text: 'Outside sending hours' } });
  });
  it('a refusal stays on the card; 410 closes it, a network error can be retried', async () => {
    const gone = setup(async () => { throw Object.assign(new Error('This request expired. Ask Nimbus to prepare it again.'), { status: 410 }); });
    await gone.respondApproval('tc1', 'approve');
    expect(toolPart(gone)).toMatchObject({ state: 'approval-requested', busy: false, error: expect.stringContaining('expired'), closed: true });
    const flaky = setup(async () => { throw Object.assign(new Error('We could not reach the server.'), { status: 0 }); });
    await flaky.respondApproval('tc1', 'deny');
    expect(toolPart(flaky)).toMatchObject({ busy: false, error: expect.stringContaining('reach') });
    expect(toolPart(flaky).closed).toBeFalsy();
    expect(flaky.getState().messages).toHaveLength(1);
  });
  it('deny marks the card declined and skip only hides it without calling the server', async () => {
    let calls = 0;
    const store = setup(async () => { calls++; return { result: { status: 'rejected', summary: 'Declined', blocks: [] } }; });
    await store.respondApproval('tc1', 'skip');
    expect(toolPart(store).state).toBe('skipped');
    expect(calls).toBe(0);
    await store.respondApproval('tc1', 'deny');
    expect(toolPart(store).state).toBe('denied');
    expect(calls).toBe(1);
  });

  it('updates an existing data-prospect_review card in place across turns when search id matches', async () => {
    const api = mk();
    let turn = 0;
    api.chat = {
      ...api.chat,
      stream: (async function* () {
        turn += 1;
        if (turn === 1) {
          yield { type: 'start', messageId: 'm1' };
          yield {
            type: 'data-prospect_review',
            id: 'psearch_1',
            data: {
              v: 1, searchId: 'psearch_1', query: 'architects', location: 'Pune', status: 'open', source: 'google_places',
              totalFound: 10, matchedCount: 10, selectedCount: 10, maybeCount: 0, duplicateCount: 0, samples: [],
              channels: { whatsapp: 8, call: 10, email: 2, isHeuristic: true }, estimatedCostInr: 3,
              remainingDailySearches: 19, remainingDailyAdds: 200, dndHeadsUp: 'Cold DND notice',
            },
          };
          yield { type: 'finish' };
        } else {
          yield { type: 'start', messageId: 'm2' };
          yield {
            type: 'data-prospect_review',
            id: 'psearch_1',
            data: {
              v: 1, updated: true, searchId: 'psearch_1', query: 'architects', location: 'Pune', status: 'open', source: 'google_places',
              totalFound: 10, matchedCount: 10, selectedCount: 4, maybeCount: 0, duplicateCount: 0, samples: [],
              channels: { whatsapp: 4, call: 4, email: 1, isHeuristic: true }, estimatedCostInr: 3,
              remainingDailySearches: 19, remainingDailyAdds: 200, dndHeadsUp: 'Cold DND notice',
            },
          };
          yield { type: 'text-start', id: 't2' };
          yield { type: 'text-delta', id: 't2', delta: 'Narrowed to 4.' };
          yield { type: 'text-end', id: 't2' };
          yield { type: 'finish' };
        }
      }) as never,
    };

    const store = new ChatStore(api);
    await store.send('Find architects in Pune');
    await store.send('Keep top 4');

    const msgs = store.getState().messages;
    const allProspectCards = msgs.flatMap((m) => m.parts.filter((p) => p.type === 'data-prospect_review'));
    expect(allProspectCards).toHaveLength(1);
    expect((allProspectCards[0] as any).id).toBe('psearch_1');
    expect((allProspectCards[0] as any).data.selectedCount).toBe(4);
    expect((allProspectCards[0] as any).data.updated).toBe(true);
  });
});

describe('work that carries on after the turn (unit 13)', () => {
  const stored = (text: string, working: boolean) => ({ id: 'srv', title: 'Nimbus', updatedAt: '', working, messages: [{ id: text, role: 'assistant' as const, createdAt: '', status: 'done' as const, parts: [{ type: 'text' as const, text }] }] });
  const apiWith = (chunks: StreamChunk[], answers: ReturnType<typeof stored>[]) => {
    const base = mk();
    let i = 0;
    return { ...base, chat: { ...base.chat, async *stream() { yield* chunks; }, threads: { ...base.chat.threads, latest: async () => answers[Math.min(i++, answers.length - 1)]! } } } as unknown as ReturnType<typeof mk>;
  };

  it('keeps checking and shows the finished answer without a reload', async () => {
    let changed = 0;
    const api = apiWith([{ type: 'start', messageId: 'm' }, { type: 'continuing' }, { type: 'finish' }], [stored('Halfway', true), stored('All done.', false)]);
    const store = new ChatStore(api, () => changed++, 5);
    await store.send('set everything up');
    expect(store.getState().working).toBe(true);
    await vi.waitFor(() => expect(store.getState().working).toBe(false));
    expect(JSON.stringify(store.getState().messages)).toContain('All done.');
    expect(changed).toBeGreaterThan(0);
  });

  it('does not check after an ordinary answer', async () => {
    const api = apiWith([{ type: 'start', messageId: 'm' }, { type: 'finish' }], [stored('Should not appear', false)]);
    const store = new ChatStore(api, () => {}, 5);
    await store.send('hello');
    await new Promise((r) => setTimeout(r, 30));
    expect(store.getState().working).toBe(false);
    expect(JSON.stringify(store.getState().messages)).not.toContain('Should not appear');
  });
});
