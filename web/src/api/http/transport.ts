import { ApiError, errorFromResponse, networkError } from './errors';

export interface TransportOptions {
  /** Defaults to '/api/v1' (same origin). */
  baseUrl?: string;
  /** Injected in tests. Defaults to the global fetch, looked up on every call. */
  fetch?: typeof fetch;
}

export interface Transport {
  get<T = any>(path: string, query?: Record<string, string | number | undefined>): Promise<T>;
  post<T = any>(path: string, body?: unknown): Promise<T>;
  put<T = any>(path: string, body?: unknown): Promise<T>;
  patch<T = any>(path: string, body?: unknown): Promise<T>;
  del<T = any>(path: string): Promise<T>;
  /** POST that answers with a live body (server-sent events). Non-2xx answers throw ApiError like the JSON methods; a failed request that was aborted rethrows the abort. */
  stream(path: string, body: unknown, signal?: AbortSignal): Promise<Response>;
  /** The per-session CSRF token (from sign-in or /auth/me), sent as X-CSRF-Token on every mutation. */
  setCsrf(token: string | null): void;
  /** Called once when a mutation fails with 403 csrf: fetch a fresh token (and call setCsrf), then the request is retried once. */
  onCsrfExpired(refresh: () => Promise<void>): void;
}

const qs = (q?: Record<string, string | number | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q ?? {})) if (v !== undefined && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

/** JSON-only fetch wrapper: cookie session (credentials: include), CSRF header on mutations, typed errors. */
export function createTransport(opts: TransportOptions = {}): Transport {
  const base = (opts.baseUrl ?? '/api/v1').replace(/\/+$/, '');
  let csrf: string | null = null;
  let refresh: (() => Promise<void>) | null = null;

  async function send(method: string, path: string, body: unknown, retried = false): Promise<any> {
    const mutating = method !== 'GET';
    const headers: Record<string, string> = { Accept: 'application/json' };
    let payload: string | undefined;
    if (mutating && method !== 'DELETE') { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body ?? {}); }
    if (mutating && csrf) headers['X-CSRF-Token'] = csrf;
    let res: Response;
    try {
      res = await (opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a)))(`${base}${path}`, { method, headers, body: payload, credentials: 'include' });
    } catch { throw networkError(); }
    let data: unknown = null;
    const text = await res.text().catch(() => '');
    if (text) { try { data = JSON.parse(text); } catch { data = null; } }
    if (res.ok) return data ?? {};
    const err = errorFromResponse(res.status, data);
    if (mutating && !retried && err.status === 403 && err.code === 'csrf' && refresh) {
      try { await refresh(); } catch { throw err; }
      return send(method, path, body, true);
    }
    throw err;
  }

  async function sendStream(path: string, body: unknown, signal: AbortSignal | undefined, retried = false): Promise<Response> {
    const headers: Record<string, string> = { Accept: 'text/event-stream', 'Content-Type': 'application/json' };
    if (csrf) headers['X-CSRF-Token'] = csrf;
    let res: Response;
    try {
      res = await (opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a)))(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}), credentials: 'include', signal });
    } catch (e) { if (signal?.aborted) throw e; throw networkError(); }
    if (res.ok) return res;
    let data: unknown = null;
    const text = await res.text().catch(() => '');
    if (text) { try { data = JSON.parse(text); } catch { data = null; } }
    const err = errorFromResponse(res.status, data);
    if (!retried && err.status === 403 && err.code === 'csrf' && refresh) {
      try { await refresh(); } catch { throw err; }
      return sendStream(path, body, signal, true);
    }
    throw err;
  }

  return {
    stream: (path, body, signal) => sendStream(path, body, signal, false),
    get: (path, query) => send('GET', path + qs(query), undefined),
    post: (path, body) => send('POST', path, body),
    put: (path, body) => send('PUT', path, body),
    patch: (path, body) => send('PATCH', path, body),
    del: (path) => send('DELETE', path, undefined),
    setCsrf: (t) => { csrf = t; },
    onCsrfExpired: (fn) => { refresh = fn; },
  };
}

export { ApiError };
