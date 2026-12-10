import { Check, Circle } from 'lucide-react';
import type { SetupChecklistBlock } from '@/api/chat-types';
import { cn } from '@/lib/utils';
import { CardActionButton } from './CardAction';
import { BlockShell, Kicker } from './shared';

/** Readiness card: each item is done or still to do, with a short line and (for the next step) a button. `updated`/`changed` come from the server when it replaces an earlier checklist. */
export function SetupChecklist({ data }: { data: SetupChecklistBlock }) {
  const items = data.items ?? [];
  return (
    <BlockShell label={data.title}>
      <div className="space-y-2.5 p-3.5">
        <div className="flex items-center gap-2">
          <Kicker>{data.title}</Kicker>
          {data.updated && <span className="rounded-full bg-info-soft px-2 py-0.5 text-[11px] font-semibold text-info-soft-foreground">Updated</span>}
          <span className="ml-auto text-xs tabular-nums text-muted-foreground">{data.progress.done} of {data.progress.total} done</span>
        </div>
        <ul className="divide-y">
          {items.map((i) => (
            <li key={i.id} className="flex items-start gap-2.5 py-2" data-done={i.done}>
              <span aria-hidden className={cn('mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full', i.done ? 'bg-success-soft text-success-soft-foreground' : 'border text-muted-foreground')}>{i.done ? <Check className="size-3" strokeWidth={3} /> : <Circle className="size-2" />}</span>
              <div className="min-w-0 flex-1">
                <p className="text-[14px] font-medium">{i.label}{i.changed && <span className="ml-2 rounded-full bg-info-soft px-1.5 py-px text-[11px] font-semibold text-info-soft-foreground">Changed</span>}<span className="sr-only">{i.done ? ', done' : ', still to do'}</span></p>
                {i.detail && <p className="text-[13px] text-muted-foreground">{i.detail}</p>}
              </div>
              {i.action && !i.done && <CardActionButton action={i.action} variant="outline" />}
            </li>
          ))}
        </ul>
        {data.action && <div className="pt-1"><CardActionButton action={data.action} /></div>}
      </div>
    </BlockShell>
  );
}
