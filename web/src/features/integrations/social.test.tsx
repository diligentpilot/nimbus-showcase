import { replyNote } from '../inbox/logic';
import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import IntegrationsPage from './IntegrationsPage';

const open = () => {
  const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
  render(<ApiProvider client={client}><MemoryRouter><IntegrationsPage /></MemoryRouter></ApiProvider>);
  return client;
};

describe('Instagram and Facebook', () => {
  it('are two cards in the same grid as the other channels, each connected by signing in', async () => {
    open();
    const insta = await screen.findByRole('region', { name: 'Instagram' });
    const fb = screen.getByRole('region', { name: 'Facebook' });
    expect(insta.parentElement).toBe(screen.getByRole('region', { name: 'WhatsApp' }).parentElement);
    expect(fb.parentElement).toBe(insta.parentElement);
    await waitFor(() => expect(within(insta).getByText('Not connected')).toBeInTheDocument());
    expect(insta.querySelector('input')).toBeNull();
    expect(insta.textContent).not.toMatch(/zernio|api key|social/i);
    await userEvent.click(within(insta).getByRole('button', { name: 'Connect' }));
    expect(await within(insta).findByText(/@sharma/i)).toBeInTheDocument();
    expect(within(insta).getByText('Connected')).toBeInTheDocument();
    expect(within(fb).getByText('Not connected')).toBeInTheDocument();
    await userEvent.click(within(insta).getByRole('button', { name: 'Disconnect' }));
    expect(await within(insta).findByText('Not connected')).toBeInTheDocument();
  });
});

describe('replying to a social person', () => {
  it('warns that a reply to a comment is public, and says nothing for other channels', () => {
    expect(replyNote({ channel: 'facebook' })).toMatch(/public/);
    expect(replyNote({ channel: 'instagram' })).toMatch(/public/);
    expect(replyNote({ channel: 'email' })).toBeNull();
  });
});
