import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMission, useMissionChange } from '@/api/hooks';
import { EmptyState } from '@/components/shell/EmptyState';
import { ErrorState } from '@/components/shell/ErrorState';
import { Page, PageHeader } from '@/components/shell/PageHeader';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/sonner';
import { formatDate } from '@/lib/format';
import { MissionState, achievedWords, daysWords } from './words';
import '../agents/agents.css';

const KIND = { task: 'To do', decision: 'Decision', change: 'Change', note: 'Note' } as const;
const CHANGE = { trying: 'Being tried', kept: 'Kept', reverted: 'Dropped', applied: 'In use', undone: 'Undone' } as const;
const CHANNEL: Record<string, string> = { email: 'Email', whatsapp: 'WhatsApp', voice: 'Call', call: 'Call' };

// Owner: features/missions. One mission: how far it is, the plan, the honest estimate, what happened and who is in it.
export default function MissionPage() {
  const { id = '' } = useParams();
  const { data: m, isLoading, isError, refetch, isRefetching } = useMission(id);
  const change = useMissionChange(id);
  const [stopping, setStopping] = useState(false);
  const run = (c: Parameters<typeof change.mutate>[0]) => change.mutate(c, { onError: (e) => toast(e instanceof Error ? e.message : 'That did not work.') });
  if (isError) return <Page><PageHeader title="Mission" /><ErrorState title="This mission could not load" onRetry={() => void refetch()} retrying={isRefetching} /></Page>;
  if (isLoading) return <Page><PageHeader title="Mission" /><Skeleton className="h-24 w-full" /><Skeleton className="mt-3 h-64 w-full" /></Page>;
  if (!m) return <Page><PageHeader title="Mission" /><EmptyState title="That mission does not exist" action={<Button asChild><Link to="/agents">Back to agents</Link></Button>}>It may belong to another business.</EmptyState></Page>;
  const live = m.status === 'running' || m.status === 'paused';
  const p = m.progress;
  return (
    <Page>
      <PageHeader title={m.name} description={`${m.goal}. For: ${m.audience}.`} />
      <div className="ag-tools" role="group" aria-label="Mission controls">
        <MissionState mission={m} />
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {live && <Button variant="outline" disabled={change.isPending} onClick={() => run({ action: m.status === 'running' ? 'pause' : 'resume' })}>{m.status === 'running' ? 'Pause' : 'Resume'}</Button>}
          {live && !stopping && <Button variant="outline" onClick={() => setStopping(true)}>Stop</Button>}
          {live && stopping && <><span className="ag-muted" style={{ fontSize: 13 }}>It cannot be restarted.</span><Button variant="destructive" disabled={change.isPending} onClick={() => { setStopping(false); run({ action: 'stop' }); }}>Yes, stop it</Button><Button variant="ghost" onClick={() => setStopping(false)}>Keep it</Button></>}
        </span>
      </div>
      <div className="ag-kpis">
        <div className="tile ag-kpi"><small>{m.outcome.label}</small><b data-testid="mission-achieved">{achievedWords(m)}</b><em>{daysWords(p.daysLeft) || 'No deadline'}</em></div>
        <div className="tile ag-kpi"><small>Contacted</small><b>{p.contacted}</b><em>of {p.people} in the mission</em></div>
        <div className="tile ag-kpi"><small>Replied</small><b>{p.replied}</b><em>{p.booked} booked</em></div>
        <div className="tile ag-kpi"><small>Asked to stop</small><b>{p.stopped}</b><em>{p.undelivered ? `${p.undelivered} ${p.undelivered === 1 ? 'person' : 'people'} could not be reached` : 'They are not contacted again'}</em></div>
      </div>
      <section className="tile ag-sec" aria-label="Estimate"><h3>Estimate when it started</h3>
        {m.estimate.lines.map((l) => <p key={l} className="ag-muted" style={{ fontSize: 13 }}>{l}</p>)}
      </section>
      {m.plan && (
        <section className="tile ag-sec" aria-label="Plan"><h3>Plan</h3>
          <ol style={{ fontSize: 13, paddingLeft: 18, listStyle: 'decimal' }}>{m.plan.steps.map((s, i) => <li key={i} style={{ marginBottom: 6 }}><span className="ag-muted">{CHANNEL[s.channel ?? ''] ?? 'Message'}, {s.after}</span><div>{s.text}</div></li>)}</ol>
          {!!m.plan.changeIf.length && <p className="ag-muted" style={{ fontSize: 13 }}>Worth another look if: {m.plan.changeIf.join('; ').toLowerCase()}.</p>}
          {m.agentId && <p style={{ fontSize: 13 }}><Link to={`/agents/${m.agentId}`}>Open the agent doing this work</Link></p>}
        </section>
      )}
      {!!m.changes?.length && (
        <section className="tile ag-sec" aria-label="Changes"><h3>Changes it made to its messages</h3>
          <ul style={{ fontSize: 13 }}>{m.changes.map((c) => (
            <li key={c.id} style={{ marginBottom: 12 }}>
              <div><strong>{CHANGE[c.state]}</strong> · {c.kind === 'wording' ? `New words for message ${c.message}` : `New timing for message ${c.message}`} · <span className="ag-muted">{c.reason}</span></div>
              <div className="ag-muted">Before: {c.was}</div>
              <div>New: {c.now}</div>
              {c.result && <div className="ag-muted">{c.result}</div>}
              {c.canUndo && <Button size="sm" variant="outline" disabled={change.isPending} aria-label={`Undo ${c.kind === 'wording' ? 'new words' : 'new timing'} for message ${c.message}`} onClick={() => run({ undo: c.id })}>Undo</Button>}
            </li>
          ))}</ul>
        </section>
      )}
      <section className="tile ag-sec" aria-label="What happened"><h3>What happened</h3>
        <ul style={{ fontSize: 13 }}>{[...m.board].reverse().map((b, i) => <li key={i} className="ag-kv"><span>{formatDate(b.at)} · {b.state === 'open' ? 'To do' : KIND[b.kind]}</span><span>{b.text}</span></li>)}</ul>
      </section>
      <section className="tile ag-sec" aria-label="People"><h3>People in it</h3>
        {!m.people.length ? <p className="ag-muted" style={{ fontSize: 13 }}>Nobody is in it yet, so nothing is sent. Ask Nimbus to add people.</p> : (
          <div className="ag-tw"><table className="ag-t" aria-label="People in it">
            <thead><tr><th>Person</th><th>Result</th></tr></thead>
            <tbody>{m.people.map((x) => (
              <tr key={x.id}>
                <td className="nm" data-l="Person"><Link to={`/people?open=${x.id}`}>{x.name}</Link></td>
                <td data-l="Result">{x.done ? 'Done' : x.booked ? 'Booked' : m.outcome.kind === 'marked' && live ? <Button size="sm" variant="outline" disabled={change.isPending} aria-label={`Mark done for ${x.name}`} onClick={() => run({ done: x.id })}>Mark done</Button> : 'Not yet'}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
    </Page>
  );
}
