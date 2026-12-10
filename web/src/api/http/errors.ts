/** Typed errors for the real API client. The UI shows `message` as-is (forms, ErrorState), so every message is plain English. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** Field problems from a 400 `invalid` answer, already in plain words. */
  readonly details: string[];
  constructor(status: number, code: string, message: string, details: string[] = []) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** The backend has no endpoint for this yet. The UI shows the message in an ErrorState or form error. */
export class NotAvailableError extends ApiError {
  constructor(what: string) {
    super(501, 'not_available', `${what} is not available yet. It will work once the server supports it.`);
    this.name = 'NotAvailableError';
  }
}

const BY_CODE: Record<string, string> = {
  invalid_credentials: 'The email or password is not right. Check them and try again.',
  email_not_verified: 'Verify your email first. We sent you a link when you signed up.',
  unauthenticated: 'Your session has ended. Sign in again.',
  csrf: 'Your session changed. Reload the page and try again.',
  forbidden: 'You do not have permission to do that.',
  session_required: 'Sign in with your account to do that.',
  not_found: 'We could not find that. It may have been removed.',
  paused: 'Sending is paused for this workspace. Resume it first.',
  not_sent: 'The message was not sent. Review the conversation and try again.',
  disconnect_first: 'Disconnect the current WhatsApp connection first, then connect again.',
  secrets_locked: 'Saved keys cannot be changed on this server right now.',
  confirmation_required: 'Please confirm this change and try again.',
  default_workspace_uses_admin_settings: 'This workspace is managed by the server administrator.',
  smtp_not_supported: 'SMTP is not supported yet. Use EmailingAgents or Resend for email.',
  server_not_ready: 'Email cannot be connected on this server yet. Ask the person who runs it to finish the email setup.',
  no_steps: 'Add at least one step before starting this agent.',
  too_many_agents: 'You have reached the limit of agents for this workspace.',
  memory_full: 'Nimbus cannot remember more. Forget something first.',
  pairing_failed: 'WhatsApp could not start pairing. Try again in a moment.',
  send_failed: 'The test email could not be sent. Check the sender settings and try again.',
  unsupported_media_type: 'The server could not read that request.',
  email_mismatch: 'This invite was sent to a different email address, or your email is not verified yet.',
  consent_required: 'Choose how you know these people first.',
  invalid_consent: 'Choose how you know these people first.',
  empty_file: 'That file is empty. Choose a CSV with a header row and at least one person.',
  too_many_rows: 'That file has too many rows. Split it into files of up to 5000 people.',
  body_too_large: 'That file is too large. The limit is 5 MB.',
  payload_too_large: 'That is too much to send at once.',
  invalid_enrichment_settings: 'Check your business lookup limits and try again.',
  too_many_leads: 'You can look up at most 50 people at a time.',
  fact_not_found: 'We could not find that business detail anymore. Refresh and try again.',
  nothing_to_change: 'Nothing changed.',
};

const BY_STATUS = (status: number): string => {
  if (status === 429) return 'Too many tries. Wait a few minutes and try again.';
  if (status >= 500) return 'Something went wrong on our side. Try again in a moment.';
  if (status === 401) return BY_CODE.unauthenticated!;
  if (status === 403) return BY_CODE.forbidden!;
  if (status === 404) return BY_CODE.not_found!;
  return 'That did not work. Check the details and try again.';
};

const detailText = (d: unknown): string => {
  if (typeof d === 'string') return d;
  if (d && typeof d === 'object') { const o = d as Record<string, unknown>; const m = o.message ?? o.error ?? o.reason; if (typeof m === 'string') return m; }
  return '';
};

/** Turn a non-2xx JSON body (`{ error, message?, errors? }`) into an ApiError. */
export function errorFromResponse(status: number, body: unknown): ApiError {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  // Some answers carry `error: { code, message }` (assistant decisions) instead of a plain code string.
  const eo = b.error && typeof b.error === 'object' ? (b.error as Record<string, unknown>) : null;
  const code = typeof b.error === 'string' ? b.error : typeof eo?.code === 'string' ? eo.code : status === 429 ? 'rate_limited' : `http_${status}`;
  const details = Array.isArray(b.errors) ? b.errors.map(detailText).filter(Boolean) : [];
  const server = typeof b.message === 'string' ? b.message : typeof eo?.message === 'string' ? eo.message : typeof b.summary === 'string' ? b.summary : '';
  const linkProblem = status === 400 && /token|expired|link/.test(code) ? 'This link is no longer valid. Ask for a new one.' : '';
  const message = BY_CODE[code] ?? linkProblem;
  return new ApiError(status, code, message || (details.length ? details.join(' ') : '') || server || BY_STATUS(status), details);
}

export const networkError = () => new ApiError(0, 'network', 'We could not reach the server. Check your connection and try again.');
