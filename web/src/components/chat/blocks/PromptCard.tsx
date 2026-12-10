import { useState } from 'react';
import type { PromptBlock } from '@/api/chat-types';
import { Button } from '@/components/ui/button';
import { useChatActions } from '../actions';
import { BlockShell, Kicker } from './shared';

/** A question with choices (or a few fields). The answer goes back as the next message, one `field: value` line each. */
export function PromptCard({ data }: { data: PromptBlock }) {
  const { sendText } = useChatActions();
  const [picked, setPicked] = useState<string[]>([]);
  const [vals, setVals] = useState<Record<string, string>>({});
  const [sent, setSent] = useState(false);
  const send = (text: string) => { setSent(true); sendText(text); };
  return (
    <BlockShell label={data.question}>
      <div className="space-y-2.5 p-3.5">
        <Kicker>Question</Kicker>
        <p className="text-[14px] font-medium">{data.question}</p>
        {data.promptKind === 'choice' ? (
          <div className="flex flex-wrap gap-2">
            {(data.options ?? []).map((o) => (
              <Button key={o.value} size="sm" variant={picked.includes(o.value) ? 'default' : 'outline'} disabled={sent} aria-pressed={data.multi ? picked.includes(o.value) : undefined}
                onClick={() => (data.multi ? setPicked((p) => (p.includes(o.value) ? p.filter((x) => x !== o.value) : [...p, o.value])) : send(o.label))}>{o.label}</Button>
            ))}
            {data.multi && <Button size="sm" disabled={sent || !picked.length} onClick={() => send((data.options ?? []).filter((o) => picked.includes(o.value)).map((o) => o.label).join(', '))}>Send</Button>}
          </div>
        ) : (
          <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); send((data.fields ?? []).map((f) => `${f.name}: ${vals[f.name] ?? ''}`).join('\n')); }}>
            {(data.fields ?? []).map((f) => (
              <label key={f.name} className="block text-[13px]"><span className="text-muted-foreground">{f.label}</span>
                {f.type === 'select' ? (
                  <select className="mt-1 block w-full rounded-md border bg-card px-2 py-1.5" value={vals[f.name] ?? ''} required={f.required} onChange={(e) => setVals({ ...vals, [f.name]: e.target.value })}><option value="" />{(f.options ?? []).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
                ) : (
                  <input className="mt-1 block w-full rounded-md border bg-card px-2 py-1.5" type={f.type === 'number' ? 'number' : 'text'} required={f.required} value={vals[f.name] ?? ''} onChange={(e) => setVals({ ...vals, [f.name]: e.target.value })} />
                )}
              </label>
            ))}
            <Button size="sm" type="submit" disabled={sent}>Send</Button>
          </form>
        )}
      </div>
    </BlockShell>
  );
}
