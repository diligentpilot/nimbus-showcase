import { useState } from 'react';
import { Coins } from 'lucide-react';
import { useCredits } from '@/api/hooks';
import { ApiError } from '@/api/http/errors';
import type { CreditsView } from '@/api/types';
import { EmptyState } from '@/components/shell/EmptyState';
import { ErrorState } from '@/components/shell/ErrorState';
import { Page, PageHeader } from '@/components/shell/PageHeader';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDate } from '@/lib/format';
import { formatCredits } from './format';
import '../agents/agents.css';

type Item = CreditsView['items'][number];
const PERIODS = [7, 30, 90] as const;
const KIND = { added: 'Added', correction: 'Correction', refund: 'Refund' } as const;
const plural = (n: number, one: string) => `${formatCredits(n)} ${n === 1 ? one : `${one}s`}`;
/** How much of it, in words a person uses. AI work is counted in calls to the model, not tokens. */
function amount(i: Item): string {
  if (i.unit === 'second') return plural(Math.round(i.quantity / 6) / 10, 'minute');
  if (i.unit === 'token') return plural(i.count, 'time');
  if (i.unit === 'message') return plural(i.quantity, 'message');
  if (i.unit === 'request') return plural(i.quantity, 'search');
  if (i.unit === 'lead') return plural(i.quantity, 'company');
  return plural(i.quantity, 'item');
}
const cost = (i: Item) => (i.paidBy === 'you' ? 'Paid by you directly' : i.paidBy === 'not_charged' ? 'Not charged' : formatCredits(i.credits));

// Owner: features/credits. View only: what is left, what used it and what was added.
export default function CreditsPage() {
  const [days, setDays] = useState<number>(30);
  const { data, isLoading, error, refetch, isRefetching } = useCredits(days);
  const header = <PageHeader title="Credits" description="1 credit is about Rs 0.10 of running cost. These prices are estimates, and nothing is stopped when credits run out." />;
  if (error) {
    return <Page>{header}{error instanceof ApiError && error.status === 403
      ? <EmptyState icon={Coins} title="Credits are not visible to you">Only owners and admins can see credits for this business.</EmptyState>
      : <ErrorState title="Credits could not load" onRetry={() => void refetch()} retrying={isRefetching} />}</Page>;
  }
  if (isLoading || !data) return <Page>{header}<Skeleton className="h-24 w-full" /><Skeleton className="mt-3 h-64 w-full" /></Page>;
  return (
    <Page>
      {header}
      <div className="ag-kpis">
        <div className="tile ag-kpi"><small>Balance</small><b data-testid="credit-balance">{formatCredits(data.balance)}</b><em>{data.balance < 0 ? 'Used more than was added' : 'Credits left'}</em></div>
        <div className="tile ag-kpi"><small>Used</small><b>{formatCredits(data.usedInPeriod)}</b><em>In the last {data.days} days</em></div>
        <div className="tile ag-kpi"><small>Added</small><b>{formatCredits(data.added)}</b><em>All time</em></div>
        <div className="tile ag-kpi"><small>Used ever</small><b>{formatCredits(data.usedEver)}</b><em>All time</em></div>
      </div>
      <div className="ag-tools" role="group" aria-label="Period">
        {PERIODS.map((p) => <button key={p} type="button" className="ag-chip" aria-pressed={days === p} onClick={() => setDays(p)}>{p} days</button>)}
      </div>
      {data.notPriced > 0 && <p className="ag-muted" style={{ fontSize: 13 }}>{data.notPriced} {data.notPriced === 1 ? 'thing has' : 'things have'} no price yet and cost nothing.</p>}
      <section className="tile ag-sec" aria-label="Usage"><h3>What used your credits</h3>
        {!data.items.length ? <p className="ag-muted" style={{ fontSize: 13 }}>Nothing used credits in this period.</p> : (
          <div className="ag-tw"><table className="ag-t" aria-label="What used your credits">
            <thead><tr><th>Item</th><th>How much</th><th className="n">Credits</th></tr></thead>
            <tbody>{data.items.map((i) => <tr key={`${i.sku}-${i.paidBy}`}><td className="nm" data-l="Item">{i.label}</td><td data-l="How much">{amount(i)}</td><td className="n" data-l="Credits">{cost(i)}</td></tr>)}</tbody>
          </table></div>
        )}
      </section>
      {!!data.agents.length && (
        <section className="tile ag-sec" aria-label="Agents"><h3>By agent</h3>
          <div className="ag-tw"><table className="ag-t" aria-label="By agent">
            <thead><tr><th>Agent</th><th className="n">Credits</th></tr></thead>
            <tbody>{data.agents.map((a) => <tr key={a.name}><td className="nm" data-l="Agent">{a.name}</td><td className="n" data-l="Credits">{formatCredits(a.credits)}</td></tr>)}</tbody>
          </table></div>
        </section>
      )}
      <section className="tile ag-sec" aria-label="Added"><h3>Credits added</h3>
        {!data.history.length ? <p className="ag-muted" style={{ fontSize: 13 }}>No credits have been added yet.</p> : (
          <div className="ag-tw"><table className="ag-t" aria-label="Credits added">
            <thead><tr><th>When</th><th>What</th><th className="n">Credits</th></tr></thead>
            <tbody>{data.history.map((h) => <tr key={`${h.at}-${h.credits}-${h.note}`}><td data-l="When">{formatDate(h.at)}</td><td className="nm" data-l="What">{KIND[h.kind]}{h.note ? `: ${h.note}` : ''}</td><td className="n" data-l="Credits">{formatCredits(h.credits)}</td></tr>)}</tbody>
          </table></div>
        )}
      </section>
    </Page>
  );
}
