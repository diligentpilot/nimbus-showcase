import { toast } from '@/components/ui/sonner';
import { useEffect, useMemo, useState } from 'react';
import { Bot, LayoutGrid, Plus, Table2 } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { useAgentsPage, useChannels, useUpdateAgent } from '@/api/hooks';
import type { Agent } from '@/api/types';
import { EmptyState } from '@/components/shell/EmptyState';
import { ErrorState } from '@/components/shell/ErrorState';
import { Page, PageHeader } from '@/components/shell/PageHeader';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { formatInr } from '@/lib/format';
import { STATE_LABEL, pacingSummary, templateLabel, type StateFilter } from './logic';
import { AutonomySeg, ChannelChips, HealthBar, StatePill } from './parts';
import { MissionsBlock } from '@/features/missions/MissionsBlock';
import './agents.css';

const FILTERS: { id: StateFilter; label: string }[] = [{ id: 'all', label: 'All' }, { id: 'working', label: STATE_LABEL.working }, { id: 'finished', label: STATE_LABEL.finished }, { id: 'paused', label: STATE_LABEL.paused }, { id: 'attention', label: STATE_LABEL.attention }];

// Owner: features/agents. The list of agents as floating tiles: table (default) or cards, with filters and autonomy in the row.
export default function AgentsPage() {
  const [filter, setFilter] = useState<StateFilter>('all');
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  // the search goes to the server (so it covers agents not loaded yet); wait for a pause in typing
  useEffect(() => { const t = setTimeout(() => setSearch(query.trim()), 250); return () => clearTimeout(t); }, [query]);
  const { data, isLoading, isError, refetch, isRefetching, hasNextPage, fetchNextPage, isFetchingNextPage } = useAgentsPage({ q: search, state: filter === 'all' ? undefined : filter });
  const update = useUpdateAgent();
  const channels = useChannels();
  const nav = useNavigate();
  const [view, setView] = useState<'table' | 'cards'>('table');
  const shown = useMemo(() => data?.pages.flatMap((p) => p.agents) ?? [], [data]);
  const total = data?.pages[data.pages.length - 1]?.total ?? 0;
  const filtering = filter !== 'all' || !!search;
  const setAutonomy = (a: Agent) => (autonomy: Agent['autonomy']) => update.mutate({ id: a.id, patch: { autonomy } }, { onSuccess: (r) => { if (r.autonomyChange?.released) toast(r.autonomyChange.text); } });
  const open = (a: Agent) => ({ tabIndex: 0, onClick: () => nav(`/agents/${a.id}`), onKeyDown: (e: React.KeyboardEvent) => { if (e.key === 'Enter' && e.target === e.currentTarget) nav(`/agents/${a.id}`); } });
  return (
    <Page>
      <PageHeader title="Agents" description="Nimbus is your main assistant and is always on. These are the specialists it runs for you." actions={<Button asChild><Link to="/agents/new"><Plus /> New agent</Link></Button>} />
      <MissionsBlock />
      {isError ? <ErrorState title="Agents could not load" onRetry={() => void refetch()} retrying={isRefetching} />
        : isLoading ? <div className="tile p-3.5"><Skeleton className="h-8 w-full" /><Skeleton className="mt-2 h-8 w-full" /><Skeleton className="mt-2 h-8 w-full" /></div>
        : !shown.length && !filtering ? <EmptyState icon={Bot} title="No agents yet" action={<><Button asChild><Link to="/?ask=agent">Create your first agent with Nimbus</Link></Button><Button asChild variant="outline"><Link to="/agents/new">Set one up myself</Link></Button></>}>An agent is a helper with one job, like reaching out to new leads or chasing quotes. Tell Nimbus what you want in a sentence and it does the rest.</EmptyState>
        : (
          <>
            <p className="ag-muted" style={{ fontSize: 13, margin: '0 2px' }} data-testid="pacing-line">{pacingSummary(channels.data)}</p>
            <div className="ag-tools">
              <input className="ag-in" style={{ width: 220 }} placeholder="Filter agents" aria-label="Filter agents" value={query} onChange={(e) => setQuery(e.target.value)} />
              {FILTERS.map((f) => <button key={f.id} type="button" className="ag-chip" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>{f.label}</button>)}
              <span className="ag-seg" style={{ marginLeft: 'auto' }} role="group" aria-label="View">
                <button type="button" aria-pressed={view === 'table'} onClick={() => setView('table')}><Table2 size={13} style={{ display: 'inline', marginRight: 4 }} aria-hidden />Table</button>
                <button type="button" aria-pressed={view === 'cards'} onClick={() => setView('cards')}><LayoutGrid size={13} style={{ display: 'inline', marginRight: 4 }} aria-hidden />Cards</button>
              </span>
            </div>
            {!shown.length ? <EmptyState title="No agents match">Try a different filter, or tell Nimbus what you need.</EmptyState>
              : view === 'table' ? (
                <div className="tile ag-tw">
                  <table className="ag-t" aria-label="Agents">
                    <thead><tr><th>Agent</th><th>Status</th><th>Before it sends</th><th>Channels</th><th className="n">Contacted today</th><th className="n">Replies</th><th className="n">Meetings</th><th className="n">Spend (7 days)</th><th>Health</th></tr></thead>
                    <tbody>
                      {shown.map((a) => (
                        <tr key={a.id} className="ag-row" aria-label={a.name} {...open(a)}>
                          <td className="nm" data-l="Agent"><Link to={`/agents/${a.id}`} onClick={(e) => e.stopPropagation()}>{a.name}</Link><small>{templateLabel(a.template)}</small>{a.status === 'running' && !!a.next?.holds.length && <small className="ag-hold" style={{ display: 'block', color: 'var(--warning-soft-foreground, #8a5a00)' }}>{a.next.holds[0]!.text}</small>}</td>
                          <td data-l="Status"><StatePill agent={a} /></td>
                          <td data-l="Before it sends"><AutonomySeg value={a.autonomy} onChange={setAutonomy(a)} /></td>
                          <td data-l="Channels"><ChannelChips channels={a.channels} /></td>
                          <td className="n" data-l="Contacted today">{a.today.contacted}</td>
                          <td className="n" data-l="Replies">{a.today.replied}</td>
                          <td className="n" data-l="Meetings">{a.today.meetings}</td>
                          <td className="n" data-l="Spend (7 days)">{formatInr(a.spend7dInr)}</td>
                          <td data-l="Health"><HealthBar score={a.health.score} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <ul className="ag-cards" aria-label="Agents">
                  {shown.map((a) => (
                    <li key={a.id}>
                      <div className="tile tile-lift ag-card" style={{ cursor: 'pointer' }} aria-label={a.name} {...open(a)} role="link">
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}><div><b style={{ fontSize: 15 }}>{a.name}</b><div className="ag-muted" style={{ fontSize: 12 }}>{templateLabel(a.template)}</div>{a.status === 'running' && !!a.next?.holds.length && <div style={{ fontSize: 12, color: 'var(--warning-soft-foreground, #8a5a00)' }}>{a.next.holds[0]!.text}</div>}</div><StatePill agent={a} /></div>
                        <div style={{ margin: '12px 0', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}><AutonomySeg value={a.autonomy} onChange={setAutonomy(a)} /><ChannelChips channels={a.channels} /></div>
                        <div className="ag-kv"><span>Contacted today</span><b>{a.today.contacted}</b></div>
                        <div className="ag-kv"><span>Replies and meetings</span><b>{a.today.replied} and {a.today.meetings}</b></div>
                        <div className="ag-kv"><span>Spend (7 days)</span><b>{formatInr(a.spend7dInr)}</b></div>
                        <div className="ag-kv"><span>Health</span><HealthBar score={a.health.score} /></div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            {hasNextPage && <div style={{ display: 'flex', justifyContent: 'center' }}><Button variant="outline" onClick={() => void fetchNextPage()} disabled={isFetchingNextPage}>{isFetchingNextPage ? 'Loading...' : 'Show more'}</Button></div>}
            <div className="ag-foot"><span>{shown.length} of {total} agents</span><span>Spend is for the last 7 days. Health combines delivery, replies and errors.</span></div>
          </>
        )}
    </Page>
  );
}
