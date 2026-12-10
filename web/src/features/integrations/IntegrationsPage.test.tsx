import { ApiError } from '@/api/http/errors';
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import type { ApiClient } from '@/api/client';
import IntegrationsPage from './IntegrationsPage';

function setup(patch?: (c: ApiClient) => void) {
  const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
  patch?.(client);
  render(<ApiProvider client={client}><MemoryRouter><IntegrationsPage /></MemoryRouter></ApiProvider>);
  return client;
}

describe('Integrations page', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('shows WhatsApp, Email and Voice tiles with status', async () => {
    setup();
    const wa = await screen.findByRole('region', { name: 'WhatsApp' });
    expect(within(wa).getByText('Connected')).toBeInTheDocument();
    expect(within(wa).getByRole('button', { name: 'Manage' })).toBeInTheDocument();
    const em = screen.getByRole('region', { name: 'Email' });
    expect(within(em).getByText('Not connected')).toBeInTheDocument();
    const vo = screen.getByRole('region', { name: 'Voice calls' });
    expect(within(vo).getByText('Managed by us')).toBeInTheDocument();
  });

  it('voice drawer is read-only', async () => {
    setup();
    await userEvent.click(await screen.findByRole('button', { name: 'View details' }));
    const dr = await screen.findByRole('dialog');
    expect(within(dr).queryAllByRole('textbox')).toHaveLength(0);
    expect(within(dr).getByRole('button', { name: 'Message our team' })).toBeInTheDocument();
  });

  it('unit 7.1: the voice drawer lists the voice agents our team set up, read only, with Ask our team', async () => {
    setup((c) => {
      const real = c.channels.get.bind(c.channels);
      c.channels.get = async () => {
        const s = await real();
        return { ...s, voice: { managed: true, status: 'Good', number: '+91••••3210', callsToday: 3, state: 'ready', profile: { name: 'Hindi reminder', numberMasked: '+91••••3210' }, lastCall: null, lastFailure: null,
          profiles: [{ name: 'Hindi reminder', number: '+91••••3210', isDefault: true, purpose: ['reminders'] }, { name: 'Sales', number: '+91••••9999', isDefault: false, purpose: [] }] } };
      };
    });
    const vo = await screen.findByRole('region', { name: 'Voice calls' });
    expect(within(vo).getByText('Connected: Hindi reminder · +91••••3210')).toBeInTheDocument();
    await userEvent.click(within(vo).getByRole('button', { name: 'View details' }));
    const dr = await screen.findByRole('dialog');
    expect(within(dr).queryAllByRole('textbox')).toHaveLength(0);
    expect(within(dr).getByLabelText('Voice agents').querySelectorAll('li')).toHaveLength(2);
    expect(within(dr).getByText(/Default/)).toBeInTheDocument();
  });

  it('QR pairing goes not connected, waiting, connected', async () => {
    const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
    await client.channels.disconnect('whatsapp');
    render(<ApiProvider client={client}><MemoryRouter><IntegrationsPage /></MemoryRouter></ApiProvider>);
    const wa = await screen.findByRole('region', { name: 'WhatsApp' });
    await waitFor(() => expect(within(wa).getByText('Not connected')).toBeInTheDocument());
    await userEvent.click(within(wa).getByRole('button', { name: 'Connect' }));
    const dr = await screen.findByRole('dialog');
    expect(within(dr).getByText('Not connected', { selector: 'p' })).toBeInTheDocument();
    await userEvent.click(within(dr).getByRole('button', { name: 'Show QR code' }));
    expect(await within(dr).findByText('Waiting for you to scan')).toBeInTheDocument();
    await userEvent.click(within(dr).getByRole('button', { name: /Simulate scan/ }));
    // success closes the drawer and the tile says so (no second click needed)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(within(await screen.findByRole('region', { name: 'WhatsApp' })).getByText('Connected')).toBeInTheDocument();
  });

  it('validates the Business API form, then connects', async () => {
    const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
    await client.channels.disconnect('whatsapp');
    render(<ApiProvider client={client}><MemoryRouter><IntegrationsPage /></MemoryRouter></ApiProvider>);
    const wa = await screen.findByRole('region', { name: 'WhatsApp' });
    await waitFor(() => expect(within(wa).getByText('Not connected')).toBeInTheDocument());
    await userEvent.click(within(wa).getByRole('button', { name: 'Connect' }));
    const dr = await screen.findByRole('dialog');
    await userEvent.click(within(dr).getByRole('button', { name: 'Business API' }));
    await userEvent.click(within(dr).getByRole('button', { name: 'Save and connect' }));
    expect(within(dr).getByText('Add the phone number ID to continue')).toBeInTheDocument();
    expect(within(dr).getByText('Add the access token to continue')).toBeInTheDocument();
    await userEvent.type(within(dr).getByLabelText(/Phone number ID/), '109876543210987');
    await userEvent.type(within(dr).getByLabelText(/Access token/), 'mock-token-value-0000000000');
    await userEvent.click(within(dr).getByRole('button', { name: 'Save and connect' }));
    await waitFor(async () => expect((await client.channels.get()).whatsapp).toMatchObject({ status: 'connected', mode: 'api', tokenSaved: true }));
    expect(JSON.stringify(await client.channels.get())).not.toContain('mock-token-value');
  });

  it('email drawer: defaults to Google, hides Resend for new connections, auto-detects MX, shows app password steps & privacy notice, and connects', async () => {
    const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
    client.channels.detectEmailProvider = async (email) =>
      email.endsWith('@zoho-demo.example.com') ? { provider: 'zoho', mxHosts: ['mx.zoho.in'] }
      : email.endsWith('@nomail.test') ? { provider: 'none', mxHosts: [] }
      : { provider: 'google', mxHosts: ['aspmx.l.google.com'] };

    render(<ApiProvider client={client}><MemoryRouter><IntegrationsPage /></MemoryRouter></ApiProvider>);
    const em = await screen.findByRole('region', { name: 'Email' });
    await userEvent.click(within(em).getByRole('button', { name: 'Connect' }));
    const dr = await screen.findByRole('dialog');
    const service = within(dr).getByLabelText('Service') as HTMLSelectElement;
    expect(service.value).toBe('google');
    expect([...service.options].map((o) => o.textContent)).toEqual(['Google', 'Zoho', 'EmailingAgents']);
    expect(within(dr).getByText(/read all incoming mail/i)).toBeInTheDocument();

    // No MX records shows guidance + EmailingAgents quick alternative
    await userEvent.type(within(dr).getByLabelText(/Email address/), 'hi@nomail.test');
    await userEvent.tab();
    await waitFor(() => expect(within(dr).getByText(/no mail records/i)).toBeInTheDocument());

    // Zoho MX auto-preselects Zoho
    await userEvent.clear(within(dr).getByLabelText(/Email address/));
    await userEvent.type(within(dr).getByLabelText(/Email address/), 'sales@zoho-demo.example.com');
    await userEvent.tab();
    await waitFor(() => expect(service.value).toBe('zoho'));

    await userEvent.type(within(dr).getByLabelText(/Sender name/), 'Acme Sales');
    await userEvent.type(within(dr).getByLabelText(/App password/), 'mock-app-pass-1234');
    await userEvent.click(within(dr).getByRole('button', { name: 'Save and connect' }));
    await waitFor(async () => expect((await client.channels.get()).email).toMatchObject({ connected: true, provider: 'zoho', fromEmail: 'sales@zoho-demo.example.com' }));
    expect(JSON.stringify(await client.channels.get())).not.toContain('mock-app-pass-1234');
  });

  it('email drawer: EmailingAgents still validates, connects with a key used once, and sends a mock test', async () => {
    const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
    render(<ApiProvider client={client}><MemoryRouter><IntegrationsPage /></MemoryRouter></ApiProvider>);
    const em = await screen.findByRole('region', { name: 'Email' });
    await userEvent.click(within(em).getByRole('button', { name: 'Connect' }));
    const dr = await screen.findByRole('dialog');
    const service = within(dr).getByLabelText('Service') as HTMLSelectElement;
    await userEvent.selectOptions(service, 'emailingagents');
    expect(service.value).toBe('emailingagents');
    expect(within(dr).queryByLabelText('Sender name')).toBeNull(); // EmailingAgents: only the key and an optional inbox name
    expect(within(dr).getByText('used once, not stored')).toBeInTheDocument();
    expect(within(dr).getByRole('button', { name: 'Send test email' })).toBeDisabled();
    await userEvent.click(within(dr).getByRole('button', { name: 'Connect email' }));
    expect(within(dr).getByText('Paste your EmailingAgents API key to continue')).toBeInTheDocument();
    await userEvent.type(within(dr).getByLabelText(/API key/), 'not-a-key');
    await userEvent.click(within(dr).getByRole('button', { name: 'Connect email' }));
    expect(within(dr).getByText(/Keys start with am_/)).toBeInTheDocument();
    await userEvent.clear(within(dr).getByLabelText(/API key/));
    await userEvent.type(within(dr).getByLabelText(/API key/), 'am_mock_org_key_000000');
    await userEvent.type(within(dr).getByLabelText(/Inbox name/), 'hello');
    await userEvent.click(within(dr).getByRole('button', { name: 'Connect email' }));
    await waitFor(async () => expect((await client.channels.get()).email).toMatchObject({ connected: true, provider: 'emailingagents', fromEmail: 'hello@agents.example.com' }));
    expect(JSON.stringify(await client.channels.get())).not.toContain('am_mock_org_key');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull()); // connected: the drawer closes by itself
    await userEvent.click(within(await screen.findByRole('region', { name: 'Email' })).getByRole('button', { name: 'Manage' }));
    const mdr = await screen.findByRole('dialog');
    expect(within(mdr).getByText('hello@agents.example.com')).toBeInTheDocument();
    const send = await within(mdr).findByRole('button', { name: 'Send test email' });
    await waitFor(() => expect(send).toBeEnabled());
    await userEvent.type(screen.getByLabelText('Send a test email'), 'me@example.com');
    await userEvent.click(send);
    await waitFor(async () => expect((await client.channels.get()).email.lastTest).toBe('me@example.com'));
  });

  it('email drawer: a wrong key shows its plain-English error next to the key field', async () => {
    const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
    client.channels.saveEmail = async () => { throw new ApiError(400, 'invalid_key', 'EmailingAgents did not accept that key.'); };
    render(<ApiProvider client={client}><MemoryRouter><IntegrationsPage /></MemoryRouter></ApiProvider>);
    await userEvent.click(within(await screen.findByRole('region', { name: 'Email' })).getByRole('button', { name: 'Connect' }));
    const dr = await screen.findByRole('dialog');
    await userEvent.selectOptions(within(dr).getByLabelText('Service'), 'emailingagents');
    await userEvent.type(within(dr).getByLabelText(/API key/), 'am_wrong_key_0000000');
    await userEvent.click(within(dr).getByRole('button', { name: 'Connect email' }));
    expect(await within(dr).findByText('EmailingAgents did not accept that key.')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('email drawer: existing Resend connection still works when managed', async () => {
    const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
    await client.channels.saveEmail({ provider: 'resend', secret: 'mock-key', fromName: 'Sharma Cooling', fromEmail: 'hello@sharmacooling.example' });
    render(<ApiProvider client={client}><MemoryRouter><IntegrationsPage /></MemoryRouter></ApiProvider>);
    await userEvent.click(within(await screen.findByRole('region', { name: 'Email' })).getByRole('button', { name: 'Manage' }));
    const dr = await screen.findByRole('dialog');
    expect(within(dr).getByLabelText('From address')).toHaveValue('hello@sharmacooling.example');
    await userEvent.click(within(dr).getByRole('button', { name: 'Save' }));
    await waitFor(async () => expect((await client.channels.get()).email).toMatchObject({ connected: true, provider: 'resend', fromEmail: 'hello@sharmacooling.example' }));
  });

  it('shows an error state with retry when channels fail to load', async () => {
    let fail = true;
    setup((c) => { const orig = c.channels.get.bind(c.channels); c.channels.get = async () => { if (fail) throw new Error('down'); return orig(); }; });
    expect(await screen.findByText('Integrations could not load', undefined, { timeout: 4000 })).toBeInTheDocument();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('region', { name: 'WhatsApp' })).toBeInTheDocument();
  });
});
