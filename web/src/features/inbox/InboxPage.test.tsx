import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import InboxPage from './InboxPage';

function setup(url = '/inbox') {
  const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
  render(<ApiProvider client={client}><MemoryRouter initialEntries={[url]}><Routes><Route path="/inbox" element={<InboxPage />} /><Route path="/inbox/:threadId" element={<InboxPage />} /></Routes></MemoryRouter></ApiProvider>);
  return client;
}

describe('Inbox page', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('lists conversations and filters to those that need you', async () => {
    setup();
    const list = await screen.findByRole('region', { name: 'Conversations' });
    expect(await within(list).findByRole('button', { name: /Rajesh Singh, WhatsApp/ })).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: /Amit/ })).toBeInTheDocument();
    await userEvent.click(within(list).getByRole('button', { name: /^Needs you/ }));
    expect(within(list).queryByRole('button', { name: /Amit/ })).toBeNull();
    expect(within(list).getByRole('button', { name: /Rajesh Singh/ })).toBeInTheDocument();
  });

  it('shows the buttons that went out under a message', async () => {
    const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
    const get = client.inbox.get.bind(client.inbox);
    client.inbox.get = async (id) => { const t = await get(id); return t && { ...t, messages: [...t.messages, { id: 'px', direction: 'out' as const, by: 'agent' as const, channel: 'instagram' as const, text: 'How can I help?', at: new Date().toISOString(), pills: ['See prices', 'Book a visit'] }] }; };
    const first = (await client.inbox.list('all'))[0]!;
    render(<ApiProvider client={client}><MemoryRouter initialEntries={[`/inbox/${first.id}`]}><Routes><Route path="/inbox/:threadId" element={<InboxPage />} /></Routes></MemoryRouter></ApiProvider>);
    const sent = await screen.findByLabelText('Buttons sent with this message');
    expect(sent).toHaveTextContent('See prices');
    expect(sent).toHaveTextContent('Book a visit');
  });

  it('opens a thread, takes over, sends a mock reply and hands back', async () => {
    const client = setup();
    const user = userEvent.setup();
    const list = await screen.findByRole('region', { name: 'Conversations' });
    await user.click(await within(list).findByRole('button', { name: /Amit/ }));
    expect(await within(await screen.findByRole('log', { name: 'Messages' })).findByText(/Stop messaging me/)).toBeInTheDocument();
    expect(screen.getByLabelText('Reply')).toBeDisabled();
    await user.click(within(screen.getByRole('region', { name: 'Conversation' })).getByRole('button', { name: 'Take over' }));
    await waitFor(() => expect(screen.getByLabelText('Reply')).toBeEnabled());
    await user.type(screen.getByLabelText('Reply'), 'Understood, I will not message again.');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await within(screen.getByRole('log', { name: 'Messages' })).findByText('Understood, I will not message again.')).toBeInTheDocument();
    const t = (await client.inbox.list('all')).find((x) => x.contactName.startsWith('Amit'))!;
    expect(t.handler).toBe('owner');
    expect(t.messages.at(-1)).toMatchObject({ by: 'owner' });
    const thread = screen.getByRole('region', { name: 'Conversation' });
    await user.click(within(thread).getByRole('button', { name: 'Hand back' }));
    await waitFor(() => expect(screen.getByLabelText('Reply')).toBeDisabled());
  });

  it('shows contact context next to the thread', async () => {
    setup('/inbox/a_t1');
    const ctx = await screen.findByRole('region', { name: 'Contact details' });
    expect(await within(ctx).findByText('Arora Textiles')).toBeInTheDocument();
    expect(within(ctx).getByRole('link', { name: 'Open contact' })).toHaveAttribute('href', expect.stringContaining('/people?open='));
  });
});
