import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import { ForgotPage, InvitePage, ResetPage, SignInPage, SignUpPage } from './AuthPages';

function setup(url: string) {
  const client = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
  render(
    <ApiProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path="/signin" element={<SignInPage />} /><Route path="/signup" element={<SignUpPage />} /><Route path="/forgot" element={<ForgotPage />} />
          <Route path="/reset" element={<ResetPage />} /><Route path="/invite/:token" element={<InvitePage />} />
          <Route path="/" element={<p>Home reached</p>} /><Route path="/onboarding" element={<p>Home reached</p>} />
        </Routes>
      </MemoryRouter>
    </ApiProvider>,
  );
  return client;
}

describe('auth screens', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('sign in validates then signs in', async () => {
    setup('/signin');
    await userEvent.clear(screen.getByLabelText('Email'));
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(screen.getByText('Enter your email address')).toBeInTheDocument();
    expect(screen.getByText('Enter your password')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Email'), 'priya@sharmacooling.example');
    await userEvent.type(screen.getByLabelText('Password'), 'whatever1');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Home reached')).toBeInTheDocument();
  });

  it('sign up checks every field and lands on Nimbus', async () => {
    setup('/signup');
    await userEvent.click(screen.getByRole('button', { name: 'Get started' }));
    expect(screen.getByText('Enter your name')).toBeInTheDocument();
    expect(screen.getByText('Enter your business name')).toBeInTheDocument();
    expect(screen.getByText('Enter your email address')).toBeInTheDocument();
    expect(screen.getByText('Enter a password')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Your name'), 'Asha Rao');
    await userEvent.type(screen.getByLabelText('Business name'), 'Rao Interiors');
    await userEvent.type(screen.getByLabelText('Email'), 'asha@raointeriors.example');
    await userEvent.type(screen.getByLabelText('Password'), 'short');
    expect(screen.getByText('Use at least 8 characters')).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText('Password'));
    await userEvent.type(screen.getByLabelText('Password'), 'longenough1');
    await userEvent.click(screen.getByRole('button', { name: 'Get started' }));
    expect(await screen.findByText('Home reached')).toBeInTheDocument();
  });

  it('forgot password confirms without revealing whether the address exists', async () => {
    setup('/forgot');
    await userEvent.type(screen.getByLabelText('Email'), 'nope');
    await userEvent.click(screen.getByRole('button', { name: 'Send reset link' }));
    expect(screen.getByText('Enter a valid email address')).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText('Email'));
    await userEvent.type(screen.getByLabelText('Email'), 'someone@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Send reset link' }));
    expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeInTheDocument();
    expect(screen.getByText(/If someone@example.com has an account/)).toBeInTheDocument();
  });

  it('reset requires matching passwords and shows an expired link', async () => {
    setup('/reset?token=expired');
    await userEvent.type(screen.getByLabelText('New password'), 'newpass123');
    await userEvent.type(screen.getByLabelText('Confirm new password'), 'different1');
    await userEvent.click(screen.getByRole('button', { name: 'Update password' }));
    expect(screen.getByText('The two passwords do not match')).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText('Confirm new password'));
    await userEvent.type(screen.getByLabelText('Confirm new password'), 'newpass123');
    await userEvent.click(screen.getByRole('button', { name: 'Update password' }));
    expect(await screen.findByText(/reset link has expired/)).toBeInTheDocument();
  });

  it('accept invite shows the workspace and joins', async () => {
    setup('/invite/abc123');
    expect(await screen.findByRole('heading', { name: 'Join Sharma Cooling' })).toBeInTheDocument();
    expect(screen.getByLabelText('Email')).toHaveAttribute('readonly');
    await userEvent.type(screen.getByLabelText('Your name'), 'Asha Rao');
    await userEvent.type(screen.getByLabelText('Password'), 'longenough1');
    await userEvent.click(screen.getByRole('button', { name: 'Join team' }));
    await waitFor(() => expect(screen.getByText('Home reached')).toBeInTheDocument());
  });

  it('accept invite handles an invalid token', async () => {
    setup('/invite/expired');
    expect(await screen.findByRole('heading', { name: 'This invite cannot be used' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to sign in' })).toHaveAttribute('href', '/signin');
  });
});
