import type { PlanCardBlock } from '@/api/chat-types';
import { Button } from '@/components/ui/button';
import { useChatActions } from '../actions';
import { BlockShell, ChannelIcon, DonePill, Kicker } from './shared';

/** "New agent" plan: channel pills joined by "then", a repeat line, when it stops, and Looks right / Change something. */
export function PlanCard({ data }: { data: PlanCardBlock }) {
  const { action, sendText } = useChatActions();
  const approved = data.status === 'approved';
  return (
    <BlockShell label={`Plan: ${data.name}`}>
      <div className="space-y-2 p-3.5">
        <Kicker>New agent</Kicker>
        <h4 className="text-[15px] font-semibold leading-snug">{data.name}</h4>
        <ol className="flex flex-wrap items-center gap-2 py-1">
          {data.steps.map((s, i) => (
            <li key={s.id} className="flex items-center gap-2">
              {i > 0 && <span aria-hidden className="text-xs text-muted-foreground">then</span>}
              <span className="flex items-center gap-2 rounded-full bg-accent px-2.5 py-1.5 text-[13px] font-semibold text-accent-foreground">{s.channel && <ChannelIcon channel={s.channel} className="size-[15px]" />}{s.text}{s.timing && <span className="font-normal text-muted-foreground"> {s.timing}</span>}</span>
            </li>
          ))}
        </ol>
        {data.summary && <p className="text-[13px] text-muted-foreground">{data.summary}</p>}
        {!!data.details?.length && <ul className="space-y-0.5 text-[13px] text-muted-foreground">{data.details.map((d) => <li key={d}>{d}</li>)}</ul>}
        {!!data.missing?.length && <p className="text-[13px] font-medium">Still needed: {data.missing.join(', ')}.</p>}
        <p className="text-[13px] text-muted-foreground">Stops when {data.stopWhen.join(' or ')}.</p>
        {approved ? <DonePill>Plan approved</DonePill> : (
          <div className="flex flex-wrap items-center gap-2 pt-1.5">
            <Button size="sm" className="rounded-xl" onClick={() => action('approve_plan', data.planId)}>Looks right</Button>
            <Button size="sm" variant="ghost" className="rounded-xl text-muted-foreground" onClick={() => sendText('I want to change something')}>Change something</Button>
          </div>
        )}
      </div>
    </BlockShell>
  );
}
