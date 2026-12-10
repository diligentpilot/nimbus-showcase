import { createContext, useContext, useEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** Lets a page put its title and action buttons into the shell's top-row tiles (see PageHeader). */
export interface ShellSlots { setTitle: (t: string | null) => void; actionsEl: HTMLElement | null }
export const ShellSlotsContext = createContext<ShellSlots | null>(null);

/** Sets the title tile for as long as the calling page is mounted. */
export function useShellTitle(title: string) {
  const slots = useContext(ShellSlotsContext);
  useEffect(() => {
    slots?.setTitle(title);
    return () => slots?.setTitle(null);
  }, [slots, title]);
}

/** Renders children into the shell's action slot (the optional third top tile). Falls back to inline when there is no shell. */
export function ShellActions({ children }: { children: ReactNode }) {
  const slots = useContext(ShellSlotsContext);
  if (!slots) return <div className="flex flex-wrap items-center gap-2">{children}</div>;
  return slots.actionsEl ? createPortal(children, slots.actionsEl) : null;
}
