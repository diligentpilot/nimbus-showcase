import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ApiClient } from './client';
import { createMockClient } from './mock/client';
import { createHttpClient } from './http';

/**
 * THE swap point. Default is the in-browser mock; VITE_API_MODE=real selects the fetch client over /api/v1
 * (VITE_API_BASE overrides the base URL). Nothing else in the app imports from src/api/mock or src/api/http.
 */
export function createDefaultClient(): ApiClient {
  const env = import.meta.env;
  return env.VITE_API_MODE === 'real' ? createHttpClient({ baseUrl: env.VITE_API_BASE || '/api/v1' }) : createMockClient();
}
const Ctx = createContext<ApiClient | null>(null);

export function ApiProvider({ children, client }: { children: ReactNode; client?: ApiClient }) {
  const api = useMemo(() => client ?? createDefaultClient(), [client]);
  const qc = useMemo(() => new QueryClient({ defaultOptions: { queries: { staleTime: 5_000, retry: 1, refetchOnWindowFocus: false } } }), []);
  return (
    <Ctx.Provider value={api}>
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    </Ctx.Provider>
  );
}

export function useApi(): ApiClient {
  const v = useContext(Ctx);
  if (!v) throw new Error('useApi must be used inside <ApiProvider>');
  return v;
}

/** Current workspace id; re-renders on switch. Put it in every query key (see hooks.ts). */
export function useWorkspaceId(): string {
  const api = useApi();
  return useSyncExternalStore((cb) => api.session.subscribe(cb), () => api.session.getWorkspaceId());
}
