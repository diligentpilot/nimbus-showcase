import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** Empty states: say what this is, give one action, one example. No illustrations. Copy rules: docs/design/COPY-VOICE.md. */
export function EmptyState({ icon: Icon, title, children, action, className }: { icon?: LucideIcon; title: string; children?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cn('mx-auto flex max-w-md flex-col items-center rounded-xl border border-dashed bg-card/80 px-6 py-10 text-center backdrop-blur-sm', className)}>
      {Icon && <span aria-hidden className="mb-3 flex size-10 items-center justify-center rounded-full bg-accent text-accent-foreground"><Icon className="size-5" /></span>}
      <h2 className="text-[15px] font-semibold">{title}</h2>
      {children && <p className="mt-1 text-[13px] text-muted-foreground">{children}</p>}
      {action && <div className="mt-4 flex flex-wrap justify-center gap-2">{action}</div>}
    </div>
  );
}
