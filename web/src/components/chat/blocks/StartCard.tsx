import { useState } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import type { StartCardBlock } from '@/api/chat-types';
import { markFromNimbus } from '@/lib/setup-events';
import { Switch } from '@/components/ui/switch';
import { useChatActions } from '../actions';
import { BlockShell, ChannelIcon, Kicker } from './shared';

const OPEN: Record<string, string> = { whatsapp: '/integrations?open=whatsapp', email: '/integrations?open=email', call: '/integrations?open=voice' };

/**
 * "Ready to start": the plan in plain words, the channels it will use (and whether each one is connected), and the first messages it would send.
 * Information only: the one button ("Approve and start") is on the approval card right below it.
 */
export function StartCard({ data }: { data: StartCardBlock }) {
  const inRouter = useInRouterContext();
  const { setPlanAutonomy, sendText, acknowledge } = useChatActions();
  const [accepted, setAccepted] = useState(false);
  const [ackBusy, setAckBusy] = useState(false);
  const accept = () => { setAckBusy(true); setSaveError(''); acknowledge(data.ack!.version).then(() => setAccepted(true)).catch(() => setSaveError('I could not save that. Try again.')).finally(() => setAckBusy(false)); };
  const [alone, setAlone] = useState(data.autonomy === 'acts_alone');
  const [saveError, setSaveError] = useState('');
  const asks = !alone;
  // the inline switch: saved on the plan right away, so "Approve and start" (the button below, or just replying yes) starts it exactly as shown
  const flip = (v: boolean) => {
    setAlone(v); setSaveError('');
    setPlanAutonomy(data.agentId, v ? 'acts_alone' : 'asks_first').catch(() => { setAlone(!v); setSaveError('I could not save that change. Try again.'); });
  };
  const msgs = data.messages ?? [];
  return (
    <BlockShell label={data.change ? data.change.title : `Ready to start: ${data.agentName}`}>
      <div className="space-y-2 p-3.5">
        <Kicker>{data.change ? (data.change.kind === 'resume' ? 'Resume' : data.change.kind === 'merge' ? 'Merge' : 'Change') : 'Ready to start'}</Kicker>
        <h4 className="text-[15px] font-semibold leading-snug">{data.change ? data.change.title : data.agentName}</h4>
        {data.change && (
          <div className="space-y-1.5 rounded-lg border bg-card px-2.5 py-2 text-[13px]" data-testid="change-diff">
            {data.change.diff.map((d, i) => (
              <p key={i}><b className="font-semibold">{d.label}</b>{d.from ? <> <span className="text-muted-foreground line-through">{d.from}</span> <span aria-hidden>→</span></> : ': '} <span>{d.to}</span></p>
            ))}
            {data.change.impact.map((l, i) => <p key={`i${i}`} className="text-muted-foreground">{l}</p>)}
          </div>
        )}
        {data.check && (
          <div className={`rounded-lg px-2.5 py-2 text-[13px] ${data.check.verdict === 'will_not_work' ? 'bg-danger-soft text-danger-soft-foreground' : data.check.verdict === 'ready_with_heads_up' ? 'bg-warning-soft text-warning-soft-foreground' : 'bg-success-soft text-success-soft-foreground'}`} data-testid="preflight" data-verdict={data.check.verdict}>
            <p className="font-semibold">{data.check.line}</p>
            {data.check.blockers.map((b, i) => <p key={`b${i}`}>{b}</p>)}
            {data.check.headsUps.map((h, i) => <p key={`h${i}`} className="text-xs">{h}</p>)}
            {data.check.fixes.length > 0 && data.check.verdict === 'will_not_work' && (
              <p className="mt-1 flex flex-wrap gap-2">{data.check.fixes.map((f) => (f.href && inRouter ? <Link key={f.id} to={f.href.replace(/^\/app/, '')} onClick={markFromNimbus} className="font-medium underline underline-offset-2">{f.label}</Link> : <span key={f.id} className="font-medium">{f.label}</span>))}</p>
            )}
            {data.check.sends.length > 0 && (
              <details className="mt-1 text-xs"><summary className="cursor-pointer font-medium">Every message it would send{data.check.moreSends ? ` (first ${data.check.sends.length} of ${data.check.sends.length + data.check.moreSends})` : ''}</summary>
                <ul className="mt-1 space-y-0.5">{data.check.sends.map((s, i) => <li key={i}><b>{s.when}</b> · {s.channel} · {s.person}: {s.text}</li>)}</ul></details>
            )}
            {data.check.note && <p className="mt-1 text-xs">{data.check.note}</p>}
          </div>
        )}
        {data.goal && <p className="text-[13px] text-muted-foreground">{data.goal}</p>}
        <ul className="flex flex-wrap gap-2" aria-label="Channels it will use">
          {data.channels.map((c) => (
            <li key={c.channel} className="flex items-center gap-1.5 rounded-full bg-accent px-2.5 py-1 text-[13px] font-semibold text-accent-foreground" data-connected={c.connected}>
              <ChannelIcon channel={c.channel} className="size-[14px]" />{c.name}
              <span className={c.connected ? 'font-normal text-success-soft-foreground' : 'font-normal text-warning-soft-foreground'}>{c.connected ? 'Connected' : c.channel === 'call' ? 'Not set up yet' : 'Not connected'}</span>
              {!c.connected && c.channel !== 'call' && inRouter && <Link to={OPEN[c.channel] ?? '/integrations'} onClick={markFromNimbus} className="font-medium underline underline-offset-2">Connect {c.name}</Link>}
            </li>
          ))}
        </ul>
        <ol className="space-y-0.5 text-[13px]">
          {data.steps.map((s, i) => <li key={s.id} className="flex gap-2"><span className="w-4 shrink-0 tabular-nums text-muted-foreground">{i + 1}.</span><span>{s.text}{s.timing && <span className="text-muted-foreground"> ({s.timing})</span>}</span></li>)}
        </ol>
        <p className="text-[13px] text-muted-foreground">{data.schedule}. {data.switchable ? '' : asks ? 'Ask me before sending. ' : 'Sends on its own. '}Stops when {data.stopWhen.join(' or ')}.</p>
        {data.switchable && (
          <div className="flex items-center justify-between gap-3 rounded-xl border bg-card px-3 py-2" data-testid="autonomy-switch">
            <span className="text-[13px]"><b className="font-semibold">{alone ? 'Send on its own' : 'Ask me before sending'}</b><span className="block text-xs text-muted-foreground">{alone ? 'Each message goes out by itself, following your sending rules.' : 'Each message waits for your OK before it goes out.'}</span></span>
            <Switch aria-label="Send on its own" checked={alone} onCheckedChange={flip} />
          </div>
        )}
        {saveError && <p role="alert" className="text-xs text-danger-soft-foreground">{saveError}</p>}
        {data.notes && data.notes.length > 0 && <ul className="space-y-1 text-[13px]">{data.notes.map((n, i) => <li key={i} className="rounded-lg bg-warning-soft px-2.5 py-1.5 text-warning-soft-foreground">{n}</li>)}</ul>}
        {data.headsUp && data.headsUp.lines.length > 0 && (
          <div className="rounded-lg bg-warning-soft px-2.5 py-1.5 text-[13px] text-warning-soft-foreground" data-testid="heads-up">
            <p className="text-[12px] font-semibold">Heads-up</p>
            {data.headsUp.lines.map((l, i) => <p key={i}>{l}</p>)}
            {data.headsUp.detail.length > 0 && <details className="mt-1 text-xs"><summary className="cursor-pointer font-medium">More detail</summary>{data.headsUp.detail.map((l, i) => <p key={i} className="mt-0.5">{l}</p>)}</details>}
            <p className="mt-1 text-xs">Information only: nothing is held back.</p>
          </div>
        )}
        {data.ack && !accepted && (
          <div className="rounded-xl border bg-card px-3 py-2 text-[13px]" data-testid="responsibility-note">
            <p>{data.ack.text}</p>
            <p className="mt-1 text-xs text-muted-foreground">Tapping Approve and start (or replying yes) counts as accepting this.</p>
            <button type="button" disabled={ackBusy} onClick={accept} className="mt-2 rounded-xl bg-primary px-3 py-1.5 text-[13px] font-semibold text-primary-foreground disabled:opacity-60">{data.ack.button}</button>
          </div>
        )}
        {data.ack && accepted && <p className="text-xs text-muted-foreground" data-testid="responsibility-accepted">Thanks, noted. You will not be asked again.</p>}
        {data.testContactOffer && <button type="button" className="rounded-xl border px-3 py-1.5 text-[13px] font-semibold hover:bg-accent" onClick={() => sendText(`${data.testContactOffer!.name.split(' ')[0]} is my own number`)}>{data.testContactOffer.name.split(' ')[0]} is my own number</button>}
        {msgs.length > 0 && (
          <details data-testid="first-messages">
            <summary className="cursor-pointer text-[12px] font-semibold text-muted-foreground">{data.sample ? 'Example of the first messages (sample people, nobody is contacted)' : `First messages${data.totalPeople ? `, ${data.totalPeople} ${data.totalPeople === 1 ? 'person' : 'people'} in the first round` : ''}`}</summary>
            <ul>
              {msgs.map((m, i) => (
                <li key={`${m.to}${i}`} className="flex gap-3 border-t py-2 text-[13px] first:border-t-0">
                  <b className="flex w-[104px] shrink-0 items-start gap-1.5 font-semibold"><ChannelIcon channel={m.channel} className="mt-[3px]" /><span className="min-w-0">{m.person && <span className="block truncate text-xs font-normal text-muted-foreground">{m.person}</span>}{m.to}</span></b>
                  <span className="min-w-0 flex-1">
                    {m.subject && <span className="block font-semibold">{m.subject}</span>}
                    <span className="whitespace-pre-wrap">{m.text}</span>
                    {m.held && <span className="mt-1 block text-xs text-warning-soft-foreground">{m.reason || 'Held by the sending rules'}</span>}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}
        <p className="text-[13px]">{data.nextLine}</p>
      </div>
    </BlockShell>
  );
}
