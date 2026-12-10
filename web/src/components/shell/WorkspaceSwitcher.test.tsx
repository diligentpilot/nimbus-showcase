import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import { WorkspaceSwitcher } from './WorkspaceSwitcher';

function setup() {
  const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
  render(<ApiProvider client={client}><MemoryRouter><WorkspaceSwitcher /></MemoryRouter></ApiProvider>);
  return client;
}

describe('workspace switcher', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('lists workspaces and switches', async () => {
    const client = setup();
    await userEvent.click(await screen.findByRole('button', { name: /Switch business, current: Sharma Cooling/ }));
    expect(await screen.findByRole('menuitem', { name: /Sharma Cooling/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('menuitem', { name: /Verma Distributors/ }));
    await waitFor(() => expect(client.session.getWorkspaceId()).toBe('ws_verma'));
  });

  it('adds a business from a dialog with validation', async () => {
    const client = setup();
    await userEvent.click(await screen.findByRole('button', { name: /Switch business/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: /Add a business/ }));
    const dlg = await screen.findByRole('dialog', { name: 'Add a business' });
    await userEvent.click(screen.getByRole('button', { name: 'Add business' }));
    expect(dlg).toHaveTextContent('Add a business name to continue');
    await userEvent.type(screen.getByLabelText('Business name'), 'Lotus Interiors');
    await userEvent.click(screen.getByRole('button', { name: 'Add business' }));
    await waitFor(async () => expect((await client.workspaces.list()).map((w) => w.name)).toContain('Lotus Interiors'));
    await waitFor(() => expect(client.session.getWorkspaceId()).not.toMatch(/^ws_(sharma|verma)$/));
  });
});
