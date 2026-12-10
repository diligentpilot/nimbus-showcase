import type { TestRunBlock } from '@/api/chat-types';
import { Button } from '@/components/ui/button';
import { useChatActions } from '../actions';
import { BlockShell, ChannelIcon, DonePill, Kicker } from './shared';

/** "Preview": who would be contacted and the exact messages they would get. It writes nothing; then Approve and start. */
export function TestRunPreview({ data }: { data: TestRunBlock }) {
  const { action } = useChatActions();
  const started = data.status === 'started';
  const who = data.people[0]?.name.split(' ')[0];
  return (
    <BlockShell label={`Preview: ${data.agentName}`}>
      <div className="space-y-1 p-3.5">
        <Kicker>{started ? 'Preview, started' : 'Preview'}</Kicker>
        <h4 className="text-[15px] font-semibold leading-snug">{who ? `What ${who} would get` : 'What people would get'}</h4>
        <p className="text-xs text-muted-foreground">{started ? 'Started.' : `Nothing was sent. This only shows who would be contacted first. ${data.totalPeople} ${data.totalPeople === 1 ? 'person is' : 'people are'} in the first round.`}</p>
        <ul className="pt-1.5">
          {data.messages.map((m, i) => (
            <li key={`${m.person ?? ''}${m.to}${i}`} className="flex gap-3 border-t py-2 text-[13px] first:border-t-0">
              <b className="flex w-[104px] shrink-0 items-start gap-1.5 font-semibold"><ChannelIcon channel={m.channel} className="mt-[3px]" /><span className="min-w-0">{m.person && <span className="block truncate text-xs font-normal text-muted-foreground">{m.person}</span>}{m.to}</span></b>
              <span className="min-w-0 flex-1">
                {m.subject && <span className="block font-semibold">{m.subject}</span>}
                <span className="whitespace-pre-wrap">{m.text}</span>
                {m.held && <span className="mt-1 block text-xs text-warning-soft-foreground">Would be held: {m.reason || 'the sending rules say not now'}{m.retryAt ? `. Tries again ${m.retryAt}` : ''}</span>}
              </span>
            </li>
          ))}
        </ul>
        {started ? <DonePill>Started</DonePill> : (
          <div className="flex flex-wrap items-center gap-2 pt-1.5"><Button size="sm" className="rounded-xl" onClick={() => action('start_agent', data.runId)}>Approve and start</Button></div>
        )}
      </div>
    </BlockShell>
  );
}
