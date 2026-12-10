import * as React from 'react';
import { Select as S } from 'radix-ui';
import { Check, ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils';

export const Select = S.Root;
export const SelectValue = S.Value;
export const SelectGroup = S.Group;
export function SelectTrigger({ className, children, ...props }: React.ComponentProps<typeof S.Trigger>) {
  return (
    <S.Trigger
      data-slot="select-trigger"
      className={cn('flex h-9 w-full items-center justify-between gap-2 rounded-md border border-input bg-card px-3 text-sm shadow-card disabled:opacity-50 data-[placeholder]:text-muted-foreground max-lg:h-11 max-lg:text-base [&>span]:truncate', className)}
      {...props}
    >
      {children}
      <S.Icon asChild><ChevronDown className="size-4 shrink-0 text-muted-foreground" /></S.Icon>
    </S.Trigger>
  );
}
export function SelectContent({ className, children, position = 'popper', ...props }: React.ComponentProps<typeof S.Content>) {
  return (
    <S.Portal>
      <S.Content
        position={position}
        className={cn('z-50 max-h-72 min-w-[8rem] overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-pop animate-fade-in', position === 'popper' && 'w-[var(--radix-select-trigger-width)] translate-y-1', className)}
        {...props}
      >
        <S.Viewport className="p-1">{children}</S.Viewport>
      </S.Content>
    </S.Portal>
  );
}
export function SelectItem({ className, children, ...props }: React.ComponentProps<typeof S.Item>) {
  return (
    <S.Item className={cn('relative flex cursor-pointer select-none items-center rounded-md py-2 pl-2.5 pr-8 text-sm outline-hidden data-[disabled]:opacity-50 data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground', className)} {...props}>
      <S.ItemText>{children}</S.ItemText>
      <S.ItemIndicator className="absolute right-2"><Check className="size-4" /></S.ItemIndicator>
    </S.Item>
  );
}
