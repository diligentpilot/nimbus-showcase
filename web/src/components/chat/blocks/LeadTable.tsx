import { Link, useInRouterContext } from 'react-router-dom';
import type { LeadTableBlock } from '@/api/chat-types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { timeAgo } from '@/lib/format';
import { useChatActions } from '../actions';
import { BlockShell } from './shared';

type Row = LeadTableBlock['rows'][number];
const DASH = '–';

/** "5 minutes ago" for an ISO time; anything else (already words, or empty) is shown as is; empty is a dash. The full time sits in the tooltip. */
function When({ value }: { value?: string }) {
  if (!value) return <span aria-label="none">{DASH}</span>;
  const t = Date.parse(value);
  if (Number.isNaN(t) || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return <>{value}</>;
  return <time dateTime={value} title={new Date(t).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' })}>{timeAgo(t)}</time>;
}
const tone = (s: string) => { const x = s.toLowerCase(); return x.includes('repl') || x.includes('interest') || x === 'booked' ? 'success' : x.includes('needs') ? 'warning' : x.includes('dnc') || x.includes('not contact') ? 'danger' : x === 'new' ? 'info' : 'muted'; };
const Dash = ({ v }: { v?: string | null }) => <>{v ? v : <span aria-label="none">{DASH}</span>}</>;

function Name({ r, link }: { r: Row; link: boolean }) {
  return link && r.id ? <Link to={`/people?open=${encodeURIComponent(r.id)}`} className="font-medium underline-offset-2 hover:underline">{r.name}</Link> : <span className="font-medium">{r.name}</span>;
}

export function LeadTable({ data }: { data: LeadTableBlock }) {
  const { sendText } = useChatActions();
  const link = useInRouterContext();
  const shown = data.rows.length, total = data.total ?? shown;
  return (
    <BlockShell label={data.title ?? 'People'}>
      <div className="flex items-center justify-between border-b px-4 py-2.5">
        <h4 className="text-sm font-semibold">{data.title ?? 'People'}{data.updated && <span className="ml-2 rounded-full bg-info-soft px-2 py-0.5 text-[11px] font-semibold text-info-soft-foreground">Updated</span>}</h4>
        <span className="text-xs text-muted-foreground">{total > shown ? `${shown} of ${total} people` : `${total} ${total === 1 ? 'person' : 'people'}`}</span>
      </div>
      <div className="hidden sm:block">
        <Table>
          <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Company</TableHead><TableHead>Status</TableHead><TableHead>Note</TableHead><TableHead>Last touch</TableHead></TableRow></TableHeader>
          <TableBody>
            {data.rows.map((r) => (
              <TableRow key={r.id}>
                <TableCell><Name r={r} link={link} /></TableCell>
                <TableCell className="text-muted-foreground"><Dash v={r.company} /></TableCell>
                <TableCell><Badge variant={tone(r.status)}>{r.status}</Badge></TableCell>
                <TableCell className="text-muted-foreground"><Dash v={r.note} /></TableCell>
                <TableCell className="text-muted-foreground"><When value={r.lastActivity} /></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <ul className="divide-y sm:hidden">
        {data.rows.map((r) => (
          <li key={r.id} className="flex items-center justify-between gap-2 px-4 py-2.5">
            <div className="min-w-0"><p className="truncate text-sm"><Name r={r} link={link} /></p><p className="truncate text-xs text-muted-foreground">{r.company ?? DASH}{r.note ? `, ${r.note}` : ''}{r.lastActivity ? <>, <When value={r.lastActivity} /></> : null}</p></div>
            <Badge variant={tone(r.status)}>{r.status}</Badge>
          </li>
        ))}
      </ul>
      {total > shown && <p className="border-t px-4 py-2 text-xs text-muted-foreground">{total - shown} more not shown. Ask me to narrow it down.</p>}
      {data.actions?.length ? (
        <div className="flex flex-wrap gap-2 border-t bg-muted/60 px-4 py-2.5">
          {data.actions.map((a) => <Button key={a.label} size="sm" variant="outline" onClick={() => sendText(a.prompt)}>{a.label}</Button>)}
        </div>
      ) : null}
    </BlockShell>
  );
}
