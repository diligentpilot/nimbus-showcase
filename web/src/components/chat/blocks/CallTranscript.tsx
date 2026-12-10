import { useState } from 'react';
import { ChevronDown, Phone } from 'lucide-react';
import type { CallTranscriptBlock } from '@/api/chat-types';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { BlockShell } from './shared';

export function CallTranscript({ data }: { data: CallTranscriptBlock }) {
  const [open, setOpen] = useState(false);
  const mins = Math.floor(data.durationSec / 60), secs = data.durationSec % 60;
  return (
    <BlockShell label={`Call with ${data.contactName}`}>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <div className="flex items-center gap-2"><Phone aria-hidden className="size-4 text-primary" /><h4 className="text-[15px] font-semibold">Call with {data.contactName}</h4><span className="text-xs text-muted-foreground">{mins}m {secs}s</span></div>
        <Badge variant="success">{data.outcome}</Badge>
      </div>
      {data.summary && <p className="px-4 pb-3 text-[13px] text-muted-foreground">{data.summary}</p>}
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex w-full items-center justify-between border-t bg-muted/60 px-4 py-2 text-left text-[13px] font-medium">
        {open ? 'Hide transcript' : 'Show transcript'}<ChevronDown aria-hidden className={cn('size-4 transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <ol className="space-y-2 px-4 py-3">
          {data.lines.map((l, i) => (
            <li key={i} className={cn('flex flex-col gap-0.5', l.who === 'agent' ? 'items-start' : 'items-end')}>
              <span className="text-xs text-muted-foreground">{l.who === 'agent' ? 'Assistant' : data.contactName}</span>
              <span className={cn('max-w-[85%] rounded-lg px-3 py-1.5 text-sm', l.who === 'agent' ? 'bg-accent text-accent-foreground' : 'bg-secondary text-secondary-foreground')}>{l.text}</span>
            </li>
          ))}
        </ol>
      )}
    </BlockShell>
  );
}
