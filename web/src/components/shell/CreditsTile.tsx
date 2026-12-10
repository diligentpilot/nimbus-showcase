import { Coins } from 'lucide-react';
import { NavLink } from 'react-router-dom';
import { useCredits } from '@/api/hooks';
import { formatCredits } from '@/features/credits/format';

/** Sidebar tile with the balance. Not shown to people who may not see credits, or while it is unknown. */
export function CreditsTile() {
  const { data } = useCredits();
  if (!data) return null;
  return (
    <NavLink to="/credits" className="tile tile-lift flex items-center gap-2.5 px-2.5 py-2 text-[13px] aria-[current=page]:font-semibold">
      <Coins aria-hidden className="size-[18px] shrink-0 text-muted-foreground" strokeWidth={1.8} />
      <span className="flex-1">Credits</span><span className="font-medium tabular-nums">{formatCredits(data.balance)}</span>
    </NavLink>
  );
}
