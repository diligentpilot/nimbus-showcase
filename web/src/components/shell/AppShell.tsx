import { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useWorkspaceId } from '@/api/provider';
import { onSetupDone, setupFollowUp } from '@/lib/setup-events';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { SkyBackground } from '@/components/SkyBackground';
import { AssistantPanelProvider, useAssistantPanel } from '@/components/chat/panel-context';
import { ChatStoreProvider, useChatStore } from '@/components/chat/store-context';
import { Skeleton } from '@/components/ui/skeleton';
import { useHotkeys, type Hotkey } from '@/lib/use-hotkeys';
import { BottomNav } from './BottomNav';
import { CommandPalette } from './CommandPalette';
import { ShortcutsDialog } from './ShortcutsDialog';
import { ErrorBoundary } from './ErrorBoundary';
import { ShellSlotsContext } from './shell-slots';
import { Sidebar } from './Sidebar';
import { TopTiles } from './TopTiles';
import { NAV, routeTitle } from './nav';

// The slim Ask Nimbus panel (and with it the chat engine) loads the first time it is opened.
const AssistantPanel = lazy(() => import('@/components/chat/AssistantPanel'));

export function PageSkeleton() {
  return (
    <div className="mx-auto w-full space-y-3" role="status" aria-label="Loading">
      <Skeleton className="h-24 rounded-2xl" />
      <div className="grid gap-3 sm:grid-cols-3"><Skeleton className="h-24 rounded-2xl" /><Skeleton className="h-24 rounded-2xl" /><Skeleton className="h-24 rounded-2xl" /></div>
      <Skeleton className="h-64 rounded-2xl" />
    </div>
  );
}

function ShellInner() {
  const nav = useNavigate();
  const loc = useLocation();
  const [paletteOpen, setPalette] = useState(false);
  const [help, setHelp] = useState(false);
  const [pageTitle, setTitle] = useState<string | null>(null);
  const [actionsEl, setActionsEl] = useState<HTMLElement | null>(null);
  const { setOpen, toggle, everOpened } = useAssistantPanel();
  const store = useChatStore(); const qc = useQueryClient(); const ws = useWorkspaceId();
  // A setup screen finished (WhatsApp or email connected, people imported): refresh what depends on it, and when the owner came from a Nimbus card,
  // go back to the conversation and let Nimbus carry on by itself.
  useEffect(() => onSetupDone((d) => {
    void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === ws });
    if (d.fromNimbus) { nav('/'); void store.send(setupFollowUp(d.kind), [], { hidden: true }); }
  }), [qc, ws, nav, store]);
  const isHome = loc.pathname === '/';
  const slots = useMemo(() => ({ setTitle, actionsEl }), [actionsEl]);

  const keys = useMemo<Hotkey[]>(() => [
    { keys: 'mod+k', handler: () => setPalette((v) => !v), allowInInput: true },
    { keys: 'mod+j', handler: toggle, allowInInput: true },
    { keys: '/', handler: () => setPalette(true) },
    { keys: 'shift+?', handler: () => setHelp(true) },
    ...NAV.map((n) => ({ keys: n.shortcut, handler: () => nav(n.to) })),
  ], [nav, toggle]);
  useHotkeys(keys);

  return (
    <div className="relative isolate min-h-dvh">
      <SkyBackground variant={isHome ? 'home' : 'work'} />
      <a href="#main" className="sr-only z-[80] rounded-md bg-primary px-3 py-2 text-primary-foreground focus:not-sr-only focus:fixed focus:left-3 focus:top-3">Skip to main content</a>
      <div className="mx-auto grid max-w-[1680px] grid-cols-[224px_minmax(0,1fr)] gap-4 p-4 max-[860px]:block max-[860px]:p-2.5">
        <Sidebar showAsk={!isHome} onAsk={() => setOpen(true)} />
        <div className="shell-col min-w-0">
          <TopTiles title={pageTitle ?? routeTitle(loc.pathname)} onSearch={() => setPalette(true)} actionsRef={setActionsEl} />
          <main id="main" tabIndex={-1} className="min-w-0 outline-hidden max-[860px]:pb-20">
            <ShellSlotsContext.Provider value={slots}>
              <ErrorBoundary resetKey={loc.pathname}>
                <Suspense fallback={<PageSkeleton />}><Outlet /></Suspense>
              </ErrorBoundary>
            </ShellSlotsContext.Provider>
          </main>
        </div>
      </div>
      <BottomNav />
      <CommandPalette open={paletteOpen} onOpenChange={setPalette} />
      <ShortcutsDialog open={help} onOpenChange={setHelp} />
      {everOpened && !isHome && <Suspense fallback={null}><AssistantPanel /></Suspense>}
    </div>
  );
}

/** Authenticated shell: one fixed sky, a column of floating tiles on the left, a row of tiles on top, a bottom tab bar on phones. */
export function AppShell() {
  return (
    <ChatStoreProvider>
      <AssistantPanelProvider>
        <ShellInner />
      </AssistantPanelProvider>
    </ChatStoreProvider>
  );
}
