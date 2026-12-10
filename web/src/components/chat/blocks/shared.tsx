import { type ReactNode } from 'react';
import { Check, Mail, MessageCircle, Phone } from 'lucide-react';
import { cn } from '@/lib/utils';

/** The one card shell of the conversation: a tight floating tile (radius 16, 14px padding comes from the blocks). */
export function BlockShell({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <section aria-label={label} className={cn('my-2 w-full overflow-hidden rounded-2xl border bg-card text-card-foreground shadow-card animate-fade-in', className)}>
      {children}
    </section>
  );
}
/** "Needs you" / "New agent" label with an optional peach pip, and an optional "1 of 3" progress on the right. */
export function Kicker({ children, pip, progress }: { children: ReactNode; pip?: boolean; progress?: { n: number; of: number } }) {
  return (
    <div className="flex items-center gap-2">
      <span className="inline-flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.05em] text-muted-foreground">{pip && <span aria-hidden className="size-2 rounded-full bg-[#FFB27A]" />}{children}</span>
      {progress && <span className="ml-auto text-xs tabular-nums text-muted-foreground">{progress.n} of {progress.of}</span>}
    </div>
  );
}
/** Rounded green "done" pill used for outcomes ("Leads: your 40 people", "Skipped. I will ask again tomorrow."). */
export function DonePill({ children, tone = 'success', live = true }: { children: ReactNode; tone?: 'success' | 'info'; live?: boolean }) {
  return (
    <p role={live ? 'status' : undefined} className={cn('my-1.5 flex w-fit items-center gap-2 rounded-full px-3 py-1.5 text-[13px] font-semibold animate-fade-in', tone === 'success' ? 'bg-success-soft text-success-soft-foreground' : 'bg-info-soft text-info-soft-foreground')}>
      <Check aria-hidden className="size-4 shrink-0" strokeWidth={2.6} />{children}
    </p>
  );
}
export function ChannelIcon({ channel, className }: { channel?: string; className?: string }) {
  const c = (channel ?? '').toLowerCase();
  if (c.includes('call') || c.includes('voice')) return <Phone aria-hidden className={cn('size-3.5', className)} />;
  if (c.includes('mail')) return <Mail aria-hidden className={cn('size-3.5', className)} />;
  return <MessageCircle aria-hidden className={cn('size-3.5', className)} />;
}
export const channelLabel = (c?: string) => (c === 'call' ? 'Voice call' : c === 'email' ? 'Email' : c === 'whatsapp' ? 'WhatsApp' : (c ?? ''));
