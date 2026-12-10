import type { SocialKind } from './types';
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi, useWorkspaceId } from './provider';
import type { AgentPageQuery, ContactQuery } from './client';
import type { Agent, AgentStep, ChannelKind, EmailInput, EnrichmentPreviewRequest, EnrichmentSettingsPatch, ImportInput, NewAgentInput, WhatsappApiInput } from './types';

/** Query hooks. Every key starts with the workspace id so a switch never shows stale data. Add new hooks here. */
export function useWorkspaces() { const api = useApi(); return useQuery({ queryKey: ['workspaces'], queryFn: () => api.workspaces.list() }); }
export function useMembers() { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'members'], queryFn: () => api.workspaces.members() }); }
export function useFeed() { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'feed'], queryFn: () => api.home.feed() }); }
export function useStats() { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'stats'], queryFn: () => api.home.stats() }); }
export function useYesterday() { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'yesterday'], queryFn: () => api.home.yesterday() }); }
export function useMemory() { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'memory'], queryFn: () => api.memory.list() }); }
export function useAgents() { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'agents'], queryFn: () => api.agents.list() }); }
/** Agents page: server-side search and state filter, "Show more" loads the next `pageSize`. The previous list stays visible while a new search loads. */
export const AGENTS_PAGE_SIZE = 50;
export function useAgentsPage(q: Pick<AgentPageQuery, 'q' | 'state'>, pageSize = AGENTS_PAGE_SIZE) {
  const api = useApi(); const w = useWorkspaceId();
  return useInfiniteQuery({
    queryKey: [w, 'agents', 'page', q.q ?? '', q.state ?? 'all', pageSize],
    queryFn: ({ pageParam }) => api.agents.page({ ...q, limit: pageSize, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, all) => { const loaded = all.reduce((n, p) => n + p.agents.length, 0); return last.agents.length > 0 && loaded < last.total ? loaded : undefined; },
    placeholderData: keepPreviousData,
  });
}
export function useAgent(id: string | undefined) { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'agent', id], queryFn: () => api.agents.get(id!), enabled: !!id }); }
export function useAgentTemplates() { const api = useApi(); return useQuery({ queryKey: ['agent-templates'], queryFn: () => api.agents.templates() }); }
export function useAgentActivity(id: string) { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'agent', id, 'activity'], queryFn: () => api.agents.activity(id) }); }
export function useContacts(q?: ContactQuery) { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'contacts', q ?? {}], queryFn: () => api.contacts.list(q) }); }
export function useContactTimeline(id: string | undefined) { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'contact', id, 'timeline'], queryFn: () => api.contacts.timeline(id!), enabled: !!id }); }
export function useContactTranscript(id: string | undefined) { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'contact', id, 'transcript'], queryFn: () => api.contacts.transcript(id!), enabled: !!id }); }
export function useThreads(channel: ChannelKind | 'all' = 'all') { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'threads', channel], queryFn: () => api.inbox.list(channel) }); }
export function useThread(id: string | undefined) { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'thread', id], queryFn: () => api.inbox.get(id!), enabled: !!id }); }
/** Nimbus's jobs (the line under its name and the Activity popover). Refreshed every few seconds while the page is open. */
export function useJobs() { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'jobs'], queryFn: () => api.chat.jobs(), refetchInterval: 8000 }); }
export function useApprovals(status: 'pending' | 'approved' | 'denied' | 'all' = 'pending') { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'approvals', status], queryFn: () => api.approvals.list(status) }); }
export function useSettings() { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'settings'], queryFn: () => api.settings.get() }); }
export function useChannels() { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'channels'], queryFn: () => api.channels.get() }); }

/** Invalidate everything for the current workspace (simple and safe for a mock). */
function useInvalidate() { const qc = useQueryClient(); const w = useWorkspaceId(); return () => qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === w }); }

export function useForgetMemory() {
  const api = useApi(); const inv = useInvalidate();
  return useMutation({ mutationFn: (id: string) => api.memory.forget(id), onSuccess: inv });
}
export function useDecideApproval() {
  const api = useApi(); const inv = useInvalidate();
  return useMutation({ mutationFn: (v: { id: string; decision: 'approve' | 'deny'; editedBody?: string }) => api.approvals.decide(v.id, v.decision, v.editedBody), onSuccess: inv });
}
export function useUpdateAgent() {
  const api = useApi(); const inv = useInvalidate();
  return useMutation({ mutationFn: (v: { id: string; patch: Parameters<typeof api.agents.update>[1] }) => api.agents.update(v.id, v.patch), onSuccess: inv });
}
export function useSetTestContact() {
  const api = useApi(); const inv = useInvalidate();
  return useMutation({ mutationFn: (v: { id: string; on: boolean }) => api.contacts.setTestContact(v.id, v.on), onSuccess: inv });
}
export function useSetSteps() {
  const api = useApi(); const inv = useInvalidate();
  return useMutation({ mutationFn: (v: { id: string; steps: AgentStep[] }) => api.agents.setSteps(v.id, v.steps), onSuccess: inv });
}
export function useCreateAgent() {
  const api = useApi(); const inv = useInvalidate();
  return useMutation({ mutationFn: (v: NewAgentInput) => api.agents.create(v), onSuccess: inv });
}
export function useSetHandler() {
  const api = useApi(); const inv = useInvalidate();
  return useMutation({ mutationFn: (v: { id: string; handler: 'ai' | 'owner' }) => api.inbox.setHandler(v.id, v.handler), onSuccess: inv });
}
export function useReply() {
  const api = useApi(); const inv = useInvalidate();
  return useMutation({ mutationFn: (v: { id: string; text: string }) => api.inbox.reply(v.id, v.text), onSuccess: inv });
}
export function useImportPeople() {
  const api = useApi(); const inv = useInvalidate();
  return useMutation({ mutationFn: (v: ImportInput) => api.contacts.import(v), onSuccess: inv });
}
export function useSetPaused() {
  const api = useApi(); const inv = useInvalidate();
  return useMutation({ mutationFn: (paused: boolean) => api.settings.setPaused(paused), onSuccess: inv });
}
export function useChannelActions() {
  const api = useApi(); const inv = useInvalidate();
  const opts = { onSuccess: inv };
  return {
    startPairing: useMutation({ mutationFn: () => api.channels.startWhatsappPairing(), ...opts }),
    confirmPairing: useMutation({ mutationFn: () => api.channels.confirmWhatsappPairing(), ...opts }),
    connectApi: useMutation({ mutationFn: (v: WhatsappApiInput) => api.channels.connectWhatsappApi(v), ...opts }),
    saveEmail: useMutation({ mutationFn: (v: EmailInput) => api.channels.saveEmail(v), ...opts }),
    sendTest: useMutation({ mutationFn: (to: string) => api.channels.sendTestEmail(to), ...opts }),
    disconnect: useMutation({ mutationFn: (c: 'whatsapp' | 'email') => api.channels.disconnect(c), ...opts }),
  };
}
export function useSocial(platform: SocialKind) { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'social', platform], queryFn: () => api.channels.social(platform) }); }
export function useSocialActions() {
  const api = useApi(); const inv = useInvalidate();
  const opts = { onSuccess: inv };
  return {
    signIn: useMutation({ mutationFn: (platform: SocialKind) => api.channels.socialSignIn(platform), ...opts }),
    disconnect: useMutation({ mutationFn: (platform: SocialKind) => api.channels.disconnectSocial(platform), ...opts }),
  };
}
export function useCreateWorkspace() {
  const api = useApi(); const qc = useQueryClient();
  return useMutation({ mutationFn: async (name: string) => { const w = await api.workspaces.create(name); await api.workspaces.switchTo(w.id); return w; }, onSuccess: () => qc.invalidateQueries({ queryKey: ['workspaces'] }) });
}
export type { Agent };

export function useSending() { const api = useApi(); const w = useWorkspaceId(); return useQuery({ queryKey: [w, 'sending'], queryFn: () => api.sending.get() }); }
export function useSetSending() {
  const api = useApi(); const inv = useInvalidate();
  return useMutation({ mutationFn: (patch: Parameters<typeof api.sending.set>[0]) => api.sending.set(patch), onSuccess: () => inv() });
}
export function useResumeWhatsapp() {
  const api = useApi(); const inv = useInvalidate();
  return useMutation({ mutationFn: () => api.sending.resumeWhatsapp(), onSuccess: () => inv() });
}

export function useContactEnrichment(id: string | undefined) {
  const api = useApi(); const w = useWorkspaceId();
  return useQuery({ queryKey: [w, 'contact', id, 'enrichment'], queryFn: () => api.enrichment.forContact(id!), enabled: !!id });
}
export function useEnrichContact() {
  const api = useApi(); const inv = useInvalidate();
  return useMutation({ mutationFn: (leadId: string) => api.enrichment.enrichContact(leadId), onSuccess: inv });
}
export function useApplyEnrichment() {
  const api = useApi(); const inv = useInvalidate();
  return useMutation({ mutationFn: (v: { leadId: string; field: 'business_email' | 'business_phone'; value?: string }) => api.enrichment.applyToContact(v.leadId, { field: v.field, value: v.value }), onSuccess: inv });
}
export function useEnrichmentSettings() {
  const api = useApi(); const w = useWorkspaceId();
  return useQuery({ queryKey: [w, 'enrichment'], queryFn: () => api.enrichment.get() });
}
export function useUpdateEnrichmentSettings() {
  const api = useApi(); const inv = useInvalidate();
  return useMutation({ mutationFn: (patch: EnrichmentSettingsPatch) => api.enrichment.update(patch), onSuccess: inv });
}
export function usePreviewEnrichment() {
  const api = useApi();
  return useMutation({ mutationFn: (input: EnrichmentPreviewRequest) => api.enrichment.preview(input) });
}
export function useRunEnrichment() {
  const api = useApi(); const inv = useInvalidate();
  return useMutation({ mutationFn: (input: EnrichmentPreviewRequest) => api.enrichment.run(input), onSuccess: inv });
}
export function useCalls(filters: import('./types').CallListFilters = {}) {
  const api = useApi(); const w = useWorkspaceId();
  return useQuery({
    queryKey: [w, 'calls', JSON.stringify(filters)],
    queryFn: () => api.calls ? api.calls.list(filters) : Promise.resolve({
      items: [], nextCursor: null,
      summary: { callsMade: 0, answered: 0, answeredShare: 0, avgAnsweredSec: 0, totalConnectedMinutes: 0, byDay: [], answeredDefinition: '' },
    }),
  });
}
export function useCallDetail(id: string | null) {
  const api = useApi(); const w = useWorkspaceId();
  return useQuery({
    queryKey: [w, 'calls', 'detail', id],
    queryFn: () => (id && api.calls ? api.calls.get(id) : Promise.resolve(null)),
    enabled: !!id,
  });
}
export function useCredits(days = 30) {
  const api = useApi(); const w = useWorkspaceId();
  return useQuery({ queryKey: [w, 'credits', days], queryFn: () => api.credits!.get(days), enabled: !!api.credits, retry: false, staleTime: 60_000 });
}

// ---- missions (unit 14)
export function useMissions() {
  const api = useApi(); const w = useWorkspaceId();
  return useQuery({ queryKey: [w, 'missions'], queryFn: () => api.missions!.list(), enabled: !!api.missions, retry: false });
}
export function useMission(id: string) {
  const api = useApi(); const w = useWorkspaceId();
  return useQuery({ queryKey: [w, 'missions', id], queryFn: () => api.missions!.get(id), enabled: !!api.missions, retry: false });
}
export function useMissionChange(id: string) {
  const api = useApi(); const w = useWorkspaceId(); const qc = useQueryClient();
  return useMutation({
    mutationFn: (c: { action: 'pause' | 'resume' | 'stop' } | { done: string } | { undo: number }) => ('done' in c ? api.missions!.markDone(id, c.done) : 'undo' in c ? api.missions!.undoChange(id, c.undo) : api.missions!.act(id, c.action)),
    onSuccess: (m) => { qc.setQueryData([w, 'missions', id], m); void qc.invalidateQueries({ queryKey: [w, 'missions'], exact: true }); void qc.invalidateQueries({ queryKey: [w, 'agents'] }); },
  });
}
