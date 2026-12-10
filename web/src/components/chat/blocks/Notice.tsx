import { AlertTriangle, CheckCircle2, Info, XCircle } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { NoticeBlock } from '@/api/chat-types';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { BlockShell, DonePill } from './shared';
import { CardActionButton } from './CardAction';

const map = {
  info: { Icon: Info, cls: 'bg-info-soft text-info-soft-foreground' },
  success: { Icon: CheckCircle2, cls: 'bg-success-soft text-success-soft-foreground' },
  warning: { Icon: AlertTriangle, cls: 'bg-warning-soft text-warning-soft-foreground' },
  error: { Icon: XCircle, cls: 'bg-danger-soft text-danger-soft-foreground' },
} as const;

/** Outcome line. Success and info without a title are the rounded "done" pill; with a link it is the live-agent card. */
export function Notice({ data }: { data: NoticeBlock }) {
  if (data.link) {
    return (
      <BlockShell label={data.title ?? 'Notice'}>
        <div className="space-y-2 p-3.5">
          <p className="flex items-center gap-2"><i aria-hidden className="size-2 rounded-full bg-[#7BCB97] animate-[livepulse_2.4s_ease-in-out_infinite]" /><b className="text-[15px] font-semibold">{data.title}</b><span className="text-[13px] text-muted-foreground">Working</span></p>
          <p className="text-[13px] text-muted-foreground">{data.text}</p>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Link to={data.link.href} className={cn(buttonVariants({ size: 'sm' }), 'rounded-xl')}>{data.link.label}</Link>
            {data.link.secondary && <Link to={data.link.secondary.href} className={cn(buttonVariants({ size: 'sm', variant: 'ghost' }), 'rounded-xl text-muted-foreground')}>{data.link.secondary.label}</Link>}
          </div>
        </div>
      </BlockShell>
    );
  }
  if (!data.title && !data.action && (data.level === 'success' || data.level === 'info')) return <DonePill tone={data.level === 'info' ? 'info' : 'success'}>{data.text}</DonePill>;
  const { Icon, cls } = map[data.level];
  return (
    <div role={data.level === 'error' ? 'alert' : 'status'} className={cn('my-2 flex items-start gap-2.5 rounded-xl px-3.5 py-2.5 text-[13px] animate-fade-in', cls)}>
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div>{data.title && <p className="font-semibold">{data.title}</p>}<p>{data.text}</p>{data.action && <div className="mt-2"><CardActionButton action={data.action} variant="outline" /></div>}</div>
    </div>
  );
}
