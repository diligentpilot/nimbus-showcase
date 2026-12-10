import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, RouterProvider, Routes, createMemoryRouter, useLocation } from 'react-router-dom';
import { routes as appRoutes } from '@/routes';
import { ApiProvider } from '@/api/provider';
import { createHttpClient } from '@/api/http';
import { FirstRunPage, InvitePage, SignInPage, SignUpPage } from './AuthPages';
import { readReturnTo, safeNext } from './return-to';

type Reply = { status?: number; body?: unknown };
let routes: Record<string, Reply | (() => Reply)>;
let calls: string[];
const ME = (over: Record<string, unknown> = {}) => ({ user: { id: 'u1', name: 'Asha', email: 'asha@x.test' }, workspaces: [{ id: 'ws_1', name: 'Own Co', status: 'active', role: 'owner' }], activeWorkspaceId: 'ws_1', csrfToken: 'tok', ...over });
const fake: typeof fetch = async (input, init) => {
  const key = `${init?.method ?? 'GET'} ${String(input).replace('/api/v1', '')}`;
  calls.push(key);
  const r = routes[key]; const out = typeof r === 'function' ? r() : r;
  return out ? new Response(JSON.stringify(out.body ?? {}), { status: out.status ?? 200 }) : new Response('{"error":"not_found"}', { status: 404 });
};
const client = (pending: string | null = null) => createHttpClient({ fetch: fake, pendingStore: { get: () => pending, set: (v) => { pending = v; } } });
const Where = () => { const l = useLocation(); return <p data-testid="where">{l.pathname}{l.search}</p>; };

function setup(url: string, c = client()) {
  render(
    <ApiProvider client={c}>
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path="/accept-invite" element={<InvitePage />} /><Route path="/signin" element={<><SignInPage /><Where /></>} /><Route path="/signup" element={<><SignUpPage /><Where /></>} />
          <Route path="/first-run" element={<FirstRunPage />} /><Route path="/onboarding" element={<p>Home reached</p>} /><Route path="/" element={<p>Home reached</p>} />
        </Routes>
      </MemoryRouter>
    </ApiProvider>,
  );
  return c;
}
const TOKEN = 'invite-token-0123456789abcdef';

describe('accept invite (real mode)', () => {
  beforeEach(() => { window.localStorage.clear(); calls = []; routes = { 'GET /auth/me': { status: 401, body: { error: 'unauthenticated' } } }; });

  it('signed out: offers sign in and sign up that come back to the invite afterwards', async () => {
    setup(`/accept-invite?token=${TOKEN}`);
    expect(await screen.findByRole('heading', { name: 'You have been invited' })).toBeInTheDocument();
    const back = encodeURIComponent(`/accept-invite?token=${TOKEN}`);
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', `/signin?next=${back}`);
    expect(screen.getByRole('link', { name: 'Create an account' })).toHaveAttribute('href', `/signup?next=${back}`);
    await waitFor(() => expect(readReturnTo()).toBe(`/accept-invite?token=${TOKEN}`)); // survives the verify-email round trip
  });

  it('sign in with ?next goes back to the invite page, and sign up for an invite does not ask for a business name', async () => {
    const back = `/accept-invite?token=${TOKEN}`;
    routes['POST /auth/signin'] = { body: ME({ workspaces: [], activeWorkspaceId: null }) };
    setup(`/signin?next=${encodeURIComponent(back)}`);
    expect(screen.getByText('Sign in with the email address your invite was sent to.')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Email'), 'asha@x.test');
    await userEvent.type(screen.getByLabelText('Password'), 'longenough1');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    // back on the invite page (not Home, and no workspace was created on the way)
    expect(await screen.findByRole('heading', { name: 'Join a team' })).toBeInTheDocument();
    expect(calls.some((c) => c === 'POST /workspaces')).toBe(false);
  });

  it('sign up with an invite link hides the business name and keeps the way back', async () => {
    routes['POST /auth/signup'] = { status: 202, body: { ok: true } };
    setup(`/signup?next=${encodeURIComponent(`/accept-invite?token=${TOKEN}`)}`);
    expect(screen.queryByLabelText('Business name')).toBeNull();
    await userEvent.type(screen.getByLabelText('Your name'), 'Asha');
    await userEvent.type(screen.getByLabelText('Email'), 'asha@x.test');
    await userEvent.type(screen.getByLabelText('Password'), 'longenough1');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    const go = await screen.findByRole('link', { name: 'Go to sign in' });
    expect(go.getAttribute('href')).toBe(`/signin?next=${encodeURIComponent(`/accept-invite?token=${TOKEN}`)}`);
  });

  it('signed in: accepts the invite, switches to the invited workspace and goes Home', async () => {
    routes['GET /auth/me'] = () => ({ body: ME(calls.includes('POST /auth/accept-invite') ? { workspaces: [{ id: 'ws_2', name: 'Invited Co', status: 'active', role: 'member' }], activeWorkspaceId: 'ws_2' } : {}) });
    routes['POST /auth/accept-invite'] = { body: { ok: true, workspaceId: 'ws_2' } };
    routes['POST /workspaces/ws_2/switch'] = { body: { ok: true, activeWorkspaceId: 'ws_2', role: 'member' } };
    const c = setup(`/accept-invite?token=${TOKEN}`);
    expect(await screen.findByText(/You are signed in as asha@x.test/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Accept invite' }));
    expect(await screen.findByText('Home reached')).toBeInTheDocument();
    expect(calls.filter((x) => x === 'POST /auth/accept-invite')).toHaveLength(1);
    expect(c.session.getWorkspaceId()).toBe('ws_2');
  });

  it('signed in as a different email: explains it clearly and offers another account', async () => {
    routes['GET /auth/me'] = { body: ME() };
    routes['POST /auth/accept-invite'] = { status: 400, body: { error: 'email_mismatch' } };
    routes['POST /auth/signout'] = { body: { ok: true } };
    setup(`/accept-invite?token=${TOKEN}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Accept invite' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('different email address');
    expect(alert).toHaveTextContent('asha@x.test');
    expect(screen.queryByText('Home reached')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Use a different account' }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(`/signin?next=${encodeURIComponent(`/accept-invite?token=${TOKEN}`)}`));
  });

  it('an expired or used invite says so and does not offer to retry', async () => {
    routes['GET /auth/me'] = { body: ME() };
    routes['POST /auth/accept-invite'] = { status: 400, body: { error: 'invalid_token' } };
    setup(`/accept-invite?token=${TOKEN}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Accept invite' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer valid');
    expect(screen.queryByRole('button', { name: 'Accept invite' })).toBeNull();
  });

  it('a link without a token cannot be used', async () => {
    setup('/accept-invite');
    expect(await screen.findByRole('heading', { name: 'This invite cannot be used' })).toBeInTheDocument();
  });

  it('only same-app paths are accepted as a way back', () => {
    expect(safeNext('/accept-invite?token=abc')).toBe('/accept-invite?token=abc');
    for (const bad of ['//evil.example', 'https://evil.example', '/\\evil', 'javascript:alert(1)', '', null]) expect(safeNext(bad as string | null)).toBeNull();
  });
});

describe('first run: business name', () => {
  beforeEach(() => { window.localStorage.clear(); calls = []; });

  it('asks only for the business name, prefilled from sign-up, creates the workspace and continues', async () => {
    let made = false;
    routes = {
      'GET /auth/me': () => ({ body: ME(made ? {} : { workspaces: [], activeWorkspaceId: null }) }),
      'POST /workspaces': () => { made = true; return { status: 201, body: { workspace: { id: 'ws_1', name: 'Rao Interiors', status: 'active', role: 'owner' } } }; },
      'POST /workspaces/ws_1/switch': { body: { ok: true, activeWorkspaceId: 'ws_1', role: 'owner' } },
    };
    setup('/first-run', client('Rao Interiors'));
    const input = await screen.findByLabelText('Business name');
    expect(input).toHaveValue('Rao Interiors');
    expect(screen.getAllByRole('textbox')).toHaveLength(1); // nothing else is asked
    await userEvent.click(screen.getByRole('button', { name: 'Get started' }));
    expect(await screen.findByText('Home reached')).toBeInTheDocument();
    expect(calls).toContain('POST /workspaces');
  });

  it('starts empty when the sign-up name was lost, and insists on a name', async () => {
    routes = { 'GET /auth/me': { body: ME({ workspaces: [], activeWorkspaceId: null }) } };
    setup('/first-run', client(null));
    const input = await screen.findByLabelText('Business name');
    expect(input).toHaveValue('');
    await userEvent.click(screen.getByRole('button', { name: 'Get started' }));
    expect(screen.getByText('Enter your business name')).toBeInTheDocument();
    expect(calls).not.toContain('POST /workspaces');
  });

  it('someone who already has a workspace is sent Home instead', async () => {
    routes = { 'GET /auth/me': { body: ME() } };
    setup('/first-run');
    expect(await screen.findByText('Home reached')).toBeInTheDocument();
  });
});

describe('route guard', () => {
  it('a signed-in person with no workspace is taken to the first-run screen from any app page', async () => {
    window.localStorage.clear(); calls = [];
    routes = { 'GET /auth/me': { body: ME({ workspaces: [], activeWorkspaceId: null }) } };
    const router = createMemoryRouter(appRoutes, { initialEntries: ['/people'] });
    render(<ApiProvider client={client('Rao Interiors')}><RouterProvider router={router} /></ApiProvider>);
    expect(await screen.findByRole('heading', { name: 'Name your business' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/first-run');
  });
});
