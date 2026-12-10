import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { BlockByType, BlockType } from '@/api/chat-types';
import { ChatActionsContext, defaultChatActions } from '../actions';
import { ApprovalCard, RenderBlock, blockRegistry, blockToText } from './index';

const samples: { [K in BlockType]: BlockByType[K] } = {
  lead_table: { v: 1, title: 'New leads', rows: [{ id: '1', name: 'Rajesh Gupta', company: 'Gupta Sweets', status: 'new' }], actions: [{ label: 'Start agent', prompt: 'go' }] },
  plan_card: { v: 1, planId: 'p', name: 'Lead Outreach', steps: [{ id: '1', text: 'Place a voice AI call' }, { id: '2', text: 'Send a WhatsApp message' }], stopWhen: ['They agree to a meeting'] },
  setup_form: { v: 1, formId: 'f', title: 'Set up', fields: [{ name: 'email', label: 'Email sender', type: 'email', required: true }], submitLabel: 'Save' },
  approval_card: { v: 1, approvalId: 'a', title: 'Send a WhatsApp message to Rajesh?', channel: 'whatsapp', recipient: 'Rajesh', body: 'Quote text', status: 'pending' },
  test_run_preview: { v: 1, runId: 'r', agentName: 'Lead Outreach', totalPeople: 21, people: [{ name: 'Rajesh', channel: 'call' }], messages: [{ to: 'WhatsApp', channel: 'whatsapp', text: 'Hello there' }] },
  chart: { v: 1, kind: 'bar', title: 'Replies', points: [{ label: 'Mon', value: 3 }, { label: 'Tue', value: 5 }] },
  call_transcript: { v: 1, contactName: 'Vikram', durationSec: 90, outcome: 'Interested', lines: [{ who: 'agent', text: 'Hello' }] },
  notice: { v: 1, level: 'success', title: 'Done', text: 'It worked' },
  setup_checklist: { v: 1, title: 'Ready to start?', progress: { done: 1, total: 3 }, items: [{ id: 'people', label: 'People imported', done: true, detail: '12 people' }, { id: 'whatsapp', label: 'WhatsApp', done: false, detail: 'Not connected', action: { label: 'Connect WhatsApp', href: '/app/integrations?open=whatsapp' } }, { id: 'email', label: 'Email', done: false, detail: 'Not connected' }], action: { label: 'Connect WhatsApp', href: '/app/integrations?open=whatsapp' } },
  workflow_preview: { v: 1, title: 'Follow-up flow', trigger: 'A new lead arrives', steps: [{ id: 's1', label: 'Send a WhatsApp message', kind: 'message' }, { id: 's2', label: 'Wait two days', kind: 'wait' }] },
  prompt: { v: 1, promptKind: 'choice', promptId: 'q1', question: 'Which channel first?', options: [{ value: 'whatsapp', label: 'WhatsApp' }, { value: 'email', label: 'Email' }] },
  start_card: { v: 1, agentId: 'ag', agentName: 'Say hi to Prakhar', channels: [{ channel: 'whatsapp', name: 'WhatsApp', connected: false }], steps: [{ id: 's1', text: 'Hi', channel: 'whatsapp', timing: 'Right away' }, { id: 's2', text: 'Hi', channel: 'whatsapp', timing: '+5 min' }], schedule: 'Every day, 10 am to 6 pm IST', autonomy: 'acts_alone', stopWhen: ['they opt out'], totalPeople: 1, audience: 'Prakhar', messages: [{ to: 'Prakhar · Right away WhatsApp', channel: 'whatsapp', text: 'Hi', person: 'Prakhar' }, { to: 'Prakhar · +5 min WhatsApp', channel: 'whatsapp', text: 'Hi', held: true, reason: 'Held: too soon after the last WhatsApp message', person: 'Prakhar' }], notes: ['One message would be held by your sending rules.'], nextLine: 'WhatsApp is not connected, so those steps cannot send yet. It will send on its own, following your sending rules. You can pause it any time.' },
  prospect_review: { v: 1, searchId: 'ps_sample', query: 'commercial architects', location: 'Pune', status: 'open', source: 'google_places', totalFound: 12, matchedCount: 10, selectedCount: 10, maybeCount: 1, duplicateCount: 2, samples: [{ id: 'c1', name: 'Acme Studio', area: 'Pune, Maharashtra', website: 'https://acmestudio.example', phone: '+919000000001', match: 'yes', confidence: 'high', matchReason: 'Commercial B2B architecture practice.', channels: ['whatsapp', 'call'] }], channels: { whatsapp: 8, call: 10, email: 3, isHeuristic: true }, estimatedCostInr: 4.0, remainingDailySearches: 19, remainingDailyAdds: 200, dndHeadsUp: 'These are cold contacts. Calls to numbers on the DND registry can be a problem.', actions: [{ label: 'Add these 10 people', prompt: 'Add selected prospects from ps_sample' }] },
};

describe('block renderers', () => {
  it('every block type renders and has a non-empty plain-text fallback', () => {
    for (const type of Object.keys(blockRegistry) as BlockType[]) {
      const { container, unmount } = render(<RenderBlock type={type} data={samples[type] as never} />);
      expect(container.textContent?.length).toBeGreaterThan(5);
      expect(blockToText(type, samples[type] as never).length).toBeGreaterThan(5);
      unmount();
    }
  });
  it('degrades to plain text when a renderer crashes', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<RenderBlock type="lead_table" data={{ v: 1, rows: null } as never} />);
    expect(screen.getByTestId('block-fallback')).toBeInTheDocument();
    spy.mockRestore();
  });
  it('lead table action sends its prompt', async () => {
    const sendText = vi.fn();
    render(<ChatActionsContext.Provider value={{ ...defaultChatActions, sendText }}><RenderBlock type="lead_table" data={samples.lead_table} /></ChatActionsContext.Provider>);
    await userEvent.click(screen.getByRole('button', { name: 'Start agent' }));
    expect(sendText).toHaveBeenCalledWith('go');
  });
  it('plan card approves the plan', async () => {
    const action = vi.fn();
    render(<ChatActionsContext.Provider value={{ ...defaultChatActions, action }}><RenderBlock type="plan_card" data={samples.plan_card} /></ChatActionsContext.Provider>);
    await userEvent.click(screen.getByRole('button', { name: /looks right/i }));
    expect(action).toHaveBeenCalledWith('approve_plan', 'p');
  });
  it('setup form validates required fields, then submits values', async () => {
    const submitForm = vi.fn();
    render(<ChatActionsContext.Provider value={{ ...defaultChatActions, submitForm }}><RenderBlock type="setup_form" data={samples.setup_form} /></ChatActionsContext.Provider>);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Add email sender to continue');
    expect(submitForm).not.toHaveBeenCalled();
    await userEvent.type(screen.getByLabelText(/email sender/i), 'sales@x.example');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(submitForm).toHaveBeenCalledWith('f', { email: 'sales@x.example' });
  });
  it('setup form shows a CSV preview', async () => {
    const parseCsv = vi.fn().mockResolvedValue({ columns: ['name', 'phone'], rows: [['A', '1']], total: 1 });
    const data: BlockByType['setup_form'] = { ...samples.setup_form, fields: [{ name: 'leads', label: 'Leads list', type: 'csv', required: true }] };
    render(<ChatActionsContext.Provider value={{ ...defaultChatActions, parseCsv }}><RenderBlock type="setup_form" data={data} /></ChatActionsContext.Provider>);
    await userEvent.upload(screen.getByLabelText(/leads list/i), new File(['name,phone\nA,1'], 'leads.csv', { type: 'text/csv' }));
    await waitFor(() => expect(screen.getByTestId('csv-preview')).toHaveTextContent('1 people found'));
  });
  it('preview starts the agent', async () => {
    const action = vi.fn();
    render(<ChatActionsContext.Provider value={{ ...defaultChatActions, action }}><RenderBlock type="test_run_preview" data={samples.test_run_preview} /></ChatActionsContext.Provider>);
    await userEvent.click(screen.getByRole('button', { name: /approve and start/i }));
    expect(action).toHaveBeenCalledWith('start_agent', 'r');
  });
  it('a single setup question answers with one tap and collapses to a done pill', async () => {
    const submitForm = vi.fn();
    const data: BlockByType['setup_form'] = { v: 1, formId: 'q', title: 'Who are your leads?', step: { n: 1, of: 3 }, fields: [{ name: 'leads', label: 'Leads', question: 'Who are your leads?', type: 'choice', options: [{ value: 'existing', label: 'Use my 40 existing leads' }, { value: 'csv', label: 'Upload a CSV' }] }] };
    const { rerender } = render(<ChatActionsContext.Provider value={{ ...defaultChatActions, submitForm }}><RenderBlock type="setup_form" data={data} /></ChatActionsContext.Provider>);
    expect(screen.getByText('1 of 3')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /use my 40 existing leads/i }));
    expect(submitForm).toHaveBeenCalledWith('q', { leads: 'existing' });
    rerender(<ChatActionsContext.Provider value={{ ...defaultChatActions, submitForm }}><RenderBlock type="setup_form" data={{ ...data, status: 'submitted', values: { leads: 'existing' } }} /></ChatActionsContext.Provider>);
    expect(screen.getByRole('status')).toHaveTextContent('Leads: Use my 40 existing leads');
  });
  it('chart offers a table view', async () => {
    render(<RenderBlock type="chart" data={samples.chart} />);
    expect(screen.getByRole('img')).toHaveAccessibleName(/Replies. Mon 3, Tue 5/);
    await userEvent.click(screen.getByRole('button', { name: /view as table/i }));
    expect(screen.getByRole('table')).toBeInTheDocument();
  });
  it('call transcript expands', async () => {
    render(<RenderBlock type="call_transcript" data={samples.call_transcript} />);
    expect(screen.queryByText('Hello')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /show transcript/i }));
    expect(screen.getByText('Hello')).toBeInTheDocument();
  });
});

describe('ApprovalCard', () => {
  it('approve, edit-then-approve and skip', async () => {
    const onDecide = vi.fn();
    const { unmount } = render(<ApprovalCard data={samples.approval_card} onDecide={onDecide} />);
    await userEvent.click(screen.getByRole('button', { name: /^approve$/i }));
    expect(onDecide).toHaveBeenLastCalledWith('approve');
    await userEvent.click(screen.getByRole('button', { name: /^edit$/i }));
    const box = screen.getByLabelText('Message text');
    await userEvent.clear(box);
    await userEvent.type(box, 'New text');
    await userEvent.click(screen.getByRole('button', { name: /approve edited message/i }));
    expect(onDecide).toHaveBeenLastCalledWith('approve', 'New text');
    await userEvent.click(screen.getByRole('button', { name: /^skip$/i }));
    expect(onDecide).toHaveBeenLastCalledWith('skip');
    unmount();
  });
  it('shows the walk-through progress ("2 of 4") and exactly three buttons', () => {
    render(<ApprovalCard data={{ ...samples.approval_card, progress: { n: 2, of: 4 } }} onDecide={() => {}} />);
    expect(screen.getByText('2 of 4')).toBeInTheDocument();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Approve', 'Edit', 'Skip']);
  });
  it('a skipped card says it will come back', () => {
    render(<ApprovalCard data={samples.approval_card} decision={{ decision: 'skip' }} onDecide={() => {}} />);
    expect(screen.getByText(/skipped. i will ask again later/i)).toBeInTheDocument();
  });
  it('shows the decided state and hides the buttons', () => {
    render(<ApprovalCard data={samples.approval_card} decision={{ decision: 'approve', editedBody: 'Changed' }} onDecide={() => {}} />);
    expect(screen.getByText('Approved with your edit')).toBeInTheDocument();
    expect(screen.getByText('Changed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^approve$/i })).not.toBeInTheDocument();
  });
});

describe('create-agent blocks (real backend)', () => {
  it('plan card shows step timing, plain facts and what is still missing', () => {
    render(<RenderBlock type="plan_card" data={{ ...samples.plan_card, steps: [{ id: '1', text: 'Send a WhatsApp message', channel: 'whatsapp', timing: 'day 1' }], details: ['Runs every weekday at 10:00', 'You approve each message'], missing: ['people', 'email'] } as never} />);
    expect(screen.getByText('day 1')).toBeInTheDocument();
    expect(screen.getByText('You approve each message')).toBeInTheDocument();
    expect(screen.getByText('Still needed: people, email.')).toBeInTheDocument();
    expect(blockToText('plan_card', { ...samples.plan_card, missing: ['people'] } as never)).toContain('Still needed: people');
  });
  it('preview groups by person and says which messages the sending rules would hold', () => {
    const data = { ...samples.test_run_preview, messages: [{ to: 'Email', channel: 'email', person: 'Rajesh Gupta', subject: 'Quick hello', text: 'Hello Rajesh', held: true, reason: 'It is outside sending hours', retryAt: 'tomorrow 10:00' }] } as BlockByType['test_run_preview'];
    render(<RenderBlock type="test_run_preview" data={data} />);
    expect(screen.getByText('Rajesh Gupta')).toBeInTheDocument();
    expect(screen.getByText('Quick hello')).toBeInTheDocument();
    expect(screen.getByText(/would be held: it is outside sending hours/i)).toHaveTextContent('Tries again tomorrow 10:00');
    expect(blockToText('test_run_preview', data)).toContain('(would be held)');
  });
  it('preview starts the agent', async () => {
    const action = vi.fn();
    render(<ChatActionsContext.Provider value={{ ...defaultChatActions, action }}><RenderBlock type="test_run_preview" data={samples.test_run_preview} /></ChatActionsContext.Provider>);
    await userEvent.click(screen.getByRole('button', { name: 'Approve and start' }));
    expect(action).toHaveBeenCalledWith('start_agent', 'r');
  });
  it('created draft notice links to the agent', () => {
    render(<MemoryRouter><RenderBlock type="notice" data={{ v: 1, level: 'success', title: 'Lead Outreach saved', text: 'Saved as a draft. It does not run yet.', link: { label: 'Open agent', href: '/agents/ag_1' } }} /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Open agent' })).toHaveAttribute('href', '/agents/ag_1');
  });
});

describe('tool approval card', () => {
  const tool: BlockByType['approval_card'] = { v: 1, kind: 'tool', approvalId: 'tc1', title: 'Save the agent from the plan you just reviewed', channel: 'email', recipient: '', body: 'x', risk: 'write-internal', status: 'pending' };
  it('shows what Nimbus wants to do, how far it reaches, and Approve / Not now / Decline', async () => {
    const onDecide = vi.fn();
    render(<ApprovalCard data={tool} onDecide={onDecide} />);
    expect(screen.getByText('Changes something in your workspace')).toBeInTheDocument();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Approve', 'Not now', 'Decline']);
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(onDecide).toHaveBeenLastCalledWith('approve');
    await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(onDecide).toHaveBeenLastCalledWith('deny');
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(onDecide).toHaveBeenLastCalledWith('skip');
  });
  it('locks the buttons while the decision is in flight and shows a refusal on the card', () => {
    const { rerender } = render(<ApprovalCard data={{ ...tool, busy: true }} onDecide={() => {}} />);
    expect(screen.getByRole('button', { name: 'Working...' })).toBeDisabled();
    rerender(<ApprovalCard data={{ ...tool, error: 'This request expired. Ask Nimbus to prepare it again.', closed: true }} onDecide={() => {}} />);
    expect(screen.getByRole('alert')).toHaveTextContent('expired');
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });
  it('shows the decided state', () => {
    render(<ApprovalCard data={tool} decision={{ decision: 'deny' }} onDecide={() => {}} />);
    expect(screen.getByText('Declined')).toBeInTheDocument();
  });
});
