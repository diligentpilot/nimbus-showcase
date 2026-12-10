import { useEffect, useMemo, useRef, useState } from 'react';
import { Clock } from 'lucide-react';
import { useAgents, useApprovals, useFeed, useForgetMemory, useJobs, useMemory } from '@/api/hooks';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { buildRecent, buildWorkingOn, groupMemory, MEMORY_NOTE } from '@/lib/activity';
import { cn } from '@/lib/utils';

/** One memory line with Forget. It fades out for 260ms, then the item is removed from the store (and never used again). */
export function MemoryRow({ text, onForget }: { text: string; onForget: () => void }) {
  const [gone, setGone] = useState(false);
  const t = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(t.current), []);
  return (
    <div className={cn('flex items-start gap-2.5 py-1.5 leading-snug transition-opacity duration-[260ms] motion-reduce:transition-none', gone && 'opacity-0')} data-testid="memory-item">
      <span className="flex-1">{text}</span>
      <button type="button" aria-label={`Forget: ${text}`} disabled={gone} onClick={() => { setGone(true); t.current = window.setTimeout(onForget, 260); }}
        className="rounded-md px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">Forget</button>
    </div>
  );
}

function Sec({ children }: { children: string }) { return <p className="mb-1 mt-3 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground first:mt-1">{children}</p>; }

/** The panel inside the popover: two tabs, Activity (Working on, Recent) and Memory (three groups plus the note). */
export function ActivityPanel({ checked }: { checked: string }) {
  const [tab, setTab] = useState<'a' | 'm'>('a');
  const agents = useAgents().data ?? [];
  const approvals = useApprovals('pending').data ?? [];
  const feed = useFeed().data ?? [];
  const jobs = (useJobs().data ?? []).filter((j) => ['planning', 'working', 'waiting_on_owner', 'blocked'].includes(j.status));
  const memory = useMemory().data ?? [];
  const forget = useForgetMemory();
  const working = useMemo(() => buildWorkingOn(agents, approvals), [agents, approvals]);
  const recent = useMemo(() => buildRecent(feed, new Date()), [feed]);
  const groups = useMemo(() => groupMemory(memory), [memory]);
  return (
    <div role="dialog" aria-label="Nimbus activity">
      <div className="mb-1.5 flex items-baseline justify-between"><b className="text-[14px]">Nimbus</b><span className="text-xs text-muted-foreground">{checked}</span></div>
      <div role="tablist" aria-label="Activity and memory" className="mb-2 flex gap-1 rounded-[10px] bg-secondary p-[3px]">
        {([['a', 'Activity'], ['m', 'Memory']] as const).map(([id, label]) => (
          <button key={id} role="tab" type="button" id={`ap-tab-${id}`} aria-selected={tab === id} aria-controls={`ap-panel-${id}`} onClick={() => setTab(id)}
            className={cn('flex-1 rounded-lg px-2 py-1 text-[13px] text-muted-foreground', tab === id && 'bg-card font-semibold text-foreground shadow-[0_1px_2px_rgb(40_70_100/0.12)]')}>{label}</button>
        ))}
      </div>
      {tab === 'a' ? (
        <div role="tabpanel" id="ap-panel-a" aria-labelledby="ap-tab-a">
          <Sec>Working on</Sec>
          {working.length === 0 && jobs.length === 0 && <p className="py-1 text-muted-foreground">Nothing is running right now.</p>}
          {jobs.map((j) => (
            <div key={j.id} className="flex items-baseline gap-2.5 py-1 leading-snug" data-testid="nimbus-job">
              <i aria-hidden className={cn('size-2 shrink-0 -translate-y-px rounded-full', j.waiting ? 'bg-[#FFB27A]' : 'bg-[#8FD6A8]')} />
              <span>{j.line}</span>
            </div>
          ))}
          {working.map((w) => (
            <div key={w.id} className="flex items-baseline gap-2.5 py-1 leading-snug">
              <i aria-hidden className={cn('size-2 shrink-0 -translate-y-px rounded-full', w.tone === 'wait' ? 'bg-[#FFB27A]' : 'bg-[#8FD6A8]')} />
              <span><b className="font-semibold">{w.name}</b> {w.text}</span>
            </div>
          ))}
          <Sec>Recent</Sec>
          {recent.map((r) => (
            <div key={r.id} className="flex items-baseline gap-2.5 py-1 leading-snug"><em className="min-w-[58px] text-xs not-italic tabular-nums text-muted-foreground">{r.when}</em><span>{r.text}</span></div>
          ))}
        </div>
      ) : (
        <div role="tabpanel" id="ap-panel-m" aria-labelledby="ap-tab-m">
          {groups.length === 0 && <p className="py-1 text-muted-foreground">I am not remembering anything yet. Tell me about your business and I will keep it here.</p>}
          {groups.map((g) => (
            <div key={g.id}><Sec>{g.title}</Sec>{g.items.map((m) => <MemoryRow key={m.id} text={m.text} onForget={() => forget.mutate(m.id)} />)}</div>
          ))}
          <p className="mb-0.5 mt-2.5 text-xs leading-snug text-muted-foreground">{MEMORY_NOTE}</p>
        </div>
      )}
    </div>
  );
}

/** Top-tile "Activity" button. Opens a popover tile; closes on outside click and Esc (Radix). */
export function ActivityMenu({ checked }: { checked: string }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" aria-haspopup="dialog" className="tile tile-lift flex h-10 items-center gap-2 rounded-[14px] px-3.5 text-[13px] font-semibold max-[860px]:px-3">
          <Clock aria-hidden className="size-4" /><span className="max-[420px]:sr-only">Activity</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={8} className="w-[340px] max-w-[calc(100vw-24px)] rounded-[14px] p-3.5 text-[13px]"><ActivityPanel checked={checked} /></PopoverContent>
    </Popover>
  );
}
