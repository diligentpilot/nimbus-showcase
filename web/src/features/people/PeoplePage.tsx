import { useEffect, useMemo, useRef, useState } from 'react';
import { Columns3, Upload, Users } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { useAgents, useContacts, useThreads } from '@/api/hooks';
import { EmptyState } from '@/components/shell/EmptyState';
import { ErrorState } from '@/components/shell/ErrorState';
import { Page, PageHeader } from '@/components/shell/PageHeader';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Pill } from '@/features/agents/parts';
import { initials, timeAgo } from '@/lib/format';
import ContactDrawer from './ContactDrawer';
import ImportDrawer from './ImportDrawer';
import {
  BUILTIN_VIEWS, CHANNEL_NAME, COLUMNS, STATUS_LABEL, STATUS_TONE, addView, filterRows, isEmptyFilter, loadColumns, loadSavedViews, removeView, storeColumns, storeSavedViews, toRows, toggleColumn,
  type ColumnId, type SavedView, type ViewFilter,
} from './logic';
import '@/features/agents/agents.css';
import './people.css';

// Owner: features/people. Table in a floating tile with saved views, a column chooser, search and a contact drawer.
export default function PeoplePage() {
  const contacts = useContacts();
  const threads = useThreads('all');
  const agents = useAgents();
  const [params, setParams] = useSearchParams();
  const [saved, setSaved] = useState<SavedView[]>(loadSavedViews);
  const [viewId, setViewId] = useState('all');
  const [search, setSearch] = useState('');
  const [owner, setOwner] = useState<ViewFilter['owner']>('any');
  const [agentId, setAgentId] = useState('');
  const [cols, setCols] = useState<ColumnId[]>(loadColumns);
  const [colsOpen, setColsOpen] = useState(false);
  const [importing, setImporting] = useState(params.get('import') === '1');
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const colsRef = useRef<HTMLDivElement>(null);

  const rows = useMemo(() => toRows(contacts.data ?? [], threads.data ?? []), [contacts.data, threads.data]);
  const allViews = useMemo(() => [...BUILTIN_VIEWS, ...saved], [saved]);
  const base = allViews.find((v) => v.id === viewId)?.filter ?? {};
  const filter: ViewFilter = useMemo(() => ({ ...base, search, owner: owner !== 'any' ? owner : base.owner, agentId: agentId || base.agentId }), [base, search, owner, agentId]);
  const shown = useMemo(() => filterRows(rows, filter), [rows, filter]);
  const counts = useMemo(() => Object.fromEntries(allViews.map((v) => [v.id, filterRows(rows, v.filter).length])) as Record<string, number>, [allViews, rows]);
  const canSave = !isEmptyFilter(filter) && (!!search.trim() || owner !== 'any' || !!agentId);

  useEffect(() => {
    if (!colsOpen) return;
    const close = (e: MouseEvent) => { if (!colsRef.current?.contains(e.target as Node)) setColsOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setColsOpen(false); };
    document.addEventListener('mousedown', close); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [colsOpen]);

  const pick = (id: string) => { setViewId(id); setSearch(''); setOwner('any'); setAgentId(''); };
  const saveView = () => {
    const r = addView(saved, name, filter);
    if (!r.view) return;
    setSaved(r.list); storeSavedViews(r.list);
    setViewId(r.view.id); setSearch(''); setOwner('any'); setAgentId(''); setName(''); setNaming(false);
  };
  const dropView = (id: string) => { const l = removeView(saved, id); setSaved(l); storeSavedViews(l); if (viewId === id) pick('all'); };
  const toggle = (id: ColumnId) => { const c = toggleColumn(cols, id); setCols(c); storeColumns(c); };
  const openId = params.get('open');
  const open = (id: string | null) => { const p = new URLSearchParams(params); if (id) p.set('open', id); else p.delete('open'); setParams(p, { replace: true }); };
  const has = (c: ColumnId) => cols.includes(c);
  const row = rows.find((r) => r.contact.id === openId);
  const loading = contacts.isLoading || threads.isLoading;

  return (
    <Page>
      <PageHeader title="People" description="Everyone your agents know, with where they came from and who is handling them."
        actions={<Button onClick={() => setImporting(true)}><Upload /> Import CSV</Button>} />
      {contacts.isError ? (
        <ErrorState title="People could not load" onRetry={() => void contacts.refetch()} retrying={contacts.isRefetching} />
      ) : (
        <>
          <div className="ag-tools">
            <input className="ag-in" style={{ width: 240 }} placeholder="Search people" aria-label="Search people" value={search} onChange={(e) => setSearch(e.target.value)} />
            <select className="ag-in" aria-label="Owner" value={owner} onChange={(e) => setOwner(e.target.value as ViewFilter['owner'])}>
              <option value="any">Any owner</option><option value="you">You</option><option value="agent">An agent</option>
            </select>
            <select className="ag-in" aria-label="Agent" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
              <option value="">Any agent</option>{(agents.data ?? []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
            <div className="pl-cols" ref={colsRef}>
              <button type="button" className="ag-btn" aria-haspopup="true" aria-expanded={colsOpen} onClick={() => setColsOpen((o) => !o)}><Columns3 size={14} aria-hidden /> Columns</button>
              {colsOpen && (
                <div className="pl-pop" role="group" aria-label="Choose columns">
                  {COLUMNS.map((c) => <label key={c.id}><input type="checkbox" checked={has(c.id)} onChange={() => toggle(c.id)} /> {c.label}</label>)}
                </div>
              )}
            </div>
          </div>
          <div className="pl-views" role="tablist" aria-label="Saved views">
            {allViews.map((v) => (
              <span key={v.id} style={{ display: 'inline-flex', alignItems: 'center' }}>
                <button type="button" role="tab" className="ag-chip" aria-selected={viewId === v.id} onClick={() => pick(v.id)}>{v.name}<span className="cnt">{counts[v.id] ?? 0}</span></button>
                {!v.builtin && <button type="button" className="pl-x" aria-label={`Remove view ${v.name}`} onClick={() => dropView(v.id)}>×</button>}
              </span>
            ))}
            {canSave && !naming && <button type="button" className="ag-btn sm" onClick={() => setNaming(true)}>Save this view</button>}
            {naming && (
              <form className="pl-save" onSubmit={(e) => { e.preventDefault(); saveView(); }}>
                <input className="ag-in" style={{ height: 28, width: 160 }} autoFocus placeholder="Name this view" aria-label="View name" value={name} onChange={(e) => setName(e.target.value)} />
                <button type="submit" className="ag-btn sm p" disabled={!name.trim()}>Save</button>
                <button type="button" className="ag-btn sm" onClick={() => { setNaming(false); setName(''); }}>Cancel</button>
              </form>
            )}
          </div>
          {loading ? <div className="tile p-3.5"><Skeleton className="h-8 w-full" /><Skeleton className="mt-2 h-8 w-full" /><Skeleton className="mt-2 h-8 w-full" /><Skeleton className="mt-2 h-8 w-full" /></div>
            : !rows.length ? <EmptyState icon={Users} title="No people yet" action={<><Button onClick={() => setImporting(true)}><Upload /> Import CSV</Button><Button asChild variant="outline"><Link to="/?ask=people">Ask Nimbus to add people</Link></Button></>}>Import a CSV of your leads, or tell Nimbus who to add. Nobody is contacted until you start an agent.</EmptyState>
            : !shown.length ? <EmptyState icon={Users} title="No one matches that">Try a different view or search.</EmptyState>
            : (
              <div className="tile ag-tw">
                <table className="ag-t" aria-label="People">
                  <thead><tr>
                    <th>Name</th>{has('company') && <th>Company</th>}{has('status') && <th>Status</th>}{has('owner') && <th>Owner</th>}{has('channel') && <th>Channel</th>}
                    {has('lastTouch') && <th>Last touch</th>}{has('source') && <th>Source</th>}{has('score') && <th className="n">Score</th>}
                  </tr></thead>
                  <tbody>
                    {shown.map((r) => {
                      const c = r.contact;
                      return (
                        <tr key={c.id} className="ag-row" aria-label={c.name} tabIndex={0} onClick={() => open(c.id)}
                          onKeyDown={(e) => { if (e.key === 'Enter' && e.target === e.currentTarget) open(c.id); }}>
                          <td className="nm" data-l="Name"><span className="pl-avatar" aria-hidden>{initials(c.name)}</span>{c.name}</td>
                          {has('company') && <td data-l="Company">{c.company}</td>}
                          {has('status') && <td data-l="Status"><Pill tone={STATUS_TONE[c.status]} dot>{STATUS_LABEL[c.status]}</Pill></td>}
                          {has('owner') && <td data-l="Owner">{r.ownerIsYou ? <span className="pl-you">You</span> : r.owner}</td>}
                          {has('channel') && <td data-l="Channel">{CHANNEL_NAME[r.channel]}</td>}
                          {has('lastTouch') && <td className="nw" data-l="Last touch">{c.lastTouchAt ? timeAgo(c.lastTouchAt) : 'Not yet'}</td>}
                          {has('source') && <td data-l="Source">{c.source}</td>}
                          {has('score') && <td className="n pl-score" data-l="Score">{r.score}</td>}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          <div className="ag-foot"><span>{shown.length} of {rows.length} people</span><span>Press Enter on a row to open it. Score reflects interest, from 0 to 100.</span></div>
        </>
      )}
      <ImportDrawer open={importing} onClose={() => { setImporting(false); if (params.has('import')) { const n = new URLSearchParams(params); n.delete('import'); setParams(n, { replace: true }); } }} />
      <ContactDrawer row={row} open={!!row} onClose={() => open(null)} />
    </Page>
  );
}
