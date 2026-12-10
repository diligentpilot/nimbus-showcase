import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import PeoplePage from './PeoplePage';
import AgentDetailPage from '@/features/agents/AgentDetailPage';
import IntegrationsPage from '@/features/integrations/IntegrationsPage';

describe('Enrichment UI (Phase 4 aligned with Unit 8.3)', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('People drawer shows "What we found" with provenance, conflicts, and one-click apply email/phone', async () => {
    const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
    const list = await client.contacts.list();
    const first = list[0]!;
    render(
      <ApiProvider client={client}>
        <MemoryRouter initialEntries={[`/people?open=${first.id}`]}>
          <Routes>
            <Route path="/people" element={<PeoplePage />} />
          </Routes>
        </MemoryRouter>
      </ApiProvider>,
    );

    const dlg = await screen.findByRole('dialog');
    expect(await within(dlg).findByRole('heading', { name: 'What we found' })).toBeInTheDocument();
    expect(within(dlg).getByTestId('fact-business_summary')).toBeInTheDocument();
    expect(within(dlg).getByTestId('conflict-business_phone')).toBeInTheDocument();
    expect(within(dlg).getByText('Sources disagree')).toBeInTheDocument();

    const srcLinks = within(dlg).getAllByRole('link', { name: /acmepumps\.example/i });
    expect(srcLinks[0]).toHaveAttribute('href', expect.stringMatching(/^https:\/\//));

    await userEvent.click(within(within(dlg).getByTestId('fact-business_email')).getByRole('button', { name: 'Use this email' }));
    await waitFor(async () => {
      const updated = (await client.contacts.list()).find((c) => c.id === first.id);
      expect(updated?.email).toBe('sales@acmepumps.example');
    });
  });

  it('People page and Integrations omit batch enrich button and cap-settings tile per Unit 8.3', async () => {
    const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
    render(
      <ApiProvider client={client}>
        <MemoryRouter initialEntries={['/people']}>
          <Routes>
            <Route path="/people" element={<PeoplePage />} />
          </Routes>
        </MemoryRouter>
      </ApiProvider>,
    );
    await screen.findByRole('table', { name: 'People' });
    expect(screen.queryByRole('button', { name: /Enrich these people/ })).toBeNull();

    render(
      <ApiProvider client={client}>
        <MemoryRouter>
          <IntegrationsPage />
        </MemoryRouter>
      </ApiProvider>,
    );
    await screen.findByRole('region', { name: 'WhatsApp' });
    expect(screen.queryByRole('region', { name: 'Business lookup' })).toBeNull();
  });

  it('StepsEditor shows enrichment placeholders without batch button on Agent detail', async () => {
    const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
    render(
      <ApiProvider client={client}>
        <MemoryRouter initialEntries={['/agents/a_ag1?t=s']}>
          <Routes>
            <Route path="/agents/:id" element={<AgentDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ApiProvider>,
    );

    expect(await screen.findByText(/\{business_summary\}/)).toBeInTheDocument();
    expect(screen.getByText(/\{city\}/)).toBeInTheDocument();
    expect(screen.getByText(/\{industry\}/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Enrich these people/ })).toBeNull();
  });
});
