import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import { StartCard } from '@/components/chat/blocks/StartCard';
import { ChatActionsContext, defaultChatActions } from '@/components/chat/actions';
import IntegrationsPage from '@/features/integrations/IntegrationsPage';
import type { StartCardBlock } from '@/api/chat-types';

// Unit 6.10: free sending mode in the UI: a Heads-up on the start card (3 lines, detail collapsed), the one-time responsibility note, the
// the WhatsApp sending information. Information only: nothing here blocks or asks a question.

const card = (over: Partial<StartCardBlock> = {}): StartCardBlock => ({
  v: 1, agentId: 'draft_1', agentName: 'Hello list', channels: [{ channel: 'whatsapp', name: 'WhatsApp', connected: true }], steps: [{ id: 's1', text: 'Hello', timing: 'Right away' }],
  schedule: 'Every day, 10 am to 6 pm', autonomy: 'acts_alone', stopWhen: ['they opt out'], totalPeople: 48, messages: [], nextLine: 'You can pause it any time.', ...over,
});

describe('start card in free mode', () => {
  it('shows the Heads-up with its numbers and a collapsed detail, and never asks anything', () => {
    render(<MemoryRouter><StartCard data={card({ headsUp: { lines: ['48 of these numbers are on the do-not-disturb registry.', 'A new number sending 200 messages today is likely to be restricted by WhatsApp; it has sent 3 so far.'], detail: ['More about the registry.'] } })} /></MemoryRouter>);
    const box = screen.getByTestId('heads-up');
    expect(box).toHaveTextContent('48 of these numbers are on the do-not-disturb registry.');
    expect(box).toHaveTextContent('it has sent 3 so far');
    expect(box.querySelector('details')).not.toHaveAttribute('open');
    expect(box.textContent).not.toMatch(/\?/);
  });
  it('shows the responsibility note once and records the acceptance when the button is pressed', async () => {
    const acknowledge = vi.fn().mockResolvedValue(undefined);
    render(<MemoryRouter><ChatActionsContext.Provider value={{ ...defaultChatActions, acknowledge }}><StartCard data={card({ ack: { version: 1, text: 'You decide who you message and when.', button: 'I understand, continue' } })} /></ChatActionsContext.Provider></MemoryRouter>);
    expect(screen.getByTestId('responsibility-note')).toHaveTextContent('You decide who you message and when.');
    await userEvent.click(screen.getByRole('button', { name: 'I understand, continue' }));
    expect(acknowledge).toHaveBeenCalledWith(1);
    expect(await screen.findByTestId('responsibility-accepted')).toBeInTheDocument();
    expect(screen.queryByTestId('responsibility-note')).toBeNull();
  });
  it('shows no heads-up and no note when there is nothing to say', () => {
    render(<MemoryRouter><StartCard data={card()} /></MemoryRouter>);
    expect(screen.queryByTestId('heads-up')).toBeNull();
    expect(screen.queryByTestId('responsibility-note')).toBeNull();
  });
});

describe('WhatsApp sending on Integrations', () => {
  it('has no separate safeguards card; the WhatsApp panel holds its sending numbers and pacing', async () => {
    const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
    render(<ApiProvider client={client}><MemoryRouter><IntegrationsPage /></MemoryRouter></ApiProvider>);
    const wa = await screen.findByRole('region', { name: 'WhatsApp' });
    expect(screen.queryByText('Sending safeguards')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    await userEvent.click(within(wa).getByRole('button', { name: 'Manage' }));
    expect(await screen.findByTestId('wa-sent-today')).toHaveTextContent('Sent today 6, typical safe level for your number about 20.');
    expect(screen.queryByText('Sending safeguards')).toBeNull(); // asked again once the sending numbers have loaded
    expect(screen.queryByRole('radio')).toBeNull();
    const pace = screen.getByRole('checkbox', { name: /Pace bursts \(recommended\)/ });
    expect(pace).toBeChecked();
    await userEvent.click(pace);
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /Pace bursts/ })).not.toBeChecked());
  });
});
