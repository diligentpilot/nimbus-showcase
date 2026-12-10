import { useState } from 'react';
import { Check, ChevronRight, Circle, TriangleAlert } from 'lucide-react';
import type { ToolCallMessagePartProps } from '@assistant-ui/react';
import { cn } from '@/lib/utils';

interface ToolMeta { label?: string; access?: 'read' | 'write'; state?: string }

/**
 * One line per tool step: status icon, human sentence, read/write tag, expandable detail.
 * A step that is still running shows a STILL marker, never a spinner: the "Nimbus is working..." line is the one loader of the turn.
 */
export function ToolRow(props: ToolCallMessagePartProps) {
  const [open, setOpen] = useState(false);
  const meta = ((props as unknown as { artifact?: ToolMeta }).artifact ?? {}) as ToolMeta;
  const label = meta.label ?? props.toolName.replace(/_/g, ' ');
  const failed = props.isError;
  const done = props.result !== undefined && !failed;
  return (
    <div className="my-1 text-[13px]" data-testid="tool-row">
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-muted-foreground hover:bg-accent/60">
        <span aria-hidden className="flex size-4 items-center justify-center">
          {failed ? <TriangleAlert className="size-3.5 text-danger" /> : done ? <Check className="size-3.5 text-success" /> : <Circle data-testid="tool-running" className="size-2.5 text-muted-foreground" />}
        </span>
        <span className="min-w-0 flex-1 truncate">{label}{done && typeof props.result === 'string' ? `: ${props.result}` : ''}</span>
        <span className="rounded-full bg-muted px-1.5 py-px text-[11px]">{meta.access === 'write' ? 'writes' : 'reads'}</span>
        <ChevronRight aria-hidden className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
      </button>
      {open && <pre className="ml-6 mt-1 overflow-x-auto rounded-md bg-muted p-2 font-mono text-xs">{JSON.stringify({ tool: props.toolName, args: props.args, result: props.result }, null, 1)}</pre>}
    </div>
  );
}
