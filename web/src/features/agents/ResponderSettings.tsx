import { useEffect, useState } from 'react';
import type { Agent, ChannelKind, ReplyAudience } from '@/api/types';
import { useUpdateAgent } from '@/api/hooks';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/sonner';
import { NO_REPLIES, ReplyFields, replyError } from './ReplyFields';
import { AUDIENCE_LABEL, CHANNEL_LABEL } from './logic';

const WRITTEN: ChannelKind[] = ['whatsapp', 'email', 'instagram', 'facebook'];

/** A responder's settings: name, channels, who it answers and how. No sending window, stop rules or budget: none apply to answering. */
export function ResponderSettings({ agent }: { agent: Agent }) {
  const update = useUpdateAgent();
  const [name, setName] = useState(agent.name);
  const [channels, setChannels] = useState(agent.channels);
  const [replies, setReplies] = useState(agent.replies ?? NO_REPLIES);
  const [perDay, setPerDay] = useState(String(replies.newPeoplePerDay));
  const saved = JSON.stringify([agent.name, agent.channels, agent.replies?.audience, agent.replies?.instructions, agent.replies?.bookingLink, agent.replies?.newPeoplePerDay]);
  useEffect(() => { const r = agent.replies ?? NO_REPLIES; setName(agent.name); setChannels(agent.channels); setReplies(r); setPerDay(String(r.newPeoplePerDay)); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved]);
  const on = agent.status === 'running';
  const problem = !name.trim() ? 'Give it a name' : !channels.length ? 'Pick at least one channel' : !perDay ? 'Enter how many new people it may answer a day' : null;
  const save = () => update.mutate(
    { id: agent.id, patch: { name: name.trim(), channels, replies: { ...replies, enabled: on, newPeoplePerDay: Number(perDay) } } },
    { onSuccess: () => toast('Settings saved.') },
  );
  const toggle = (c: ChannelKind) => setChannels((cur) => WRITTEN.filter((x) => (x === c ? !cur.includes(c) : cur.includes(x))));
  return (
    <section className="tile ag-sec" aria-label="Settings">
      <h3>Settings</h3>
      <div className="ag-fr"><label htmlFor="ag-name">Name</label><input id="ag-name" className="ag-in" style={{ width: '100%' }} maxLength={120} value={name} onChange={(e) => setName(e.target.value)} /></div>
      <div className="ag-fr"><div className="lbl" id="ag-chs">Channels<small>Where it answers</small></div>
        <div className="row" role="group" aria-labelledby="ag-chs">{WRITTEN.map((c) => <label key={c}><input type="checkbox" checked={channels.includes(c)} onChange={() => toggle(c)} /> {CHANNEL_LABEL[c]}</label>)}</div></div>
      <div className="ag-fr"><label htmlFor="ag-who">Who it answers</label>
        <select id="ag-who" className="ag-in" value={replies.audience} onChange={(e) => setReplies({ ...replies, audience: e.target.value as ReplyAudience })}>{(Object.keys(AUDIENCE_LABEL) as ReplyAudience[]).map((a) => <option key={a} value={a}>{AUDIENCE_LABEL[a]}</option>)}</select></div>
      <ReplyFields value={replies} onChange={setReplies} />
      <div className="ag-fr"><label htmlFor="ag-new">New people a day<small>People not on your list that it may answer</small></label>
        <input id="ag-new" className="ag-in" style={{ width: 120 }} inputMode="numeric" value={perDay} onChange={(e) => setPerDay(e.target.value.replace(/[^\d]/g, '').slice(0, 5))} /></div>
      <div className="ag-fr"><div className="lbl" id="ag-pause">Answering<small>{on ? 'It answers people as they write.' : 'It answers nobody until you start it.'}</small></div>
        <div className="row"><Switch aria-labelledby="ag-pause" checked={on} onCheckedChange={(v) => update.mutate({ id: agent.id, patch: { status: v ? 'running' : 'paused' } }, { onSuccess: () => toast(v ? 'It is answering now.' : 'Paused. It answers nobody until you resume.') })} /><span style={{ fontSize: 13 }}>{on ? 'On' : 'Off'}</span></div></div>
      <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}><button type="button" className="ag-btn p" disabled={!!problem || !!replyError(replies) || update.isPending} onClick={save}>Save settings</button>{problem && <span className="ag-err" role="alert" style={{ alignSelf: 'center' }}>{problem}</span>}</div>
    </section>
  );
}
