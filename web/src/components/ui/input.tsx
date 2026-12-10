import * as React from 'react';
import { cn } from '@/lib/utils';

export function Input({ className, type, ...props }: React.ComponentProps<'input'>) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        'flex h-9 w-full min-w-0 rounded-md border border-input bg-card px-3 py-1 text-sm text-foreground shadow-card transition-colors placeholder:text-muted-foreground file:border-0 file:bg-transparent file:text-sm disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive max-lg:h-11 max-lg:text-base',
        className,
      )}
      {...props}
    />
  );
}
