import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Download, PhoneCall, Search } from 'lucide-react';
import { useAgents, useCallDetail, useCalls } from '@/api/hooks';
import { useApi } from '@/api/provider';
import type { CallListFilters, CallListItem } from '@/api/types';
import { EmptyState } from '@/components/shell/EmptyState';
import { PageSkeleton } from '@/components/shell/AppShell';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';

function fmtDuration(sec: number): string {
  if (!sec) return '0s';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m ? `${m}m ${s}s` : `${s}s`;
}

function fmtWhen(iso: string): string {
  try {
    return new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function parseTranscriptLines(text: string): { role: 'agent' | 'person'; line: string }[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      if (/^agent\s*:/i.test(l)) return { role: 'agent' as const, line: l.replace(/^agent\s*:\s*/i, '') };
      if (/^(user|person|lead)\s*:/i.test(l)) return { role: 'person' as const, line: l.replace(/^(user|person|lead)\s*:\s*/i, '') };
      return { role: 'person' as const, line: l };
    });
}

export default function CallsPage() {
  const api = useApi();
  const [filters, setFilters] = useState<CallListFilters>({ limit: 30 });
  const [searchText, setSearchText] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const { data: agents } = useAgents();
  const { data, isLoading } = useCalls(filters);
  const { data: detail } = useCallDetail(selectedId);

  if (isLoading && !data) return <PageSkeleton />;

  const summary = data?.summary ?? {
    callsMade: 0,
    answered: 0,
    answeredShare: 0,
    avgAnsweredSec: 0,
    totalConnectedMinutes: 0,
    byDay: [],
    answeredDefinition: 'A call is counted as answered when the person picked up and the call reached a connected outcome.',
  };
  const items: CallListItem[] = data?.items ?? [];

  const handleDownloadCsv = async () => {
    if (!api.calls) return;
    const csv = await api.calls.exportCsv(filters);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'calls.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="mx-auto max-w-5xl space-y-4 px-3 py-4 sm:px-6">
      {/* Header + CSV */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Calls</h1>
          <p className="text-xs text-muted-foreground">{summary.answeredDefinition}</p>
        </div>
        <Button variant="outline" size="sm" className="rounded-xl bg-card" onClick={handleDownloadCsv}>
          <Download className="mr-1.5 size-4" />
          Download as CSV
        </Button>
      </div>

      {/* Summary tiles */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <div className="rounded-2xl border bg-card p-3.5 shadow-sm">
          <div className="text-xs text-muted-foreground">Calls made</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums">{summary.callsMade}</div>
        </div>
        <div className="rounded-2xl border bg-card p-3.5 shadow-sm">
          <div className="text-xs text-muted-foreground">Answered</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums">{summary.answered}</div>
        </div>
        <div className="rounded-2xl border bg-card p-3.5 shadow-sm">
          <div className="text-xs text-muted-foreground">Answered share</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums">{Math.round(summary.answeredShare * 100)}%</div>
        </div>
        <div className="rounded-2xl border bg-card p-3.5 shadow-sm">
          <div className="text-xs text-muted-foreground">Avg answered length</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums">{fmtDuration(summary.avgAnsweredSec)}</div>
        </div>
        <div className="rounded-2xl border bg-card p-3.5 shadow-sm col-span-2 sm:col-span-1">
          <div className="text-xs text-muted-foreground">Connected minutes</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums">{summary.totalConnectedMinutes}m</div>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2 rounded-2xl border bg-card p-3 shadow-sm">
        <div className="relative flex-1 min-w-[180px]">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
          <Input
            aria-label="Search calls by person or number"
            placeholder="Search person or number..."
            className="pl-8 rounded-xl"
            value={searchText}
            onChange={(e) => {
              const v = e.target.value;
              setSearchText(v);
              setFilters((f) => ({ ...f, q: v || undefined, cursor: undefined }));
            }}
          />
        </div>
        <select
          aria-label="Filter by outcome"
          className="h-9 rounded-xl border bg-background px-3 text-sm"
          value={filters.outcome ?? ''}
          onChange={(e) => setFilters((f) => ({ ...f, outcome: e.target.value || undefined, cursor: undefined }))}
        >
          <option value="">All outcomes</option>
          <option value="answered">Answered</option>
          <option value="no_answer">No answer</option>
          <option value="busy">Busy</option>
          <option value="voicemail">Voicemail</option>
          <option value="failed">Failed</option>
        </select>
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          From
          <Input type="date" aria-label="Calls from date" className="w-auto rounded-xl" value={filters.from ?? ''} onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value || undefined, cursor: undefined }))} />
        </label>
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          To
          <Input type="date" aria-label="Calls to date" className="w-auto rounded-xl" value={filters.to ?? ''} onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value || undefined, cursor: undefined }))} />
        </label>
        <select
          aria-label="Filter by agent"
          className="h-9 rounded-xl border bg-background px-3 text-sm"
          value={filters.agentId ?? ''}
          onChange={(e) => setFilters((f) => ({ ...f, agentId: e.target.value || undefined, cursor: undefined }))}
        >
          <option value="">All agents</option>
          {(agents ?? []).map((a) => (
            <option key={a.id} value={a.id}>{a.name}</option>
          ))}
        </select>
      </div>

      {/* List or empty state */}
      {items.length === 0 ? (
        <div className="rounded-2xl border bg-card p-8 shadow-sm">
          <EmptyState icon={PhoneCall} title="No calls yet">
            When your agents place voice calls, every call, its outcome, and its transcript will show up here.
          </EmptyState>
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl border bg-card shadow-sm">
          <ul className="divide-y">
            {items.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  onClick={() => setSelectedId(c.id)}
                  className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-accent/40"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{c.personName}</span>
                      <span className="text-xs text-muted-foreground tabular-nums">{c.phoneMasked}</span>
                    </div>
                    <div className="mt-0.5 text-xs text-muted-foreground">
                      {c.agentName ? `${c.agentName}${c.stepPosition !== null ? ` · Step ${c.stepPosition + 1}` : ''}` : 'One-off call'} · {fmtWhen(c.startedAt)}
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="text-xs text-muted-foreground tabular-nums">{fmtDuration(c.durationSec)}</span>
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                        c.answered
                          ? 'bg-success-soft text-success-soft-foreground'
                          : c.outcome === 'failed'
                            ? 'bg-danger-soft text-danger-soft-foreground'
                            : 'bg-muted text-muted-foreground'
                      }`}
                    >
                      {c.outcomeLabel}
                    </span>
                  </div>
                </button>
              </li>
            ))}
          </ul>
          {data?.nextCursor && (
            <div className="border-t p-3 text-center">
              <Button variant="ghost" size="sm" onClick={() => setFilters((f) => ({ ...f, cursor: data.nextCursor ?? undefined }))}>
                Load older calls
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Call detail drawer */}
      <Sheet open={!!selectedId} onOpenChange={(o) => { if (!o) setSelectedId(null); }}>
        <SheetContent className="w-full sm:max-w-md overflow-y-auto">
          <SheetHeader>
            <SheetTitle>{detail?.personName ?? 'Call details'}</SheetTitle>
          </SheetHeader>
          {detail && (
            <div className="mt-4 space-y-4 text-sm">
              <div className="rounded-xl border bg-muted/30 p-3 space-y-1">
                <div className="flex justify-between"><span className="text-muted-foreground">Outcome</span><span className="font-medium">{detail.outcomeLabel}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">Length</span><span className="tabular-nums">{fmtDuration(detail.durationSec)}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">Number</span><span className="tabular-nums">{detail.phone ?? '—'}</span></div>
                {detail.agentName && (
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Agent</span>
                    <span>{detail.agentName}{detail.stepPosition !== null ? ` (Step ${detail.stepPosition + 1})` : ''}</span>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap gap-2">
                <Button asChild size="sm" variant="outline" className="rounded-xl">
                  <Link to={`/people?lead=${encodeURIComponent(detail.leadId)}`}>Open person</Link>
                </Button>
                {detail.agentId && (
                  <Button asChild size="sm" variant="outline" className="rounded-xl">
                    <Link to={`/agents/${encodeURIComponent(detail.agentId)}`}>Open agent</Link>
                  </Button>
                )}
              </div>

              {detail.recordingUrl && (
                <div className="rounded-xl border p-3">
                  <div className="mb-1.5 text-xs font-medium text-muted-foreground">Recording</div>
                  <audio controls className="w-full" src={detail.recordingUrl} />
                </div>
              )}

              <div>
                <div className="mb-2 text-xs font-medium text-muted-foreground">Transcript</div>
                {detail.transcript ? (
                  <div className="space-y-2">
                    {parseTranscriptLines(detail.transcript).map((l, idx) => (
                      <div
                        key={idx}
                        className={`rounded-xl px-3 py-2 text-[13px] ${
                          l.role === 'agent' ? 'bg-accent/50 text-accent-foreground' : 'bg-muted/50'
                        }`}
                      >
                        <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                          {l.role === 'agent' ? 'Agent' : 'Person'}
                        </div>
                        <p className="mt-0.5">{l.line}</p>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">No transcript is available for this call.</p>
                )}
              </div>
            </div>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
