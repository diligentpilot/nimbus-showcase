import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiProvider } from '@/api/provider';
import { ThemeProvider } from '@/components/shell/theme';
import CallsPage from './CallsPage';
import type { ApiClient } from '@/api/client';

function renderCalls(callsImpl: ApiClient['calls']) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const fakeApi: any = {
    mode: 'mock',
    session: { getWorkspaceId: () => 'w1', subscribe: () => () => {} },
    agents: { list: async () => [{ id: 'ag1', name: 'Followup' }] },
    calls: callsImpl,
  };
  return render(
    <QueryClientProvider client={qc}>
      <ThemeProvider>
        <ApiProvider client={fakeApi}>
          <MemoryRouter initialEntries={['/calls']}>
            <CallsPage />
          </MemoryRouter>
        </ApiProvider>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

describe('CallsPage', () => {
  it('renders summary tiles, call list, and opens drawer with separated transcript and Open person / Open agent links', async () => {
    const listMock = vi.fn().mockResolvedValue({
      items: [
        {
          id: 'va_1',
          leadId: 'l1',
          personName: 'Asha Rao',
          phoneMasked: '+91••••111',
          agentId: 'ag1',
          agentName: 'Followup',
          stepPosition: 0,
          startedAt: '2026-11-02T05:00:00.000Z',
          endedAt: '2026-11-02T05:01:30.000Z',
          durationSec: 90,
          outcome: 'answered',
          outcomeLabel: 'Answered',
          answered: true,
          hasTranscript: true,
          hasRecording: true,
        },
      ],
      nextCursor: null,
      summary: {
        callsMade: 2,
        answered: 1,
        answeredShare: 0.5,
        avgAnsweredSec: 90,
        totalConnectedMinutes: 1.5,
        byDay: [],
        answeredDefinition: 'A call is counted as answered when the person picked up.',
      },
    });
    const getMock = vi.fn().mockResolvedValue({
      id: 'va_1',
      leadId: 'l1',
      personName: 'Asha Rao',
      phone: '+919800011111',
      agentId: 'ag1',
      agentName: 'Followup',
      stepPosition: 0,
      startedAt: '2026-11-02T05:00:00.000Z',
      endedAt: '2026-11-02T05:01:30.000Z',
      durationSec: 90,
      outcome: 'answered',
      outcomeLabel: 'Answered',
      answered: true,
      transcript: 'agent: Namaste Asha\nuser: Yes, tomorrow works.',
      recordingUrl: null,
    });

    renderCalls({ list: listMock, get: getMock, exportCsv: async () => '' });

    expect(await screen.findByText('Asha Rao')).toBeInTheDocument();
    expect(screen.getByText('50%')).toBeInTheDocument();
    expect(screen.getByText('1.5m')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Asha Rao'));
    await waitFor(() => expect(screen.getByText('Namaste Asha')).toBeInTheDocument());
    expect(screen.getByText('Yes, tomorrow works.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open person' })).toHaveAttribute('href', '/people?lead=l1');
    expect(screen.getByRole('link', { name: 'Open agent' })).toHaveAttribute('href', '/agents/ag1');
  });

  it('shows plain-English empty state when no calls exist', async () => {
    renderCalls({
      list: async () => ({
        items: [],
        nextCursor: null,
        summary: { callsMade: 0, answered: 0, answeredShare: 0, avgAnsweredSec: 0, totalConnectedMinutes: 0, byDay: [], answeredDefinition: 'Answered definition' },
      }),
      get: async () => null,
      exportCsv: async () => '',
    });
    expect(await screen.findByText('No calls yet')).toBeInTheDocument();
  });
});
