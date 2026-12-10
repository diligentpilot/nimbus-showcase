import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';

/** Handlers the Home page registers while it is mounted: on Home, "ask Nimbus" goes to the Home thread instead of the slide-over. */
export interface HomeHandlers { ask: (text: string) => void; focus: () => void }
interface PanelCtx {
  open: boolean; setOpen: (o: boolean) => void;
  /** Ask Nimbus: on Home it sends into the Home thread; elsewhere it opens the slide-over and sends there. */
  ask: (text?: string) => void;
  /** Ctrl J: on Home focuses the input; elsewhere toggles the slide-over. */
  toggle: () => void;
  /** True once the panel has been opened (the shell loads the chat engine on first open). */
  everOpened: boolean;
  pendingPrompt: string | null; consumePrompt: () => string | null;
  registerHome: (h: HomeHandlers | null) => void;
}
const Ctx = createContext<PanelCtx | null>(null);

/** LIGHT: no chat-engine imports. The panel itself is lazy-loaded by the shell. */
export function AssistantPanelProvider({ children }: { children: ReactNode }) {
  const [open, setOpenState] = useState(false);
  const [everOpened, setEver] = useState(false);
  const [pendingPrompt, setPending] = useState<string | null>(null);
  const home = useRef<HomeHandlers | null>(null);
  const setOpen = useCallback((o: boolean) => { setOpenState(o); if (o) setEver(true); }, []);
  const ask = useCallback((text?: string) => {
    if (home.current) { if (text?.trim()) home.current.ask(text.trim()); else home.current.focus(); return; }
    if (text?.trim()) setPending(text.trim());
    setOpen(true);
  }, [setOpen]);
  const toggle = useCallback(() => { if (home.current) home.current.focus(); else setOpen(!open); }, [open, setOpen]);
  const consumePrompt = useCallback(() => { let v: string | null = null; setPending((p) => { v = p; return null; }); return v; }, []);
  const registerHome = useCallback((h: HomeHandlers | null) => { home.current = h; }, []);
  const value = useMemo(() => ({ open, setOpen, ask, toggle, everOpened, pendingPrompt, consumePrompt, registerHome }), [open, setOpen, ask, toggle, everOpened, pendingPrompt, consumePrompt, registerHome]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
export function useAssistantPanel(): PanelCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAssistantPanel must be used inside <AssistantPanelProvider>');
  return v;
}
