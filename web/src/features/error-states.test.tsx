import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import AgentsPage from './agents/AgentsPage';
import InboxPage from './inbox/InboxPage';
import PeoplePage from './people/PeoplePage';

function failing() {
  const c = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
  const boom = async () => { throw new Error('down'); };
  c.agents.list = boom; c.agents.page = boom; c.contacts.list = boom; c.inbox.list = boom;
  return c;
}
const view = (el: React.ReactElement) => render(<ApiProvider client={failing()}><MemoryRouter>{el}</MemoryRouter></ApiProvider>);

describe('error states with retry', () => {
  it('Agents', async () => { view(<AgentsPage />); expect(await screen.findByText('Agents could not load', undefined, { timeout: 4000 })).toBeInTheDocument(); expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument(); });
  it('People', async () => { view(<PeoplePage />); expect(await screen.findByText('People could not load', undefined, { timeout: 4000 })).toBeInTheDocument(); expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument(); });
  it('Inbox', async () => { view(<InboxPage />); expect(await screen.findByText('Conversations could not load', undefined, { timeout: 4000 })).toBeInTheDocument(); expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument(); });
});
