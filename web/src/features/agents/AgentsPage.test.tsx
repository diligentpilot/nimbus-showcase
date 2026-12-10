import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import AgentsPage from './AgentsPage';

function setup(client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 })) {
  const utils = render(
    <ApiProvider client={client}><MemoryRouter initialEntries={['/agents']}><Routes><Route path="/agents" element={<AgentsPage />} /><Route path="/agents/:id" element={<p>Detail page</p>} /></Routes></MemoryRouter></ApiProvider>,
  );
  return { client, ...utils };
}

describe('Agents list', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('shows every agent as a row with status, autonomy and KPIs', async () => {
    setup();
    const table = await screen.findByRole('table', { name: 'Agents' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(3);
    const lead = within(table).getByRole('row', { name: 'Lead Outreach' });
    expect(within(lead).getByText('Working')).toBeInTheDocument();
    expect(within(lead).getByRole('button', { name: 'Ask me before sending' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(lead).getByText('21')).toBeInTheDocument();
    expect(within(lead).getByText('Rs 1,840')).toBeInTheDocument();
    expect(screen.getByText('3 of 3 agents')).toBeInTheDocument();
    expect(screen.queryByText(/approvals/i)).toBeNull();
  });

  it('filters by state and by name, and says when nothing matches', async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole('table', { name: 'Agents' });
    await user.click(screen.getByRole('button', { name: 'Paused' }));
    expect(await screen.findByRole('row', { name: 'Service Reminders' })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('row', { name: 'Lead Outreach' })).toBeNull());
    await user.click(screen.getByRole('button', { name: 'All' }));
    await user.type(screen.getByLabelText('Filter agents'), 'quote');
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(2));
    await user.clear(screen.getByLabelText('Filter agents'));
    await user.type(screen.getByLabelText('Filter agents'), 'zzz');
    expect(await screen.findByText('No agents match')).toBeInTheDocument();
  });

  it('flags the agent whose health is low under Needs attention', async () => {
    setup();
    await screen.findByRole('table', { name: 'Agents' });
    await userEvent.click(screen.getByRole('button', { name: 'Needs attention' }));
    expect(await screen.findByRole('row', { name: 'Quote Follow-up' })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('row', { name: 'Lead Outreach' })).toBeNull());
  });

  it('changes autonomy in the row without opening the agent, and opens the agent on Enter', async () => {
    const { client } = setup();
    const user = userEvent.setup();
    const lead = await screen.findByRole('row', { name: 'Lead Outreach' });
    await user.click(within(lead).getByRole('button', { name: 'Send on its own' }));
    await waitFor(async () => expect((await client.agents.list())[0]!.autonomy).toBe('acts_alone'));
    expect(screen.queryByText('Detail page')).toBeNull();
    lead.focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByText('Detail page')).toBeInTheDocument();
  });

  it('switches to cards', async () => {
    setup();
    await screen.findByRole('table', { name: 'Agents' });
    await userEvent.click(screen.getByRole('button', { name: /Cards/ }));
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getAllByRole('link', { name: /Lead Outreach|Quote Follow-up|Service Reminders/ })).toHaveLength(3);
  });

  it('asks the server for the search and the state, not the whole list', async () => {
    const { client } = setup();
    const calls: unknown[] = [];
    const page = client.agents.page; client.agents.page = (q) => { calls.push(q); return page(q); };
    const user = userEvent.setup();
    await screen.findByRole('table', { name: 'Agents' });
    await user.type(screen.getByLabelText('Filter agents'), 'quote');
    await waitFor(() => expect(calls.at(-1)).toMatchObject({ q: 'quote', limit: 50, offset: 0 }));
    await user.click(screen.getByRole('button', { name: 'Paused' }));
    await waitFor(() => expect(calls.at(-1)).toMatchObject({ q: 'quote', state: 'paused' }));
    // one request per change, not one per keystroke
    expect(calls.filter((c) => (c as { q?: string }).q === 'q' || (c as { q?: string }).q === 'qu')).toHaveLength(0);
  });

  it('loads 50 at a time and "Show more" adds the next page', async () => {
    const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
    for (let i = 1; i <= 52; i++) await client.agents.create({ name: `Bulk ${String(i).padStart(2, '0')}`, template: 'custom' });
    setup(client);
    const calls: unknown[] = [];
    const page = client.agents.page; client.agents.page = (q) => { calls.push(q); return page(q); };
    const user = userEvent.setup();
    const table = await screen.findByRole('table', { name: 'Agents' });
    await waitFor(() => expect(within(table).getAllByRole('row').slice(1)).toHaveLength(50));
    expect(screen.getByText('50 of 55 agents')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(within(table).getAllByRole('row').slice(1)).toHaveLength(55));
    expect(screen.getByText('55 of 55 agents')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
    expect(calls.map((c) => (c as { offset?: number }).offset)).toContain(50);
  });

  it('shows a skeleton while the first page loads', async () => {
    const client = createMockClient({ latencyMs: 40, persist: false, now: Date.now(), chunkDelayMs: 0 });
    render(<ApiProvider client={client}><MemoryRouter initialEntries={['/agents']}><Routes><Route path="/agents" element={<AgentsPage />} /></Routes></MemoryRouter></ApiProvider>);
    expect(screen.queryByRole('table', { name: 'Agents' })).toBeNull();
    expect(document.querySelector('.tile [class*="animate-pulse"], .tile [data-slot="skeleton"], .tile .skeleton')).not.toBeNull();
    expect(await screen.findByRole('table', { name: 'Agents' })).toBeInTheDocument();
  });
});
