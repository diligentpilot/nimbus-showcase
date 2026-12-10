import { useState } from 'react';
import type { ChartBlock } from '@/api/chat-types';
import { Button } from '@/components/ui/button';
import { BlockShell } from './shared';

export function Chart({ data }: { data: ChartBlock }) {
  const [asTable, setAsTable] = useState(false);
  const max = Math.max(1, ...data.points.map((p) => p.value));
  const W = 320, H = 130, pad = 22, bw = (W - pad * 2) / data.points.length;
  const summary = `${data.title}. ${data.points.map((p) => `${p.label} ${p.value}`).join(', ')}.`;
  return (
    <BlockShell label={data.title}>
      <div className="flex items-center justify-between border-b px-4 py-2.5">
        <h4 className="text-sm font-semibold">{data.title}</h4>
        <Button size="sm" variant="ghost" onClick={() => setAsTable((v) => !v)} aria-pressed={asTable}>{asTable ? 'View as chart' : 'View as table'}</Button>
      </div>
      <div className="px-4 py-3">
        {asTable ? (
          <table className="w-full text-sm"><thead><tr><th className="py-1 text-left text-xs font-medium text-muted-foreground">Day</th><th className="py-1 text-right text-xs font-medium text-muted-foreground">{data.unit ?? 'Value'}</th></tr></thead>
            <tbody>{data.points.map((p) => <tr key={p.label} className="border-t"><td className="py-1">{p.label}</td><td className="py-1 text-right">{p.value}</td></tr>)}</tbody></table>
        ) : (
          <svg role="img" aria-label={summary} viewBox={`0 0 ${W} ${H}`} className="h-auto w-full max-w-md">
            <line x1={pad} x2={W - pad} y1={H - 22} y2={H - 22} stroke="var(--border)" />
            {data.points.map((p, i) => {
              const h = ((H - 50) * p.value) / max;
              const x = pad + i * bw + bw * 0.18;
              return (
                <g key={p.label}>
                  <rect x={x} y={H - 22 - h} width={bw * 0.64} height={h} rx={4} fill="var(--chart-1)" />
                  <text x={x + (bw * 0.64) / 2} y={H - 26 - h} textAnchor="middle" fontSize="10" fill="var(--foreground)">{p.value}</text>
                  <text x={x + (bw * 0.64) / 2} y={H - 8} textAnchor="middle" fontSize="10" fill="var(--muted-foreground)">{p.label}</text>
                </g>
              );
            })}
          </svg>
        )}
      </div>
    </BlockShell>
  );
}
