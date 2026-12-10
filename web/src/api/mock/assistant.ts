import type { Approval, Contact } from '../types';
import type { ApprovalCardBlock, BlockByType, BlockType, ChatRequest, StreamChunk, ToolPart, UIMessage } from '../chat-types';

export interface FakeCtx {
  chunkDelayMs: number;
  approvals: Approval[];
  contacts: Contact[];
  workspaceName: string;
  whatsappConnected: boolean;
  decide: (approvalId: string, decision: 'approve' | 'deny', editedBody?: string) => void;
  /** Creates the agent the create-by-sentence flow planned (mock: a running Lead Outreach agent). */
  createAgent: () => { id: string; name: string };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    if (ms <= 0) return resolve();
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const lastUserText = (msgs: UIMessage[]) => {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role === 'user') return m.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join(' ');
  }
  return '';
};
const hasCsv = (msgs: UIMessage[]) => msgs.some((m) => m.role === 'user' && m.parts.some((p) => p.type === 'file'));

/**
 * Fake assistant. Emits the same chunk vocabulary the real backend will (AI SDK UI message stream).
 * Intents: create-agent sentence, leads, approvals/quotes, chart/report, call transcript, CSV attach, plan approval, anything else.
 * Honours `signal`: when it aborts the generator ends quietly (the store marks the message "stopped").
 */
export async function* streamFakeAssistant(req: ChatRequest, signal: AbortSignal, ctx: FakeCtx): AsyncGenerator<StreamChunk> {
  const mid = `a_${Math.random().toString(36).slice(2, 9)}`;
  let n = 0;
  const id = (p: string) => `${mid}_${p}${++n}`;
  const d = () => delay(ctx.chunkDelayMs, signal);

  async function* text(s: string): AsyncGenerator<StreamChunk> {
    const tid = id('t');
    yield { type: 'text-start', id: tid };
    for (const piece of s.match(/\S+\s*|\s+/g) ?? []) { await d(); yield { type: 'text-delta', id: tid, delta: piece }; }
    yield { type: 'text-end', id: tid };
  }
  async function* step(label: string, access: 'read' | 'write', output: string, ms = 5): AsyncGenerator<StreamChunk> {
    const tc = id('tc');
    yield { type: 'tool-input-available', toolCallId: tc, toolName: label.toLowerCase().replace(/\W+/g, '_'), label, access };
    await delay(ctx.chunkDelayMs * ms, signal);
    yield { type: 'tool-output-available', toolCallId: tc, output };
  }
  async function* block<T extends BlockType>(type: T, data: BlockByType[T], bid?: string): AsyncGenerator<StreamChunk> {
    await d();
    yield { type: `data-${type}`, id: bid ?? id('b'), data } as StreamChunk;
  }

  try {
    yield { type: 'start', messageId: mid };
    const q = lastUserText(req.messages);
    const ql = q.toLowerCase();

    const firstName = (n?: string) => (n ?? 'there').split(' ')[0]!;
    /** One "needs you" card ("2 of 4"); the walk-through continues from req.messages, never from hidden state. */
    const askApproval = async function* (ap: (typeof ctx.approvals)[number], n: number, of: number): AsyncGenerator<StreamChunk> {
      const tc = id('tc');
      const card: ApprovalCardBlock = { v: 1, approvalId: ap.id, title: `Reply to ${ap.contactName}`, channel: ap.channel, recipient: ap.contactName, subject: ap.subject, body: ap.body, why: ap.why, status: 'pending', progress: { n, of } };
      await d();
      yield { type: 'tool-input-available', toolCallId: tc, toolName: 'request_approval', label: 'Asking for your approval', access: 'write', input: card as unknown as Record<string, unknown> };
      yield { type: 'tool-approval-request', toolCallId: tc, approvalId: ap.id };
    };
    const question = (formId: string, step: number, field: BlockByType['setup_form']['fields'][number], title: string, intro?: string): BlockByType['setup_form'] =>
      ({ v: 1, formId, title, intro, fields: [field], step: { n: step, of: 3 }, status: 'open' });

    if (req.approvals?.length) {
      for (const a of req.approvals) {
        const who = ctx.approvals.find((x) => x.id === a.approvalId)?.contactName ?? 'them';
        if (a.decision === 'skip') {
          yield* block('notice', { v: 1, level: 'info', text: 'Skipped. I will ask again tomorrow.' });
          continue;
        }
        yield* step(a.decision === 'approve' ? 'Queueing the reply' : 'Dropping the draft', 'write', a.decision === 'approve' ? 'Sent' : 'Draft discarded');
        ctx.decide(a.approvalId, a.decision, a.editedBody);
        yield* block('notice', a.decision === 'approve'
          ? { v: 1, level: 'success', text: `Reply to ${who} approved and sent.` }
          : { v: 1, level: 'info', text: `Draft dropped. I will not send anything to ${who}.` });
      }
      // Walk-through: everything after the message that started it, one card at a time.
      const lastUser = req.messages.map((m) => m.role).lastIndexOf('user');
      const walk = req.messages.slice(lastUser + 1).flatMap((m) => m.parts).filter((p): p is ToolPart => p.type === 'tool' && p.toolName === 'request_approval');
      const seen = new Set(walk.map((p) => p.approvalId));
      const skipped = walk.filter((p) => p.state === 'skipped').length;
      const left = ctx.approvals.filter((a) => a.status === 'pending' && !seen.has(a.id));
      if (left.length) {
        yield* text(`Next one: ${firstName(left[0]!.contactName)}.`);
        yield* askApproval(left[0]!, walk.length + 1, walk.length + left.length);
      } else {
        yield* text(skipped ? 'That is everything for now. I kept the skipped ones for later. What shall we work on next?' : 'That was everything waiting for you. What shall we work on next?');
      }
    } else if (req.formResponse) {
      const f = req.formResponse;
      if (f.formId === 'setup_leads') {
        yield* block('setup_form', question('setup_whatsapp', 2, { name: 'whatsapp', label: 'WhatsApp', question: 'Connect WhatsApp', type: 'connect', button: 'Connect WhatsApp' }, 'Connect WhatsApp', 'Your voice calls are managed for you, so I skipped that one.'));
      } else if (f.formId === 'setup_whatsapp') {
        yield* block('setup_form', question('setup_email', 3, { name: 'email', label: 'Email sender', question: 'Which email should I send from?', type: 'email', placeholder: 'sales@sharmacooling.example', button: 'Save' }, 'Email sender'));
      } else {
        yield* step('Checking everything is connected', 'read', 'Ready to preview', 6);
        const who = ctx.contacts.find((c) => c.status === 'new') ?? ctx.contacts[0];
        const first = firstName(who?.name);
        yield* text(`Here is a preview with ${first}. Nothing has been sent yet.`);
        yield* block('test_run_preview', {
          v: 1, runId: 'run_1', agentName: 'Lead Outreach', totalPeople: ctx.contacts.filter((c) => c.status === 'new').length || 21,
          people: who ? [{ name: who.name, company: who.company, channel: 'Voice call first' }] : [],
          messages: [
            { to: 'Day 1 call', channel: 'call', text: `Hi ${first}, this is Nimbus from ${ctx.workspaceName || 'your business'}. Do you have a minute about your enquiry?` },
            { to: 'Day 1 WhatsApp', channel: 'whatsapp', text: `Hi ${first}, sorry I missed you. Would Thursday at 4 pm suit for a quick call?` },
            { to: 'Day 3 email', channel: 'email', text: 'Subject: Your enquiry, a quick question' },
          ], status: 'preview',
        });
      }
    } else if (req.action?.type === 'start_agent' || req.action?.type === 'run_test') {
      yield* step('Creating the agent', 'write', 'Agent created', 6);
      const agent = ctx.createAgent();
      yield* text(`${agent.name} is live. I will report tomorrow morning.`);
      yield* block('notice', { v: 1, level: 'success', title: agent.name, text: 'It sends on its own, following your sending rules. You can switch it to ask you first at any time.', link: { label: `Open ${agent.name}`, href: `/agents/${agent.id}` } });
    } else if (req.action?.type === 'approve_plan') {
      yield* text('Three things I need first.');
      yield* block('setup_form', question('setup_leads', 1, { name: 'leads', label: 'Leads', question: 'Who are your leads?', type: 'choice', options: [{ value: 'existing', label: `Use my ${ctx.contacts.length} existing leads`, hint: 'Already in this workspace' }, { value: 'csv', label: 'Upload a CSV', hint: 'I will read the columns for you' }] }, 'Who are your leads?'));
    } else if (/^\[setup\]/.test(ql)) {
      const what = /whatsapp/.test(ql) ? 'WhatsApp is connected.' : /email/.test(ql) ? 'Email is connected.' : 'Your people are imported.';
      yield* step('Checking what is ready', 'read', what, 6);
      yield* text(`${what} Next: tell me who to reach and what to say, in one sentence, and I will plan it.`);
    } else if (/connect whatsapp or email|help me connect/.test(ql)) {
      yield* step('Checking your channels', 'read', 'Email is not connected', 6);
      yield* text('WhatsApp is connected. Email is the one left, and it takes a minute.');
      yield* block('setup_checklist', { v: 1, title: 'Your channels', progress: { done: 1, total: 2 }, items: [{ id: 'whatsapp', label: 'WhatsApp', done: true, detail: 'Connected' }, { id: 'email', label: 'Email', done: false, detail: 'Not connected', action: { label: 'Connect email', href: '/app/integrations?open=email' } }] });
    } else if (/look around/.test(ql)) {
      yield* text('Here is what is where. People holds the people you can reach, Agents are the helpers that reach out for you, and Inbox collects every reply. When you are ready, tell me who to contact and I will plan it with you.');
    } else if (/change something/.test(ql)) {
      yield* text('Just tell me what to change, for example: make it every 3 days.');
    } else if (/reach out|first a voice|then a whatsapp|every \d+ days|create an agent|new agent|outreach agent/.test(ql)) {
      yield* step('Looking at your workspace', 'read', 'WhatsApp connected, nothing else yet', 7);
      yield* text('Got it. Here is the plan.');
      yield* block('plan_card', {
        v: 1, planId: 'plan_1', name: 'Lead Outreach', summary: 'Repeats every 2 days.',
        steps: [{ id: 'p1', text: 'Voice call', channel: 'call' }, { id: 'p2', text: 'WhatsApp', channel: 'whatsapp' }, { id: 'p3', text: 'Email', channel: 'email' }],
        stopWhen: ['someone books a meeting', 'opts out'], status: 'draft',
      });
    } else if (hasCsv(req.messages) || /import|upload|csv/.test(ql)) {
      yield* step('Reading the file', 'read', 'Found a header row and 5 columns', 8);
      yield* text('I read your file. The first rows are in the preview on your message. Tell me which agent should contact them, or ask me to create a new one.');
    } else if (/show replies|latest replies/.test(ql)) {
      yield* step('Reading today\'s replies', 'read', `${ctx.contacts.filter((c) => c.status === 'replied').length} people replied`, 6);
      const rows = ctx.contacts.filter((c) => c.status === 'replied').slice(0, 5);
      const waiting = ctx.approvals.filter((a) => a.status === 'pending').length;
      yield* text(waiting ? `${rows.length} people replied recently. ${waiting === 1 ? 'One needs' : `${waiting} need`} you, so ask me to go through ${waiting === 1 ? 'it' : 'them'} when you are ready.` : `${rows.length} people replied recently. Nothing needs you.`);
      yield* block('lead_table', { v: 1, title: 'Recent replies', total: rows.length, rows: rows.map((c) => ({ id: c.id, name: c.name, company: c.company, status: 'replied', lastActivity: 'Recently', note: c.city })), actions: waiting ? [{ label: 'Go through what needs me', prompt: 'Go through what needs me' }] : undefined });
    } else if (/approve|quote|rajesh|waiting|draft|needs me|need me/.test(ql)) {
      const pending = ctx.approvals.filter((a) => a.status === 'pending');
      const ap = pending[0];
      if (!ap) {
        yield* text('Nothing is waiting for you. I will tell you when the next one arrives.');
      } else {
        yield* step('Checking what is waiting for you', 'read', `${pending.length} ${pending.length === 1 ? 'draft' : 'drafts'}`, 6);
        yield* text(pending.length === 1 ? `${firstName(ap.contactName)} is waiting for an answer. Here is my draft. Send it?` : `${pending.length} things need you. Let us go one at a time. ${firstName(ap.contactName)} first, here is my draft.`);
        yield* askApproval(ap, 1, pending.length);
      }
    } else if (/lead|find|who|people|contacts|list/.test(ql)) {
      yield* step('Searching contacts', 'read', `${ctx.contacts.length} contacts searched`, 7);
      const rows = ctx.contacts.filter((c) => c.status === 'new' || c.status === 'replied').slice(0, 8);
      yield* text(`Found ${rows.length} people who match. Most are new and nobody has contacted them yet.`);
      yield* block('lead_table', { v: 1, title: 'New and replied contacts', total: rows.length, rows: rows.map((c) => ({ id: c.id, name: c.name, company: c.company, status: c.status.replace('_', ' '), channel: 'WhatsApp', lastActivity: c.lastTouchAt ? 'Recently' : 'Not contacted', note: c.city })), actions: [{ label: 'Start an outreach agent for these', prompt: 'reach out to these leads: first a voice AI call, then a WhatsApp message, then an email, repeat every 2 days until they agree to a meeting or opt out' }] });
    } else if (/chart|report|week|how did|results|stats/.test(ql)) {
      yield* step('Counting this week', 'read', '7 days of activity', 6);
      yield* text('Here is how the last seven days went. Replies are climbing since Wednesday.');
      yield* block('chart', { v: 1, kind: 'bar', title: 'Replies per day', unit: 'replies', points: [{ label: 'Thu', value: 2 }, { label: 'Fri', value: 4 }, { label: 'Sat', value: 3 }, { label: 'Sun', value: 1 }, { label: 'Mon', value: 5 }, { label: 'Tue', value: 6 }, { label: 'Wed', value: 8 }] });
    } else if (/call|transcript|voice/.test(ql)) {
      yield* step('Opening the latest call', 'read', `Call with ${ctx.contacts[2]?.name ?? 'a lead'}, 2 min`, 6);
      yield* text('Here is the latest call. He was interested and asked for a site visit.');
      yield* block('call_transcript', { v: 1, contactName: ctx.contacts[2]?.name ?? 'Vikram Verma', durationSec: 134, outcome: 'Asked for a site visit', summary: 'Interested in two 2 ton units for his office. Wants someone to visit on Friday afternoon.', lines: [{ who: 'agent', text: `Hello ${(ctx.contacts[2]?.name ?? 'Vikram').split(' ')[0]}, I am calling from Sharma Cooling about your air conditioner enquiry.` }, { who: 'contact', text: 'Yes, go ahead.' }, { who: 'agent', text: 'Would a site visit this week help?' }, { who: 'contact', text: 'Yes, send someone on Friday afternoon.' }] });
    } else {
      yield* text(`I can help with that. Here are a few things I do well for ${ctx.workspaceName || 'your business'}:\n\n- **Find people** in your contacts and show them in a table\n- **Create an agent** from one sentence, for example *reach out to my leads by WhatsApp, then email*\n- **Draft replies** and wait for your approval\n- **Report** on how the week went\n\nWhat would you like to do first?`);
    }
    await d();
    yield { type: 'finish' };
  } catch (e) {
    if ((e as Error).name === 'AbortError') return;
    yield { type: 'error', errorText: 'The assistant could not finish. Your message is saved, so you can try again.' };
  }
}
