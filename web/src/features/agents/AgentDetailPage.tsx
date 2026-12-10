import { Link, useParams, useSearchParams } from 'react-router-dom';
import { Pause, Play } from 'lucide-react';
import { useAgent, useAgentActivity, useChannels, useUpdateAgent } from '@/api/hooks';
import { EmptyState } from '@/components/shell/EmptyState';
import { Page, PageHeader } from '@/components/shell/PageHeader';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/sonner';
import { formatDate, formatInr, initials } from '@/lib/format';
import { ActivityTable } from './ActivityTable';
import { AgentChart } from './AgentChart';
import { FlowMap } from './FlowMap';
import { ResponderSettings } from './ResponderSettings';
import { SettingsForm } from './SettingsForm';
import { StepsEditor } from './StepsEditor';
import { AUDIENCE_LABEL, CHANNEL_LABEL, agentKpis, describeStopRules, formatSchedule, isResponder, nextRunLabel, pacingSummary, templateLabel } from './logic';
import { AutonomySeg, ChannelChips, StatePill } from './parts';
import './agents.css';

const TABS = [{ id: 'o', label: 'Overview' }, { id: 'a', label: 'Activity' }, { id: 's', label: 'Steps' }, { id: 'g', label: 'Settings' }] as const;
type TabId = (typeof TABS)[number]['id'];

// Owner: features/agents. KPIs, tab strip (Overview, Activity, Steps, Settings) and a Details side tile. Phone: everything stacks.
export default function AgentDetailPage() {
  const { id } = useParams();
  const [params, setParams] = useSearchParams();
  const { data: agent, isLoading } = useAgent(id);
  const activity = useAgentActivity(id ?? '');
  const update = useUpdateAgent();
  const channels = useChannels();
  const responder = !!agent && isResponder(agent);
  const tabs = TABS.filter((t) => !responder || t.id !== 's');
  const tab: TabId = (tabs.find((t) => t.id === params.get('t'))?.id) ?? 'o';
  if (isLoading) return <Page><div className="tile p-3.5"><Skeleton className="h-12 w-full" /></div><Skeleton className="mt-3 h-24 w-full" /><Skeleton className="mt-3 h-64 w-full" /></Page>;
  if (!agent) return <Page><EmptyState title="That agent is not here" action={<Button asChild><Link to="/agents">Back to agents</Link></Button>}>It may have been deleted, or it belongs to another workspace.</EmptyState></Page>;
  const paused = agent.status === 'paused', draft = agent.status === 'draft';
  const now = Date.now();
  const counts: Record<TabId, number | undefined> = { o: undefined, a: activity.data?.length, s: agent.steps.length, g: undefined };
  const pct = agent.budget.limitInr ? Math.min(100, Math.round((agent.budget.usedInr / agent.budget.limitInr) * 100)) : 0;
  const toggle = () => update.mutate({ id: agent.id, patch: { status: paused || draft ? 'running' : 'paused' } }, { onSuccess: () => toast(responder ? (paused || draft ? 'It is answering now.' : 'Paused. It answers nobody until you resume.') : paused || draft ? 'Resumed. The agent will pick up where it left off.' : 'Paused. Everyone stays where they are.') });
  const replies = agent.replies;
  const front = replies?.answersNewPeopleOn.map((c) => CHANNEL_LABEL[c]).join(' and ');
  const details: [string, React.ReactNode][] = responder ? [
    ['Before it sends', agent.autonomy === 'asks_first' ? 'Ask me before sending' : 'Send on its own'], ['Channels', <ChannelChips key="c" channels={agent.channels} />],
    ['Who it answers', AUDIENCE_LABEL[replies?.audience ?? 'everyone']], ['New people reach it on', front || (agent.status === 'running' ? 'None: a newer responder or its audience setting' : 'None while it is not answering')],
    ['Booking link', replies?.bookingLink ?? 'None'],
  ] : [
    ['Template', templateLabel(agent.template).replace(' template', '')], ['Before it sends', agent.autonomy === 'asks_first' ? 'Ask me before sending' : 'Send on its own'], ['Channels', <ChannelChips key="c" channels={agent.channels} />],
    ['Schedule', formatSchedule(agent.window)], ['Next run', nextRunLabel(agent, now)], ['Stops when', describeStopRules(agent.stopRules)],
  ];
  return (
    <Page>
      <PageHeader title={agent.name} />
      <div className="tile ag-hd">
        <span className="ag-av" aria-hidden>{initials(agent.name)}</span>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}><h2>{agent.name}</h2><StatePill agent={agent} /></div>
          <div className="ag-muted" style={{ fontSize: 13 }}>{responder ? 'Answers people who write in' : templateLabel(agent.template)} · created {formatDate(agent.createdAt)}</div>
        </div>
        <div className="ag-hd-act">
          <AutonomySeg value={agent.autonomy} onChange={(autonomy) => update.mutate({ id: agent.id, patch: { autonomy } }, { onSuccess: (a) => { if (a.autonomyChange?.released) toast(a.autonomyChange.text); } })} />
          <button type="button" className={`ag-btn${paused || draft ? ' p' : ''}`} onClick={toggle} disabled={update.isPending}>{paused || draft ? <><Play size={14} /> {draft ? 'Start' : 'Resume'}</> : <><Pause size={14} /> Pause</>}</button>
        </div>
      </div>
      {agent.status === 'running' && !!agent.next?.holds.length && (
        <div className="tile ag-sec" role="status" aria-label="Held messages" style={{ background: 'var(--warning-soft, #fff7e6)' }}>
          {agent.next.holds.map((h) => <p key={h.leadId} style={{ fontSize: 13, margin: 0 }}>{h.text}.{h.fix ? ' If this is your own number, mark it as a test contact in People.' : ''}</p>)}
        </div>
      )}
      {!!agent.warnings?.length && (
        <div className="tile ag-sec" role="status" aria-label="Heads-up" data-testid="agent-warnings">
          <h3>Heads-up<small>Sent anyway. Information only.</small></h3>
          {agent.warnings.map((w) => <p key={w.code} style={{ fontSize: 13, margin: 0 }}>{w.message} <b>({w.count} {w.count === 1 ? 'message' : 'messages'})</b> <span className="ag-muted">{w.advice}</span></p>)}
        </div>
      )}
      {!responder && <p className="ag-muted" style={{ fontSize: 13, margin: '0 2px' }} data-testid="pacing-line">{pacingSummary(channels.data)}</p>}
      {responder && agent.status === 'running' && agent.next && <p className="ag-muted" style={{ fontSize: 13, margin: '0 2px' }} data-testid="answering-line">{agent.next.text}.</p>}
      <div className="ag-kpis">{agentKpis(agent).map((k) => <div key={k.label} className="tile ag-kpi"><small>{k.label}</small><b>{k.value}</b><em>{k.hint}</em></div>)}</div>
      <div className="tile ag-tabs" role="tablist" aria-label="Agent sections">
        {tabs.map((t) => (
          <button key={t.id} type="button" role="tab" id={`tab-${t.id}`} aria-selected={tab === t.id} aria-controls="agent-panel" onClick={() => setParams(t.id === 'o' ? {} : { t: t.id }, { replace: true })}>
            {t.label}{counts[t.id] !== undefined && <span className="c">{counts[t.id]}</span>}
          </button>
        ))}
      </div>
      <div className="ag-grid2">
        <div id="agent-panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
          {tab === 'o' && (
            <>
              <section className="tile ag-sec" aria-label="Performance"><h3>Performance</h3><AgentChart contacted={agent.daily.contacted} replied={agent.daily.replied} now={now} {...(responder ? { words: ['people answered', 'messages received'] as [string, string] } : {})} /></section>
              {!responder && <section className="tile ag-sec" aria-label="How it works"><h3>How it works<small>Read-only. Counts show who is at each step.</small></h3>
                {agent.flow.length ? <FlowMap nodes={agent.flow} /> : <p className="ag-muted" style={{ fontSize: 13 }}>The map appears once the agent has steps.</p>}</section>}
              {responder && <section className="tile ag-sec" aria-label="How it answers"><h3>How it answers</h3>
                <p style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{replies?.instructions || 'No special instructions yet. It answers from your business information.'}</p>
                <p className="ag-muted" style={{ fontSize: 13 }}>When it does not know something, it asks you. When you write to someone yourself, it steps back.</p></section>}
            </>
          )}
          {tab === 'a' && (activity.isLoading ? <Skeleton className="h-48 w-full" /> : <ActivityTable events={activity.data ?? []} now={now} />)}
          {tab === 's' && <StepsEditor agent={agent} />}
          {tab === 'g' && (responder ? <ResponderSettings agent={agent} /> : <SettingsForm agent={agent} />)}
        </div>
        <aside>
          <section className="tile ag-sec" aria-label="Details"><h3>Details</h3>{details.map(([k, v]) => <div key={k} className="ag-kv"><span>{k}</span><b>{v}</b></div>)}</section>
          {responder ? (
            <section className="tile ag-sec" aria-label="Spend"><h3>Spend</h3>
              <div className="ag-kv" style={{ padding: 0 }}><b style={{ fontSize: 15 }}>{formatInr(agent.spend7dInr)}</b><span>in the last 7 days</span></div></section>
          ) : (
            <section className="tile ag-sec" aria-label="Budget today"><h3>Budget today</h3>
              <div className="ag-kv" style={{ padding: 0 }}><b style={{ fontSize: 15 }}>{formatInr(agent.budget.usedInr)}</b><span>of {formatInr(agent.budget.limitInr)}</span></div>
              <div className="ag-meter" role="progressbar" aria-label="Budget used today" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${pct}%` }} /></div></section>
          )}
        </aside>
      </div>
    </Page>
  );
}
