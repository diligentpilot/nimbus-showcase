import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import { ApprovalCard } from '@/components/chat/blocks/ApprovalCard';
import { StartCard } from '@/components/chat/blocks/StartCard';
import { ChatActionsContext, defaultChatActions } from '@/components/chat/actions';
import { nextRunLabel } from '@/features/agents/logic';
import PeoplePage from '@/features/people/PeoplePage';
import type { StartCardBlock } from '@/api/chat-types';

// Unit 6.8: the start card's inline switch and test-contact offer, the "own number" question, the People drawer toggle, and the real next send.

const card = (over: Partial<StartCardBlock> = {}): StartCardBlock => ({
  v: 1, agentId: 'draft_1', agentName: 'Say hi', channels: [{ channel: 'whatsapp', name: 'WhatsApp', connected: true }], steps: [{ id: 's1', text: 'Hi {first_name}', timing: 'Right away' }, { id: 's2', text: 'Hi {first_name}', timing: '+5 min' }],
  schedule: 'Every day, 10 am to 6 pm', autonomy: 'acts_alone', stopWhen: ['they opt out'], totalPeople: 1, messages: [{ to: 'Meera · Right away WhatsApp', channel: 'whatsapp', text: 'Hi Meera\n\nReply STOP to opt out.' }], nextLine: 'You can pause it any time.', switchable: true, ...over,
});

describe('start card: autonomy in plain words, an inline switch, and the test-contact offer', () => {
  it('shows "Send on its own" switched ON by default and saves the owner\'s change on the plan', async () => {
    const setPlanAutonomy = vi.fn().mockResolvedValue(undefined);
    render(<MemoryRouter><ChatActionsContext.Provider value={{ ...defaultChatActions, setPlanAutonomy }}><StartCard data={card()} /></ChatActionsContext.Provider></MemoryRouter>);
    const sw = screen.getByRole('switch', { name: 'Send on its own' });
    expect(sw).toBeChecked();
    expect(screen.getByText('Send on its own')).toBeInTheDocument();
    await userEvent.click(sw);
    expect(setPlanAutonomy).toHaveBeenCalledWith('draft_1', 'asks_first');
    expect(screen.getByText('Ask me before sending')).toBeInTheDocument();
    await userEvent.click(sw);
    expect(setPlanAutonomy).toHaveBeenLastCalledWith('draft_1', 'acts_alone');
  });

  it('puts the switch back and says so when saving fails', async () => {
    const setPlanAutonomy = vi.fn().mockRejectedValue(new Error('x'));
    render(<MemoryRouter><ChatActionsContext.Provider value={{ ...defaultChatActions, setPlanAutonomy }}><StartCard data={card()} /></ChatActionsContext.Provider></MemoryRouter>);
    await userEvent.click(screen.getByRole('switch', { name: 'Send on its own' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not save/);
    expect(screen.getByRole('switch', { name: 'Send on its own' })).toBeChecked();
  });

  it('an already saved agent shows no switch, only the words', () => {
    render(<MemoryRouter><StartCard data={card({ switchable: false, autonomy: 'asks_first' })} /></MemoryRouter>);
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.getByText(/Ask me before sending\./)).toBeInTheDocument();
  });

  it('keeps the footer on its own line, says plainly what would be held, and offers "my own number" (it only sends a message; nothing is marked)', async () => {
    const sendText = vi.fn();
    const c = card({ notes: ['One message would be held by your sending rules: too soon after the last WhatsApp message (rule: 20 hours between messages to one person).', 'To send 3 messages within minutes, mark Meera Shah as a test contact. Only do that if Meera is your own or a test number.'], testContactOffer: { leadId: 'l1', name: 'Meera Shah' } });
    const { container } = render(<MemoryRouter><ChatActionsContext.Provider value={{ ...defaultChatActions, sendText }}><StartCard data={c} /></ChatActionsContext.Provider></MemoryRouter>);
    expect(screen.getByText(/To send 3 messages within minutes, mark Meera Shah as a test contact/)).toBeInTheDocument();
    expect(container.querySelector('.whitespace-pre-wrap')?.textContent).toBe('Hi Meera\n\nReply STOP to opt out.');
    await userEvent.click(screen.getByRole('button', { name: 'Meera is my own number' }));
    expect(sendText).toHaveBeenCalledWith('Meera is my own number');
  });

  it('without a held step there is no offer', () => {
    render(<MemoryRouter><StartCard data={card()} /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: /my own number/ })).toBeNull();
  });
});

describe('"Is Prakhar your own or a test number?" is a Yes / No', () => {
  it('has the two answers and the plain explanation', () => {
    render(<ApprovalCard data={{ v: 1, kind: 'tool', approvalId: 'a1', title: 'Is Prakhar your own or a test number? Messages to test numbers can be sent as often as you like.', channel: 'email', recipient: '', body: '', status: 'pending', tool: 'mark_test_contact' }} onDecide={() => {}} />);
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Yes, my own or a test number', 'No, it is a real contact']);
    expect(screen.getByText(/Opt-outs and contact hours still apply/)).toBeInTheDocument();
  });
});

describe('the real next send', () => {
  const base = { status: 'running' as const, window: { days: 'every_day' as const, from: '10:00', to: '18:00' } };
  it('says what the server says (including a hold) instead of guessing from the working hours', () => {
    const text = 'Message 2 to Meera is waiting until tomorrow 10:47: too soon after the last WhatsApp message (rule: 20 hours between messages to one person)';
    expect(nextRunLabel({ ...base, next: { at: '2026-11-03T05:17:00Z', messageNumber: 2, waitingForYou: 0, text, holds: [] } }, Date.parse('2026-11-02T08:00:00Z'))).toBe(text);
    expect(nextRunLabel({ ...base }, Date.parse('2026-11-02T08:00:00Z'))).toBe('Working now');
    expect(nextRunLabel({ ...base, status: 'paused', next: null }, 0)).toBe('Paused');
  });
});

describe('People drawer: Test contact: my own number', () => {
  beforeEach(() => { window.localStorage.clear(); });
  it('flips the flag for that person only, and says what it does', async () => {
    const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
    render(<ApiProvider client={client}><MemoryRouter initialEntries={['/people']}><Routes><Route path="/people" element={<PeoplePage />} /></Routes></MemoryRouter></ApiProvider>);
    await userEvent.click(await screen.findByRole('row', { name: 'Rajesh Singh' }));
    const dlg = await screen.findByRole('dialog');
    const sw = await within(dlg).findByRole('switch', { name: /Test contact: my own number/ });
    expect(sw).not.toBeChecked();
    expect(within(dlg).getByText(/Opt-outs and contact hours still apply/)).toBeInTheDocument();
    await userEvent.click(sw);
    await waitFor(async () => expect((await client.contacts.list()).filter((c) => c.testContact).map((c) => c.name)).toEqual(['Rajesh Singh']));
    expect(sw).toBeChecked();
    await userEvent.click(sw);
    await waitFor(async () => expect((await client.contacts.list()).some((c) => c.testContact)).toBe(false));
  });
});
