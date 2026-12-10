import { TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** Inline error with a retry. Say what could not load, that nothing was lost, and offer "Try again" (COPY-VOICE: cause, then one way forward). */
export function ErrorState({ title, children, onRetry, retrying, className }: { title: string; children?: ReactNode; onRetry?: () => void; retrying?: boolean; className?: string }) {
  return (
    <div role="alert" className={cn('tile mx-auto flex max-w-md flex-col items-center px-6 py-10 text-center', className)}>
      <span aria-hidden className="mb-3 flex size-10 items-center justify-center rounded-full bg-danger-soft text-danger-soft-foreground"><TriangleAlert className="size-5" /></span>
      <h2 className="text-[15px] font-semibold">{title}</h2>
      <p className="mt-1 text-[13px] text-muted-foreground">{children ?? 'Nothing was lost. Check your connection and try again.'}</p>
      {onRetry && <div className="mt-4"><Button size="sm" onClick={onRetry} disabled={retrying}>Try again</Button></div>}
    </div>
  );
}
