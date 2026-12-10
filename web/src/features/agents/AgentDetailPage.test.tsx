import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import AgentDetailPage from './AgentDetailPage';

function setup(path = '/agents/a_ag1') {
  const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
  render(<ApiProvider client={client}><MemoryRouter initialEntries={[path]}><Routes><Route path="/agents/:id" element={<AgentDetailPage />} /></Routes></MemoryRouter></ApiProvider>);
  return client;
}

describe('Agent detail', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('overview: KPIs, chart, read-only flow map with counts, details and budget', async () => {
    setup();
    expect(await screen.findByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
    for (const l of ['Contacted today', 'Replies', 'Meetings', 'Spend (7 days)', 'Health']) expect(screen.getAllByText(l).length).toBeGreaterThan(0);
    expect(screen.getByRole('img', { name: /Last 14 days/ })).toBeInTheDocument();
    const flow = screen.getByRole('list', { name: 'How it works' });
    expect(within(flow).getAllByRole('listitem')).toHaveLength(6);
    expect(within(flow).getByRole('button', { name: /WhatsApp intro\s*38/ })).toBeInTheDocument();
    await userEvent.click(within(flow).getByRole('button', { name: /Voice call/ }));
    expect(screen.getByText(/17 people/)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Details' })).toHaveTextContent('Every day, 10 am to 6 pm IST');
    expect(screen.getByRole('progressbar', { name: 'Budget used today' })).toHaveAttribute('aria-valuenow', '43');
  });

  it('activity: each row has a Why? that opens the reason', async () => {
    setup('/agents/a_ag1?t=a');
    const why = await screen.findAllByRole('button', { name: 'Why?' });
    expect(why.length).toBeGreaterThanOrEqual(8);
    expect(why[0]).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(why[0]!);
    expect(why[0]).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/new lead from the website form/)).toBeVisible();
  });

  it('steps: add, edit, reorder and remove, then save into the mock layer', async () => {
    const client = setup('/agents/a_ag1?t=s');
    const user = userEvent.setup();
    expect(await screen.findByLabelText('Step 1 wording')).toHaveValue('When a new lead arrives, send a WhatsApp intro');
    const save = screen.getByRole('button', { name: 'Save changes' });
    expect(save).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Add step' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/empty step/);
    expect(save).toBeDisabled();
    await user.type(screen.getByLabelText('Step 5 wording'), 'Send a thank you email');
    await user.selectOptions(screen.getByLabelText('Step 5 type'), 'email');
    await user.click(screen.getByRole('button', { name: 'Remove step 4' }));
    await user.click(screen.getByRole('button', { name: 'Move step 3 up' }));
    expect(screen.getByLabelText('Step 2 wording')).toHaveValue('If still no reply in 2 days, send an email');
    expect(save).toBeEnabled();
    await user.click(save);
    await waitFor(async () => expect((await client.agents.get('a_ag1'))!.steps.map((s) => s.text)).toEqual(['When a new lead arrives, send a WhatsApp intro', 'If still no reply in 2 days, send an email', 'If no reply in 2 days, place a voice call', 'Send a thank you email']));
    expect((await client.agents.get('a_ag1'))!.steps[3]).toMatchObject({ kind: 'email' });
    expect(screen.getByRole('tab', { name: /Steps/ })).toHaveTextContent('4');
  });

  it('settings: schedule, stop rules and pause are saved', async () => {
    const client = setup('/agents/a_ag1?t=g');
    const user = userEvent.setup();
    await screen.findByLabelText(/^Goal/);
    await user.selectOptions(screen.getByLabelText('Days'), 'mon_sat');
    await user.click(screen.getByRole('switch', { name: 'They reply' }));
    await user.click(screen.getByRole('switch', { name: 'A meeting is booked' }));
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(async () => expect((await client.agents.get('a_ag1'))!.schedule).toBe('Monday to Saturday, 10 am to 6 pm IST'));
    expect((await client.agents.get('a_ag1'))!.stopRules).toEqual({ booked: false, optedOut: true, replied: true });
    await user.click(screen.getByRole('switch', { name: /^Pause/ }));
    await waitFor(async () => expect((await client.agents.get('a_ag1'))!.status).toBe('paused'));
    expect(await screen.findByRole('button', { name: /Resume/ })).toBeInTheDocument();
  });

  it('blocks a backwards schedule', async () => {
    setup('/agents/a_ag1?t=g');
    await screen.findByLabelText(/^Goal/);
    const from = screen.getByLabelText('From');
    await userEvent.clear(from);
    await userEvent.type(from, '19:00');
    expect(screen.getByRole('alert')).toHaveTextContent(/end time must be after/);
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
  });

  it('shows a friendly empty state for an unknown agent', async () => {
    setup('/agents/nope');
    expect(await screen.findByText('That agent is not here')).toBeInTheDocument();
  });
});
