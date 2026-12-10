import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiProvider } from '@/api/provider';
import type { ApiClient } from '@/api/client';
import type { MissionDetail } from '@/api/types';
import MissionPage from './MissionPage';
import { MissionsBlock } from './MissionsBlock';

const mission = (o: Partial<MissionDetail> = {}): MissionDetail => ({
  id: 'ms_1', name: 'Dental meetings', status: 'running', endedReason: null, goal: '10 meetings booked by 4 November 2026',
  outcome: { kind: 'bookings', label: 'meetings booked' }, target: 10, deadline: '2026-11-04', audience: 'Dental clinics in Pune', audienceCap: 100, offer: '', agentId: 'ag_1',
  estimate: { basis: 'none', lines: ['I have no past results to base an estimate on yet.'] },
  progress: { people: 12, contacted: 9, replied: 3, booked: 1, stopped: 0, undelivered: 2, achieved: 1, target: 10, daysLeft: 2 },
  plan: { version: 1, goal: '10 meetings booked', steps: [{ text: 'Hello {first_name}', channel: 'email', after: 'right away' }], assumptions: [], changeIf: ['Nobody replies'] },
  board: [{ kind: 'decision', text: 'Mission approved: 10 meetings booked.', state: 'done', at: '2026-11-02T05:00:00.000Z' }],
  people: [{ id: 'l1', name: 'Clinic One', done: false, booked: true }],
  ...o,
});

function show(node: React.ReactNode, missions: Partial<NonNullable<ApiClient['missions']>>, at = '/missions/ms_1') {
  const api = { mode: 'mock', session: { getWorkspaceId: () => 'w1', subscribe: () => () => {} }, missions } as unknown as ApiClient;
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ApiProvider client={api}><MemoryRouter initialEntries={[at]}><Routes><Route path="/missions/:id" element={node} /><Route path="*" element={node} /></Routes></MemoryRouter></ApiProvider>
    </QueryClientProvider>,
  );
}

describe('missions on screen', () => {
  it('lists each mission with its goal and how far it is', async () => {
    show(<MissionsBlock />, { list: async () => [mission()] }, '/agents');
    const row = within(await screen.findByRole('list', { name: 'Missions' }));
    expect(row.getByRole('link', { name: 'Dental meetings' })).toHaveAttribute('href', '/missions/ms_1');
    expect(row.getByText('10 meetings booked by 4 November 2026')).toBeInTheDocument();
    expect(row.getByText('1 of 10')).toBeInTheDocument();
  });

  it('shows nothing at all when there are no missions', async () => {
    const list = vi.fn(async () => []);
    const { container } = show(<MissionsBlock />, { list }, '/agents');
    await waitFor(() => expect(list).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it('shows progress, the plan, the estimate and what happened, and can pause', async () => {
    const act = vi.fn(async () => mission({ status: 'paused' }));
    let current = mission();
    show(<MissionPage />, { get: async () => current, act: async (id, a) => { current = await act(); void id; void a; return current; } });
    expect(await screen.findByTestId('mission-achieved')).toHaveTextContent('1 of 10');
    expect(screen.getByText('Hello {first_name}')).toBeInTheDocument();
    expect(screen.getByText('2 people could not be reached')).toBeInTheDocument();
    expect(screen.getByText(/no past results/)).toBeInTheDocument();
    expect(screen.getByText('Mission approved: 10 meetings booked.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Resume' })).toBeInTheDocument());
  });

  it('shows a wording being tried, says when there is not enough data, and can undo it', async () => {
    const change = { id: 7, kind: 'wording' as const, message: 2, state: 'trying' as const, reason: 'Nobody replied', result: 'Not enough data yet: original 0 of 9 answered, new 0 of 4.', at: '2026-11-03T05:00:00.000Z', was: 'Old words', now: 'New words', canUndo: true };
    let current = mission({ changes: [change] });
    const undoChange = vi.fn(async (_id: string, _c: number) => { current = mission({ changes: [{ ...change, state: 'undone', canUndo: false, result: 'Undone by you.' }] }); return current; });
    show(<MissionPage />, { get: async () => current, undoChange });
    expect(await screen.findByText(/Not enough data yet/)).toBeInTheDocument();
    expect(screen.getByText('Being tried')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Undo new words for message 2' }));
    await waitFor(() => expect(screen.getByText('Undone')).toBeInTheDocument());
    expect(undoChange).toHaveBeenCalledWith('ms_1', 7);
    expect(screen.queryByRole('button', { name: /Undo new words/ })).not.toBeInTheDocument();
  });

  it('asks before stopping for good, and lets the owner mark a result that cannot be counted', async () => {
    const reviews = mission({ outcome: { kind: 'marked', label: 'reviews received' }, people: [{ id: 'l1', name: 'Clinic One', done: false, booked: false }] });
    const act = vi.fn(async () => reviews);
    const markDone = vi.fn(async () => reviews);
    show(<MissionPage />, { get: async () => reviews, act, markDone });
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    expect(act).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Yes, stop it' }));
    await waitFor(() => expect(act).toHaveBeenCalledWith('ms_1', 'stop'));
    fireEvent.click(screen.getByRole('button', { name: 'Mark done for Clinic One' }));
    await waitFor(() => expect(markDone).toHaveBeenCalledWith('ms_1', 'l1'));
  });

  it('offers no changes once a mission has ended, and says why it ended', async () => {
    show(<MissionPage />, { get: async () => mission({ status: 'ended', endedReason: 'deadline_passed' }) });
    expect(await screen.findByText(/deadline passed/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument();
  });
});
