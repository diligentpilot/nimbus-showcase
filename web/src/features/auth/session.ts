import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '@/api/provider';

export function useSession() {
  const api = useApi();
  return useQuery({ queryKey: ['session'], queryFn: () => api.session.current(), staleTime: 60_000 });
}
export function useSignOut() {
  const api = useApi(); const qc = useQueryClient();
  return async () => { await api.session.logout(); qc.clear(); };
}
