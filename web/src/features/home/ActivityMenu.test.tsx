import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import { ActivityPanel } from './ActivityMenu';

const setup = () => {
  const client = createMockClient({ latencyMs: 0, persist: false, chunkDelayMs: 0 });
  render(<ApiProvider client={client}><ActivityPanel checked="checked 2 min ago" /></ApiProvider>);
  return client;
};

describe('Activity and Memory panel', () => {
  it('Activity tab lists Working on and Recent', async () => {
    setup();
    expect(await screen.findByText('Working on')).toBeInTheDocument();
    expect(await screen.findAllByText(/waiting on you for 2 replies/)).toHaveLength(2);
    expect(screen.getByText('Recent')).toBeInTheDocument();
    expect(screen.getByText('checked 2 min ago')).toBeInTheDocument();
  });

  it('Memory tab shows the three groups and the note; Forget removes the item after a short fade and in the store', async () => {
    const client = setup();
    await userEvent.click(screen.getByRole('tab', { name: 'Memory' }));
    for (const g of ['Your business', 'How you like things', 'About people']) expect(await screen.findByText(g)).toBeInTheDocument();
    expect(screen.getByText(/Forget anything and I will stop using it/)).toBeInTheDocument();
    expect(screen.getAllByTestId('memory-item')).toHaveLength(5);
    const row = screen.getByText('Send the daily summary at 6 pm.').closest('[data-testid="memory-item"]') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: /^Forget/ }));
    expect(row).toHaveClass('opacity-0'); // fading out
    await waitFor(() => expect(screen.queryByText('Send the daily summary at 6 pm.')).toBeNull(), { timeout: 2000 });
    expect(screen.getAllByTestId('memory-item')).toHaveLength(4);
    expect((await client.memory.list()).some((m) => m.text.includes('daily summary'))).toBe(false);
  });
});
