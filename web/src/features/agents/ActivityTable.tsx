import { Fragment, useState } from 'react';
import type { ActivityEvent } from '@/api/types';
import { EmptyState } from '@/components/shell/EmptyState';
import { CHANNEL_LABEL, resultTone, whenLabel } from './logic';
import { Pill } from './parts';

/** What the agent did, newest first. "Why?" opens a one-sentence reason under the row. */
export function ActivityTable({ events, now = Date.now() }: { events: ActivityEvent[]; now?: number }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (id: string) => setOpen((s) => { const n = new Set(s); if (!n.delete(id)) n.add(id); return n; });
  if (!events.length) return <EmptyState title="Nothing yet">Everything this agent does will be listed here in plain words, with the reason.</EmptyState>;
  return (
    <div className="tile ag-tw">
      <table className="ag-t">
        <thead><tr><th>Time</th><th>Channel</th><th>Contact</th><th>Action</th><th>Result</th><th><span className="sr-only">Reason</span></th></tr></thead>
        <tbody>
          {events.map((e) => (
            <Fragment key={e.id}>
              <tr className="ag-act">
                <td data-l="Time" className="nw">{whenLabel(e.at, now)}</td>
                <td data-l="Channel">{e.channel ? CHANNEL_LABEL[e.channel] : ''}</td>
                <td data-l="Contact" className="nm">{e.contactName ?? ''}</td>
                <td data-l="Action">{e.text}</td>
                <td data-l="Result">{e.result ? <Pill tone={resultTone(e.result)}>{e.result}</Pill> : ''}</td>
                <td data-l=""><button type="button" className="ag-btn sm" aria-expanded={open.has(e.id)} aria-controls={`why-${e.id}`} onClick={() => toggle(e.id)}>Why?</button></td>
              </tr>
              <tr id={`why-${e.id}`} className="ag-why" hidden={!open.has(e.id)}><td colSpan={6}>{e.why || 'This is a standard step in the plan.'}</td></tr>
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}
