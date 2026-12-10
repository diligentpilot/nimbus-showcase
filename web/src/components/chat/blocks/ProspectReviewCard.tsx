import type { ProspectReviewBlock } from '@/api/chat-types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useChatActions } from '../actions';
import { BlockShell, ChannelIcon, channelLabel } from './shared';

export function ProspectReviewCard({ data }: { data: ProspectReviewBlock }) {
  const { sendText } = useChatActions();
  const title = `Businesses for "${data.query}" in ${data.location}`;

  return (
    <BlockShell label={title}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5">
        <div className="min-w-0">
          <h4 className="text-sm font-semibold">
            {title}
            {data.updated && (
              <span className="ml-2 rounded-full bg-info-soft px-2 py-0.5 text-[11px] font-semibold text-info-soft-foreground">
                Updated
              </span>
            )}
          </h4>
          <p className="text-xs text-muted-foreground">
            {data.selectedCount} selected ({data.matchedCount} strong match{data.matchedCount === 1 ? '' : 'es'}
            {data.maybeCount > 0 ? `, ${data.maybeCount} maybe` : ''}
            {data.duplicateCount > 0 ? `, ${data.duplicateCount} already in your people` : ''})
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          {data.status === 'added' && (
            <Badge variant="success">{data.addedCount ?? data.selectedCount} added</Badge>
          )}
          {data.status === 'expired' && <Badge variant="muted">Expired</Badge>}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
        <span>Estimated reachability:</span>
        <Badge variant="muted" className="gap-1">
          <ChannelIcon channel="whatsapp" />
          WhatsApp: {data.channels.whatsapp}
        </Badge>
        <Badge variant="muted" className="gap-1">
          <ChannelIcon channel="call" />
          Call: {data.channels.call}
        </Badge>
        <Badge variant="muted" className="gap-1">
          <ChannelIcon channel="email" />
          Email: {data.channels.email}
        </Badge>
      </div>

      {data.samples.length > 0 ? (
        <ul className="divide-y">
          {data.samples.map((s) => (
            <li key={s.id} className="space-y-1 px-4 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <span className="text-sm font-medium">{s.name}</span>
                  {s.area && <span className="ml-2 text-xs text-muted-foreground">{s.area}</span>}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {s.match === 'maybe' && <Badge variant="warning">Maybe</Badge>}
                  {s.duplicate && <Badge variant="info">In your people</Badge>}
                  {s.channels.map((ch) => (
                    <Badge key={ch} variant="muted" className="gap-1" title={channelLabel(ch)}>
                      <ChannelIcon channel={ch} />
                      {channelLabel(ch)}
                    </Badge>
                  ))}
                </div>
              </div>
              <p className="text-xs text-muted-foreground">{s.matchReason}</p>
              {(s.website || s.phone || s.email) && (
                <p className="truncate text-[11px] text-muted-foreground">
                  {[s.website, s.phone, s.email].filter(Boolean).join(' · ')}
                </p>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-4 py-3 text-xs text-muted-foreground">No sample businesses left in this selection.</p>
      )}

      {data.selectedCount > data.samples.length && (
        <p className="border-t px-4 py-2 text-xs text-muted-foreground">
          Showing {data.samples.length} of {data.selectedCount} selected businesses.
        </p>
      )}

      <div className="space-y-1 border-t bg-muted/30 px-4 py-2 text-[11px] text-muted-foreground">
        <p>{data.dndHeadsUp}</p>
        <p>
          Up to ₹{data.estimatedCostInr.toFixed(2)} at list price (Google includes a monthly free allowance of searches) · Remaining today: {data.remainingDailySearches}{' '}
          searches, {data.remainingDailyAdds} adds
        </p>
        {data.note && <p className="font-medium text-foreground">{data.note}</p>}
      </div>

      {data.status === 'open' && data.actions?.length ? (
        <div className="flex flex-wrap gap-2 border-t bg-muted/60 px-4 py-2.5">
          {data.actions.map((a, idx) => (
            <Button
              key={a.label}
              size="sm"
              variant={idx === 0 ? 'default' : 'outline'}
              onClick={() => sendText(a.prompt)}
            >
              {a.label}
            </Button>
          ))}
        </div>
      ) : null}
    </BlockShell>
  );
}
