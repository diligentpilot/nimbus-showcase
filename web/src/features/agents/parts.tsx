import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { Agent, Autonomy, ChannelKind } from '@/api/types';
import { ALL_CHANNELS, CHANNEL_LABEL, CHANNEL_LETTER, STATE_LABEL, agentState, type AgentState, type Tone } from './logic';
import './agents.css';

const STATE_TONE: Record<AgentState, Tone> = { working: 'ok', finished: '', paused: '', attention: 'warn', draft: 'info' };

export function Pill({ tone = '', dot, children }: { tone?: Tone; dot?: boolean; children: ReactNode }) {
  return <span className={`ag-pill ${tone}`}>{dot && <i aria-hidden />}{children}</span>;
}
export function StatePill({ agent }: { agent: Pick<Agent, 'status' | 'health'> }) {
  const s = agentState(agent);
  return <Pill tone={STATE_TONE[s]} dot>{STATE_LABEL[s]}</Pill>;
}
/** Letters for the channels an agent may use: V voice, W WhatsApp, E email. */
export function ChannelChips({ channels }: { channels: ChannelKind[] }) {
  const on = ([...ALL_CHANNELS, 'instagram', 'facebook'] as ChannelKind[]).filter((c) => channels.includes(c));
  return <span aria-label={on.map((c) => CHANNEL_LABEL[c]).join(', ') || 'No channels'}>{on.map((c) => <span key={c} className="ag-ch" title={CHANNEL_LABEL[c]} aria-hidden>{CHANNEL_LETTER[c]}</span>)}</span>;
}
export function HealthBar({ score }: { score: number }) {
  return <span><span className={`ag-bar${score < 60 ? ' w' : ''}`} aria-hidden><i style={{ width: `${score}%` }} /></span>{score}</span>;
}
/** Plain words for the agent's brake (stored as asks_first / acts_alone). */
export const autonomyLabel = (v: Autonomy) => (v === 'asks_first' ? 'Ask me before sending' : 'Send on its own');

/** The two-state autonomy control, always visible. Clicks do not bubble so it can sit inside a clickable row. */
export function AutonomySeg({ value, onChange, disabled }: { value: Autonomy; onChange: (v: Autonomy) => void; disabled?: boolean }) {
  return (
    <span className="ag-seg" role="group" aria-label="Before it sends" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      {(['asks_first', 'acts_alone'] as const).map((v) => (
        <button key={v} type="button" aria-pressed={value === v} disabled={disabled} onClick={() => value !== v && onChange(v)}>{autonomyLabel(v)}</button>
      ))}
    </span>
  );
}

const clock = (iso: string) => new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/**
 * The agent's REAL state (unit 6.11), from the server: people in the flow (a red "Nobody is in it" with a one-tap Add people), the next send,
 * the last send, current holds and heads-ups, and Edit, which opens a chat with Nimbus about this agent. Clicks do not bubble (it sits in a row).
 */
export function RealState({ agent }: { agent: Agent }) {
  const stop = { onClick: (e: React.MouseEvent) => e.stopPropagation(), onKeyDown: (e: React.KeyboardEvent) => e.stopPropagation() };
  const live = agent.status !== 'draft';
  const empty = live && (agent.people?.inFlow ?? 1) === 0;
  const everAdded = agent.people?.ever ?? 0;
  const finished = empty && everAdded > 0; // people were in it and all of them have finished: done, not a problem
  const nobody = empty && everAdded === 0; // nobody was ever added: that is the problem worth a red line (when it is running)
  const holds = agent.next?.holds.length ?? 0;
  const warns = agent.warnings?.length ?? 0;
  return (
    <div className="ag-real" data-testid="real-state" {...stop} style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 12 }}>
      {finished
        ? <span data-testid="finished">Everyone has finished ({everAdded} {everAdded === 1 ? 'person' : 'people'}) <Link to="/people" className="underline">Add people</Link></span>
        : nobody
          ? <span style={agent.status === 'running' ? { color: 'var(--danger, #b42318)', fontWeight: 600 } : undefined} data-testid="nobody">Nobody is in it <Link to="/people" className="underline">Add people</Link></span>
          : <span data-testid="people">{agent.people ? `${agent.people.inFlow} in the flow${agent.people.ever > agent.people.inFlow ? `, ${agent.people.ever} ever` : ''}` : ''}</span>}
      {agent.status === 'running' && agent.next && !empty && <span className="ag-muted" data-testid="next-send">{agent.next.text}</span>}
      <span className="ag-muted" data-testid="last-send">{agent.lastSendAt ? `Last send ${clock(agent.lastSendAt)}` : 'Nothing sent yet'}</span>
      {(holds > 0 || warns > 0) && <span className="ag-muted" data-testid="holds">{holds > 0 ? `${holds} held` : ''}{holds > 0 && warns > 0 ? ', ' : ''}{warns > 0 ? `${warns} heads-up${warns === 1 ? '' : 's'}` : ''}</span>}
      <Link to={`/?ask=edit&agent=${encodeURIComponent(agent.name)}`} className="underline" data-testid="edit-agent">Edit with Nimbus</Link>
    </div>
  );
}
