import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import type { FlowNode } from '@/api/types';

/** Read-only map of how people move through the agent, with a count at every step. Select a step to see what the count means. */
export function FlowMap({ nodes }: { nodes: FlowNode[] }) {
  const [sel, setSel] = useState<string | null>(null);
  const node = nodes.find((n) => n.id === sel);
  return (
    <>
      <ol className="ag-flow" aria-label="How it works">
        {nodes.map((n, i) => (
          <li key={n.id} style={{ display: 'contents' }}>
            {i > 0 && <span className="ag-fa" aria-hidden><ChevronRight size={16} /></span>}
            <button type="button" className={`ag-fn${n.kind === 'end' ? ' end' : ''}${n.needsOwner ? ' needs' : ''}`} aria-pressed={sel === n.id} onClick={() => setSel(sel === n.id ? null : n.id)}>
              <small>{n.label}</small><b>{n.count}</b>{n.needsOwner > 0 && <em>{n.needsOwner} need{n.needsOwner === 1 ? 's' : ''} you</em>}
            </button>
          </li>
        ))}
      </ol>
      <p className="ag-muted" style={{ margin: '10px 0 0', fontSize: 13 }} aria-live="polite">
        {node ? <><b style={{ color: 'var(--foreground)' }}>{node.count} {node.count === 1 ? 'person' : 'people'}</b> at "{node.label}". <Link className="underline" to="/people">See them in People</Link></> : 'Select a step to see who is there.'}
      </p>
    </>
  );
}
