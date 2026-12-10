import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import { ChatStoreProvider } from '@/components/chat/store-context';
import { AssistantPanelProvider } from '@/components/chat/panel-context';
import { TooltipProvider } from '@/components/ui/tooltip';
import HomePage from './HomePage';

const NOW = Date.now();
function setup() {
  const client = createMockClient({ latencyMs: 0, persist: false, now: NOW, chunkDelayMs: 0 });
  return render(
    <ApiProvider client={client}><TooltipProvider><MemoryRouter><ChatStoreProvider><AssistantPanelProvider><HomePage /></AssistantPanelProvider></ChatStoreProvider></MemoryRouter></TooltipProvider></ApiProvider>,
  );
}
const hm = (c: HTMLElement) => c.querySelector('.hm')!;

describe('Nimbus Home', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('arrival: greeting by name, one-sentence briefing, live status, one input, three chips; no chat engine yet', async () => {
    const { container } = setup();
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent(/^(Good morning|Good afternoon|Good evening|Quiet night), Priya\.$/);
    expect(hm(container)).toHaveAttribute('data-mode', 'arrive');
    expect(container.querySelector('.hm-gb p')).toHaveTextContent(/^(Since you were last here, .+|Nothing new since you were last here\.) (Four replies need you|One reply needs you)\.$/);
    expect(container.querySelector('.hm-live')).toHaveTextContent(/^2 agents running . \d+ repl(y|ies) waiting . Email not connected$/);
    expect(screen.getByPlaceholderText('Tell Nimbus what to do...')).toBeInTheDocument();
    expect(screen.getAllByRole('button').map((b) => b.textContent).filter((t) => /Go through it|Create an agent|Show replies/.test(t ?? ''))).toEqual(['Go through it', 'Create an agent', 'Show replies']);
    expect(container.querySelector('[aria-label="Conversation"]')).toBeNull(); // the thread (and its engine) is not mounted
    expect(screen.queryByText(/new chat/i)).toBeNull();
  });

  it('shrinks into conversation mode on a chip tap: compact header with status, thread, docked composer', async () => {
    const { container } = setup();
    await screen.findByRole('heading', { level: 1 });
    await userEvent.click(screen.getByRole('button', { name: 'Create an agent' }));
    expect(hm(container)).toHaveAttribute('data-mode', 'chat');
    expect(container.querySelector('.hm-cstat')).toHaveTextContent('Nimbus');
    expect(screen.getByPlaceholderText('Reply to Nimbus...')).toBeInTheDocument();
    expect(container.querySelector('.hm-gb')).toHaveAttribute('aria-hidden', 'true');
    // the lazy engine loads and renders the continuous thread: the user's sentence, then Nimbus' plan
    expect(await screen.findByText(/Reach out to my leads/, {}, { timeout: 5000 })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Looks right' }, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /new chat/i })).toBeNull();
  });

  it('shrinks on the first typed message too', async () => {
    const { container } = setup();
    await screen.findByRole('heading', { level: 1 });
    await userEvent.type(screen.getByPlaceholderText('Tell Nimbus what to do...'), 'what can you do{Enter}');
    expect(hm(container)).toHaveAttribute('data-mode', 'chat');
    await waitFor(() => expect(screen.getByPlaceholderText('Reply to Nimbus...')).toHaveValue(''));
  });

  it('a brand-new business is asked ONE question with three big options, and the input is focused', async () => {
    const client = createMockClient({ latencyMs: 0, persist: false, now: NOW, chunkDelayMs: 0 });
    const w = await client.workspaces.create('Lotus Interiors'); await client.workspaces.switchTo(w.id);
    const { container } = render(<ApiProvider client={client}><TooltipProvider><MemoryRouter><ChatStoreProvider><AssistantPanelProvider><HomePage /></AssistantPanelProvider></ChatStoreProvider></MemoryRouter></TooltipProvider></ApiProvider>);
    expect(await screen.findByRole('heading', { level: 1 }, { timeout: 4000 })).toHaveTextContent(/^Welcome, Priya\.$/);
    expect(container.querySelector('.hm-gb p')).toHaveTextContent('What do you want to do first?');
    expect(screen.getAllByRole('button').map((b) => b.textContent).filter((t) => /Reach out|Connect WhatsApp or email|Just look around/.test(t ?? ''))).toEqual(['Reach out to people', 'Connect WhatsApp or email', 'Just look around']);
    expect(screen.getByPlaceholderText('Tell Nimbus what to do...')).toHaveFocus();
    expect(container.querySelector('.hm-live')).toHaveTextContent('No agents running · WhatsApp and Email not connected');
  });
});
