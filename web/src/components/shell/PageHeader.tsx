import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { ShellActions, useShellTitle } from './shell-slots';

/**
 * Page title row. The visible title lives in the shell's title tile and the actions in the action tile (top row), so this
 * only renders the (screen-reader) h1 and an optional one-line description on the sky (text-sky-text is AA on every sky stop).
 */
export function PageHeader({ title, description, actions, className }: { title: string; description?: ReactNode; actions?: ReactNode; className?: string }) {
  useShellTitle(title);
  return (
    <header className={cn('mb-3', className)}>
      <h1 className="sr-only">{title}</h1>
      {description && <p className="px-1 text-[13px] text-sky-text">{description}</p>}
      {actions && <ShellActions>{actions}</ShellActions>}
    </header>
  );
}

/** Page body. The shell provides the gutters and the 1680px cap, so this only fills the width (pass max-w-* to narrow it). */
export function Page({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('mx-auto w-full pb-6', className)}>{children}</div>;
}
