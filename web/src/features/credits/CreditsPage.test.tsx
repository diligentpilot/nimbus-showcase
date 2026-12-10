import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiProvider } from '@/api/provider';
import { ApiError } from '@/api/http/errors';
import type { ApiClient } from '@/api/client';
import type { CreditsView } from '@/api/types';
import CreditsPage from './CreditsPage';

const view = (o: Partial<CreditsView> = {}): CreditsView => ({
  days: 30, from: '2026-11-01', to: '2026-11-30', balance: 939, added: 1000, corrected: -5, usedEver: 56, usedInPeriod: 54, notPriced: 0,
  items: [
    { sku: 'voice.call', label: 'Call time', unit: 'second', count: 1, quantity: 90, credits: 50, paidBy: 'credits' },
    { sku: 'email.send', label: 'Email sent', unit: 'message', count: 2, quantity: 2, credits: 4, paidBy: 'credits' },
    { sku: 'whatsapp.cloud', label: 'WhatsApp message (official)', unit: 'message', count: 3, quantity: 3, credits: 0, paidBy: 'you' },
  ],
  agents: [{ name: 'Follow-up', credits: 54 }], daily: [{ day: '2026-11-30', credits: 54 }],
  history: [{ at: '2026-11-02T05:00:00.000Z', kind: 'added', credits: 1000, note: 'Welcome credits' }],
  ...o,
});

function show(get: (days: number) => Promise<CreditsView>) {
  const api = { mode: 'mock', session: { getWorkspaceId: () => 'w1', subscribe: () => () => {} }, credits: { get } } as unknown as ApiClient;
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ApiProvider client={api}><MemoryRouter><CreditsPage /></MemoryRouter></ApiProvider>
    </QueryClientProvider>,
  );
}

describe('CreditsPage', () => {
  it('shows the balance, what used it, by whom and the history, and says the prices are estimates', async () => {
    const get = vi.fn(async (days: number) => view({ days }));
    show(get);
    await waitFor(() => expect(screen.getByTestId('credit-balance')).toHaveTextContent('939'));
    expect(screen.getByText(/estimates/i)).toBeInTheDocument();
    expect(screen.getByText(/nothing is stopped/i)).toBeInTheDocument();
    const used = within(screen.getByRole('table', { name: 'What used your credits' }));
    expect(used.getByText('Call time')).toBeInTheDocument();
    expect(used.getByText('1.5 minutes')).toBeInTheDocument();
    expect(used.getByText('Paid by you directly')).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'By agent' })).toHaveTextContent('Follow-up');
    expect(screen.getByRole('table', { name: 'Credits added' })).toHaveTextContent('Welcome credits');
    fireEvent.click(screen.getByRole('button', { name: '90 days' }));
    await waitFor(() => expect(get).toHaveBeenCalledWith(90));
  });

  it('says plainly when nothing has used credits yet', async () => {
    show(async () => view({ balance: 0, added: 0, corrected: 0, usedEver: 0, usedInPeriod: 0, items: [], agents: [], daily: [], history: [] }));
    await waitFor(() => expect(screen.getByText('Nothing used credits in this period.')).toBeInTheDocument());
    expect(screen.getByText('No credits have been added yet.')).toBeInTheDocument();
  });

  it('tells someone who may not see credits who can', async () => {
    show(async () => { throw new ApiError(403, 'forbidden', 'forbidden'); });
    await waitFor(() => expect(screen.getByText(/Only owners and admins can see credits/)).toBeInTheDocument());
  });
});
