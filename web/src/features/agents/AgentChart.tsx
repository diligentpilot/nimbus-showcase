import { useState, type KeyboardEvent, type PointerEvent } from 'react';
import { linePath, niceMax } from './logic';

/** Two-line chart: contacted and replies over the last 14 days. Hover, touch or arrow keys show one day. */
export function AgentChart({ contacted, replied, now = Date.now(), words = ['contacted', 'replies'] }: { contacted: number[]; replied: number[]; now?: number; words?: [string, string] }) {
  const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);
  const [idx, setIdx] = useState<number | null>(null);
  const n = contacted.length, max = niceMax(words[0] === 'contacted' ? contacted : [...contacted, ...replied]), ticks = [0, 1, 2, 3, 4].map((i) => (max / 4) * i);
  const dayLabel = (i: number) => (i === n - 1 ? 'Today' : new Date(now - (n - 1 - i) * 86_400_000).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }));
  const at = (e: PointerEvent<HTMLDivElement>) => { const r = e.currentTarget.getBoundingClientRect(); setIdx(Math.max(0, Math.min(n - 1, Math.round(((e.clientX - r.left) / r.width) * (n - 1))))); };
  const key = (e: KeyboardEvent) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); setIdx((i) => Math.max(0, Math.min(n - 1, (i ?? n - 1) + (e.key === 'ArrowLeft' ? -1 : 1)))); }
    else if (e.key === 'Escape') setIdx(null);
  };
  const x = (i: number) => (i / (n - 1)) * 100;
  const y = (v: number) => 100 - (v / max) * 100;
  const total = contacted.reduce((a, b) => a + b, 0), replies = replied.reduce((a, b) => a + b, 0);
  return (
    <div className="ag-chart">
      <div className="ag-ylab" aria-hidden>{ticks.map((t) => <span key={t} style={{ bottom: `${(t / max) * 100}%` }}>{Math.round(t)}</span>)}</div>
      <div className="ag-plot" tabIndex={0} role="img" aria-label={`Last ${n} days: ${total} ${words[0]}, ${replies} ${words[1]}. Use the arrow keys to read one day.`}
        onPointerMove={at} onPointerDown={at} onPointerLeave={() => setIdx(null)} onBlur={() => setIdx(null)} onKeyDown={key}>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden>
          {ticks.map((t) => <line key={t} className="grid" x1="0" x2="100" y1={y(t)} y2={y(t)} />)}
          <path className="ln" d={linePath(contacted, max)} stroke="var(--chart-1)" />
          <path className="ln" d={linePath(replied, max)} stroke="var(--chart-4)" />
        </svg>
        {idx !== null && (
          <>
            <span className="ag-cur" style={{ left: `${x(idx)}%` }} />
            <span className="ag-dot" style={{ left: `${x(idx)}%`, top: `${y(contacted[idx]!)}%`, background: 'var(--chart-1)' }} />
            <span className="ag-dot" style={{ left: `${x(idx)}%`, top: `${y(replied[idx]!)}%`, background: 'var(--chart-4)' }} />
            <span className="ag-tip" role="status" style={x(idx) > 60 ? { right: `${100 - x(idx) + 2}%` } : { left: `${x(idx) + 2}%` }}>{dayLabel(idx)}: {contacted[idx]} {words[0]}, {replied[idx]} {words[1]}</span>
          </>
        )}
      </div>
      <div className="ag-legend"><span><i style={{ background: 'var(--chart-1)' }} />{cap(words[0])}</span><span><i style={{ background: 'var(--chart-4)' }} />{cap(words[1])}</span><span style={{ marginLeft: 'auto' }}>Last {n} days</span></div>
    </div>
  );
}
