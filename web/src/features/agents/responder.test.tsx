import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import AgentDetailPage from './AgentDetailPage';
import { agentKpis, templateLabel } from './logic';

const client = () => createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
function show(api: ReturnType<typeof client>, path: string) {
  render(<ApiProvider client={api}><MemoryRouter initialEntries={[path]}><Routes><Route path="/agents/:id" element={<AgentDetailPage />} /></Routes></MemoryRouter></ApiProvider>);
}

describe('a responder agent', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('is offered as a template and counts answers in its own words', async () => {
    const api = client();
    expect((await api.agents.templates()).map((t) => t.id)).toContain('responder');
    const a = await api.agents.create({ name: 'Responder', template: 'responder' });
    expect(a).toMatchObject({ steps: [], channels: ['whatsapp', 'email'], autonomy: 'acts_alone', replies: { audience: 'everyone' } });
    expect(templateLabel('responder')).toBe('Responder');
    expect(agentKpis(a).map((k) => k.label)).toEqual(['People answered today', 'Messages received', 'Waiting for you', 'Meetings', 'Health']);
  });

  it('shows no steps, step map or daily budget, and saves who it answers', async () => {
    const api = client();
    const a = await api.agents.create({ name: 'Responder', template: 'responder' });
    show(api, `/agents/${a.id}`);
    expect(await screen.findByRole('tab', { name: 'Overview' })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Steps/ })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Budget today' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'How it works' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Details' })).toHaveTextContent('Anyone who writes');
    await userEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(screen.queryByLabelText('Daily budget', { exact: false })).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText('Who it answers'), 'contacts');
    await userEvent.type(screen.getByLabelText(/How to answer/), 'Be brief.');
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(async () => expect((await api.agents.get(a.id))!.replies).toMatchObject({ audience: 'contacts', instructions: 'Be brief.' }));
  });

  it('other agents have an "Answer replies" switch, off until switched on', async () => {
    const api = client();
    show(api, '/agents/a_ag1?t=g');
    const sw = await screen.findByRole('switch', { name: /Answer replies/ });
    expect(sw).not.toBeChecked();
    expect(screen.queryByLabelText(/How to answer/)).toBeNull();
    await userEvent.click(sw);
    await userEvent.type(screen.getByLabelText(/How to answer/), 'About their quote.');
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(async () => expect((await api.agents.get('a_ag1'))!.replies).toMatchObject({ enabled: true, instructions: 'About their quote.' }));
  });
});
