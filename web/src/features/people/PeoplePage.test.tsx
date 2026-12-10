import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import PeoplePage from './PeoplePage';

function setup(url = '/people') {
  const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
  render(<ApiProvider client={client}><MemoryRouter initialEntries={[url]}><Routes><Route path="/people" element={<PeoplePage />} /></Routes></MemoryRouter></ApiProvider>);
  return client;
}

describe('People page', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('shows a table with views and counts, and filters by view', async () => {
    setup();
    const table = await screen.findByRole('table', { name: 'People' });
    expect(within(table).getAllByRole('row').length).toBeGreaterThan(10);
    const tabs = screen.getByRole('tablist', { name: 'Saved views' });
    for (const n of ['All', 'Hot', 'Waiting on reply', 'Booked', 'Opted out']) expect(within(tabs).getByRole('tab', { name: new RegExp(`^${n}`) })).toBeInTheDocument();
    await userEvent.click(within(tabs).getByRole('tab', { name: /^Opted out/ }));
    const rows = within(screen.getByRole('table', { name: 'People' })).getAllByRole('row').slice(1);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(within(r).getByText('Opted out')).toBeInTheDocument();
  });

  it('hides a column from the chooser', async () => {
    setup();
    await screen.findByRole('table', { name: 'People' });
    expect(screen.getByRole('columnheader', { name: 'Source' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Columns/ }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Source' }));
    expect(screen.queryByRole('columnheader', { name: 'Source' })).toBeNull();
    expect(JSON.parse(window.localStorage.getItem('gtm.people.columns.v1')!)).not.toContain('source');
  });

  it('saves the current search as a view that persists', async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole('table', { name: 'People' });
    expect(screen.queryByRole('button', { name: 'Save this view' })).toBeNull();
    await user.type(screen.getByLabelText('Search people'), 'Gupta');
    await user.click(screen.getByRole('button', { name: 'Save this view' }));
    await user.type(screen.getByLabelText('View name'), 'Gupta people');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('tab', { name: /^Gupta people/ })).toHaveAttribute('aria-selected', 'true');
    expect(JSON.parse(window.localStorage.getItem('gtm.people.views.v1')!)[0].filter.search).toBe('Gupta');
  });

  it('opens a drawer with details, timeline and conversation on row click', async () => {
    setup();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('row', { name: 'Rajesh Singh' }));
    const dlg = await screen.findByRole('dialog');
    expect(await within(dlg).findByRole('heading', { name: 'Rajesh Singh' })).toBeInTheDocument();
    expect(within(dlg).getByText('Timeline')).toBeInTheDocument();
    expect(await within(dlg).findByText(/Yes please. Can you send a quote/)).toBeInTheDocument();
    expect(within(dlg).getByRole('button', { name: 'Hand back' })).toBeInTheDocument();
  });

  it('opens the drawer from the open parameter', async () => {
    setup('/people?open=a_c2');
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
});
