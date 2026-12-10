import type { WorkflowPreviewBlock } from '@/api/chat-types';
import { BlockShell, Kicker } from './shared';

const KIND: Record<string, string> = { message: 'Message', wait: 'Wait', condition: 'Check', handoff: 'Hand to you', call: 'Call', task: 'Task' };

/** Read-only flow: what starts it, then each step in order. */
export function WorkflowPreview({ data }: { data: WorkflowPreviewBlock }) {
  return (
    <BlockShell label={data.title}>
      <div className="space-y-2 p-3.5">
        <Kicker>{data.title}</Kicker>
        <p className="text-[13px] text-muted-foreground">Starts when: {data.trigger}</p>
        <ol className="space-y-1.5">
          {(data.steps ?? []).map((s, i) => (
            <li key={s.id} className="flex items-start gap-2.5 text-[14px]">
              <span aria-hidden className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-semibold tabular-nums">{i + 1}</span>
              <div><p><span className="mr-1.5 rounded-full bg-muted px-1.5 py-px text-[11px] text-muted-foreground">{KIND[s.kind] ?? s.kind}</span>{s.label}</p>{s.detail && <p className="text-[13px] text-muted-foreground">{s.detail}</p>}</div>
            </li>
          ))}
        </ol>
      </div>
    </BlockShell>
  );
}
