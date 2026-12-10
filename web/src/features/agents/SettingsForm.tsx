import { useEffect, useState } from 'react';
import type { Agent, AgentReplies, ChannelKind, ScheduleDays } from '@/api/types';
import { useUpdateAgent } from '@/api/hooks';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/sonner';
import { NO_REPLIES, ReplyFields, replyError } from './ReplyFields';
import { ALL_CHANNELS, CHANNEL_LABEL, DAYS_LABEL, DAYS_OPTIONS, describeStopRules, formatSchedule, scheduleError } from './logic';

const RULES = [
  { key: 'booked', label: 'A meeting is booked', hint: 'Stop when they agree to a meeting' },
  { key: 'optedOut', label: 'They opt out', hint: 'Stop when they ask not to be contacted' },
  { key: 'replied', label: 'They reply', hint: 'Stop at the first reply and hand it to you' },
] as const;

const repliesOf = (a: Agent): AgentReplies => a.replies ?? NO_REPLIES;

/** Goal, schedule, channels, daily budget, stop rules and pause. Saved together; pause applies at once. */
export function SettingsForm({ agent }: { agent: Agent }) {
  const update = useUpdateAgent();
  const [goal, setGoal] = useState(agent.goal);
  const [win, setWin] = useState(agent.window);
  const [channels, setChannels] = useState<ChannelKind[]>(agent.channels);
  const [limit, setLimit] = useState(String(agent.budget.limitInr));
  const [rules, setRules] = useState(agent.stopRules);
  const [replies, setReplies] = useState(() => repliesOf(agent));
  // Reset the draft only when the saved values change, not on every refetch (so pausing does not wipe unsaved edits).
  const saved = JSON.stringify([agent.goal, agent.window, agent.channels, agent.budget.limitInr, agent.stopRules, repliesOf(agent)]);
  useEffect(() => { setGoal(agent.goal); setWin(agent.window); setChannels(agent.channels); setLimit(String(agent.budget.limitInr)); setRules(agent.stopRules); setReplies(repliesOf(agent)); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved]);
  const err = scheduleError(win);
  const limitNum = Number(limit);
  const limitErr = !limit.trim() || !Number.isFinite(limitNum) || limitNum < 0 ? 'Enter a daily budget in rupees' : null;
  const paused = agent.status === 'paused';
  const save = () => update.mutate(
    { id: agent.id, patch: { goal: goal.trim(), window: win, schedule: formatSchedule(win), channels, stopRules: rules, budget: { ...agent.budget, limitInr: Math.round(limitNum) }, replies } },
    { onSuccess: () => toast('Settings saved.') },
  );
  const toggleChannel = (c: ChannelKind) => setChannels((cur) => (cur.includes(c) ? cur.filter((x) => x !== c) : ALL_CHANNELS.filter((x) => x === c || cur.includes(x))));
  return (
    <section className="tile ag-sec" aria-label="Settings">
      <h3>Settings</h3>
      <div className="ag-fr"><label htmlFor="ag-goal">Goal<small>What this agent is working towards</small></label><input id="ag-goal" className="ag-in" style={{ width: '100%' }} value={goal} onChange={(e) => setGoal(e.target.value)} /></div>
      <div className="ag-fr">
        <div className="lbl" id="ag-sch">Schedule<small>When it may contact people (India time). {formatSchedule(win)}</small></div>
        <div>
          <div className="row" role="group" aria-labelledby="ag-sch">
            <select className="ag-in" aria-label="Days" value={win.days} onChange={(e) => setWin({ ...win, days: e.target.value as ScheduleDays })}>{DAYS_OPTIONS.map((d) => <option key={d} value={d}>{DAYS_LABEL[d]}</option>)}</select>
            <input className="ag-in" type="time" aria-label="From" value={win.from} onChange={(e) => setWin({ ...win, from: e.target.value })} />
            <span className="ag-muted">to</span>
            <input className="ag-in" type="time" aria-label="To" value={win.to} onChange={(e) => setWin({ ...win, to: e.target.value })} />
          </div>
          {err && <p className="ag-err" role="alert">{err}</p>}
        </div>
      </div>
      <div className="ag-fr"><div className="lbl" id="ag-chs">Channels<small>Which it may use</small></div>
        <div className="row" role="group" aria-labelledby="ag-chs">{ALL_CHANNELS.map((c) => <label key={c}><input type="checkbox" checked={channels.includes(c)} onChange={() => toggleChannel(c)} /> {CHANNEL_LABEL[c]}</label>)}</div></div>
      <div className="ag-fr"><div className="lbl" id="ag-stop">Stop rules<small>{describeStopRules(rules)}</small></div>
        <div role="group" aria-labelledby="ag-stop" style={{ display: 'grid', gap: 10 }}>
          {RULES.map((r) => (
            <div key={r.key} className="row" style={{ flexWrap: 'nowrap', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 13 }}><b style={{ fontWeight: 600 }}>{r.label}</b><small className="ag-muted" style={{ display: 'block', fontSize: 12 }}>{r.hint}</small></span>
              <Switch aria-label={r.label} checked={rules[r.key]} onCheckedChange={(v) => setRules({ ...rules, [r.key]: v })} />
            </div>
          ))}
        </div></div>
      <div className="ag-fr"><label htmlFor="ag-budget">Daily budget<small>It stops for the day at this amount</small></label>
        <div><div className="row"><span className="ag-muted">Rs</span><input id="ag-budget" className="ag-in" style={{ width: 120 }} inputMode="numeric" value={limit} onChange={(e) => setLimit(e.target.value.replace(/[^\d]/g, ''))} /></div>{limitErr && <p className="ag-err" role="alert">{limitErr}</p>}</div></div>
      <div className="ag-fr"><div className="lbl" id="ag-ans">Answer replies<small>When people this agent contacted write back, answer them. Pausing the agent stops this too.</small></div>
        <div className="row"><Switch aria-labelledby="ag-ans" checked={replies.enabled} onCheckedChange={(enabled) => setReplies({ ...replies, enabled })} /><span style={{ fontSize: 13 }}>{replies.enabled ? 'On' : 'Off'}</span></div></div>
      {replies.enabled && <ReplyFields value={replies} onChange={setReplies} />}
      <div className="ag-fr"><div className="lbl" id="ag-pause">Pause<small>{paused ? 'Everyone stays where they are until you resume.' : 'Stops all contact. Everyone stays where they are.'}</small></div>
        <div className="row"><Switch aria-labelledby="ag-pause" checked={paused} disabled={agent.status === 'draft'} onCheckedChange={(v) => update.mutate({ id: agent.id, patch: { status: v ? 'paused' : 'running' } }, { onSuccess: () => toast(v ? 'Paused. Everyone stays where they are.' : 'Resumed. The agent will pick up where it left off.') })} /><span style={{ fontSize: 13 }}>{paused ? 'Paused' : 'Running'}</span></div></div>
      <div style={{ display: 'flex', gap: 8, marginTop: 8 }}><button type="button" className="ag-btn p" disabled={!!err || !!limitErr || !!(replies.enabled && replyError(replies)) || !channels.length || update.isPending} onClick={save}>Save settings</button>{!channels.length && <span className="ag-err" role="alert" style={{ alignSelf: 'center' }}>Pick at least one channel</span>}</div>
    </section>
  );
}
