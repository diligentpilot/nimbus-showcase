// The auth boundary. Routes and (later) workspace code depend on this interface only, so Supabase Auth (or any other
// identity provider) can replace the own-auth implementation in service.ts without touching callers.

export interface AuthUser {
  id: string;
  email: string;
  name: string | null;
  emailVerified: boolean;
}

export interface AuthSession {
  /** sha256(token) hex: the stored session id. Never the cookie value. */
  id: string;
  user: AuthUser;
  workspaceId: string | null;
  csrfToken: string;
  expiresAt: Date;
}

export type SignInResult =
  | { ok: true; token: string; session: AuthSession }
  | { ok: false; reason: 'invalid_credentials' | 'email_not_verified' };

export type SignUpResult = { ok: true } | { ok: false; reason: 'invalid_email' | 'weak_password'; message: string };
export type ResetResult = { ok: true } | { ok: false; reason: 'invalid_token' | 'weak_password'; message?: string };
export type VerifyResult = { ok: true } | { ok: false; reason: 'invalid_token' };

export interface AuthProvider {
  /** Never reveals whether the email already exists (the caller always answers the same way). */
  signUp(input: { email: string; password: string; name?: string; ip?: string }): Promise<SignUpResult>;
  signIn(input: { email: string; password: string; ip?: string; userAgent?: string }): Promise<SignInResult>;
  /** Resolve a raw session token; applies idle/absolute expiry and the sliding refresh. */
  authenticate(token: string | undefined | null): Promise<AuthSession | null>;
  signOut(token: string): Promise<void>;
  signOutAll(userId: string, reason?: string): Promise<number>;
  /** Always resolves the same way whether or not the email exists. */
  requestPasswordReset(email: string, ip?: string): Promise<void>;
  resetPassword(token: string, newPassword: string, ip?: string): Promise<ResetResult>;
  verifyEmail(token: string): Promise<VerifyResult>;
  workspacesFor(userId: string): Promise<{ id: string; name: string; role: string }[]>;
}

/** Outbound auth mail. The default implementation never sends: it records and logs (see mailer.ts). */
export interface AuthMail {
  kind: 'verify_email' | 'reset_password' | 'account_exists' | 'invite';
  to: string;
  subject: string;
  text: string;
  /** The action link inside the text, kept separately so tests and dry-run tooling can read it. */
  link?: string;
}
export interface AuthMailer {
  send(mail: AuthMail): Promise<void>;
}

/** Hook for unit 2.3. Until it is registered, POST /api/v1/auth/accept-invite answers 501. */
export interface InviteHook {
  accept(input: { token: string; user: AuthUser }): Promise<{ ok: true; workspaceId: string } | { ok: false; reason: string }>;
}
