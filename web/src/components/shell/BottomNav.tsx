import { NavLink } from 'react-router-dom';
import { cn } from '@/lib/utils';
import { NAV } from './nav';
import { countLabel, useNavCounts } from './nav-counts';

/** Phone (860px and below): the sidebar tiles collapse into one floating tab bar with the same items in one row, each as wide as its label needs. */
export function BottomNav() {
  const counts = useNavCounts();
  return (
    <nav aria-label="Primary" className="tile fixed inset-x-2.5 bottom-2.5 z-40 rounded-[18px] px-1 py-1.5 pb-[max(6px,env(safe-area-inset-bottom))] min-[861px]:hidden">
      <ul className="flex">
        {NAV.map(({ to, label, icon: Icon, end, key }) => {
          const n = counts[key];
          return (
            <li key={to} className="min-w-0 flex-auto">
              <NavLink to={to} end={end} aria-label={countLabel(label, n, key)}
                className={({ isActive }) => cn('tile-hover relative flex min-h-11 flex-col items-center justify-center gap-0.5 rounded-xl px-0 text-[10.5px] font-medium', isActive ? 'font-semibold text-foreground' : 'text-muted-foreground')}>
                <Icon aria-hidden className="size-[20px]" strokeWidth={1.8} />
                <span className="max-w-full truncate">{label}</span>
                {!!n && <span aria-hidden className={cn('absolute left-[calc(50%+7px)] top-0.5 rounded-full px-1.5 text-[10px] leading-4 font-semibold tabular-nums', key === 'nimbus' ? 'bg-warm text-warm-foreground' : 'bg-secondary text-muted-foreground')}>{n}</span>}
              </NavLink>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
