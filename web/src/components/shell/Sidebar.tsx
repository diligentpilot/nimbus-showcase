import { NavLink, useNavigate } from 'react-router-dom';
import { ChevronsUpDown, LogOut } from 'lucide-react';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { useSession, useSignOut } from '@/features/auth/session';
import { initials } from '@/lib/format';
import { cn } from '@/lib/utils';
import { NAV } from './nav';
import { Nimbus } from './Nimbus';
import { countLabel, useNavCounts } from './nav-counts';
import { CreditsTile } from './CreditsTile';
import { ThemeToggle } from './ThemeToggle';
import { WorkspaceSwitcher } from './WorkspaceSwitcher';

export function CountPill({ n, hot, className }: { n: number | undefined; hot?: boolean; className?: string }) {
  if (!n) return null;
  return <span aria-hidden className={cn('rounded-full px-[7px] py-px text-xs font-medium tabular-nums', hot ? 'bg-warm text-warm-foreground' : 'bg-secondary text-muted-foreground', className)}>{n}</span>;
}

/** Left column of floating tiles (desktop): workspace tile, nav tile, then account and Ask Nimbus tiles pinned to the bottom. */
export function Sidebar({ onAsk, showAsk }: { onAsk: () => void; showAsk: boolean }) {
  const counts = useNavCounts();
  const session = useSession();
  const signOut = useSignOut();
  const nav = useNavigate();
  const user = session.data?.user;
  return (
    <aside aria-label="Sidebar" className="sticky top-4 flex h-[calc(100dvh-32px)] flex-col gap-3 max-[860px]:hidden">
      <WorkspaceSwitcher />
      <nav aria-label="Main" className="tile p-2">
        <ul className="space-y-0.5">
          {NAV.map(({ to, label, icon: Icon, end, key }) => (
            <li key={to}>
              <NavLink to={to} end={end} aria-label={countLabel(label, counts[key], key)}
                className="tile-hover flex h-[34px] items-center gap-2.5 rounded-lg px-2.5 text-[14px] font-medium text-muted-foreground hover:translate-x-px hover:text-foreground aria-[current=page]:font-semibold aria-[current=page]:text-foreground">
                <Icon aria-hidden className="size-[18px] shrink-0" strokeWidth={1.8} />
                <span className="flex-1">{label}</span>
                <CountPill n={counts[key]} hot={key === 'nimbus'} className="ml-auto" />
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <div className="flex-1" />
      <CreditsTile />
      {showAsk && (
        <button type="button" onClick={onAsk} aria-keyshortcuts="Control+J Meta+J" className="tile tile-lift flex w-full items-center gap-2.5 px-2.5 py-2 text-left text-[13px]">
          <Nimbus width={34} /><span className="flex-1 text-muted-foreground">Ask Nimbus</span><kbd className="font-sans text-[11px] font-semibold text-muted-foreground">Ctrl J</kbd>
        </button>
      )}
      <div className="tile flex items-center gap-1 p-1.5">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button aria-label="Profile menu" className="tile-hover flex min-w-0 flex-1 items-center gap-2 rounded-xl px-1.5 py-1 text-left">
              <Avatar className="size-7"><AvatarFallback className="bg-accent text-[11px] text-accent-foreground">{user ? initials(user.name) : '?'}</AvatarFallback></Avatar>
              <span className="min-w-0 flex-1"><span className="block truncate text-[13px] font-medium">{user?.name ?? 'Signed out'}</span></span>
              <ChevronsUpDown aria-hidden className="size-3.5 text-muted-foreground" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" className="w-60">
            <DropdownMenuLabel>{user?.email}</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem destructive onSelect={() => { void signOut().then(() => nav('/signin')); }}><LogOut /> Sign out</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <ThemeToggle className="size-8" />
      </div>
    </aside>
  );
}
