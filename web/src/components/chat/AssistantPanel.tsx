import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { Button } from '@/components/ui/button';
import { Nimbus } from '@/components/shell/Nimbus';
import { routeTitle } from '@/components/shell/nav';
import { Thread } from './Thread';
import { ChatRuntime } from './runtime';
import { useAssistantPanel } from './panel-context';
import { useChatState, useChatStore } from './store-context';

/** Two or three starter questions that fit the page Nimbus is looking at. */
export function suggestionsFor(pathname: string): string[] {
  const p = pathname.replace(/\/+$/, '');
  if (p.startsWith('/agents/')) return ['How is this agent doing?', 'Why did it contact the last person?', 'Pause it for today'];
  if (p === '/agents') return ['Which agent needs attention?', 'Which agent got the most replies?', 'Create an agent'];
  if (p === '/people') return ['Who replied today?', 'Show new leads nobody has contacted', 'Who should I call first?'];
  if (p.startsWith('/inbox')) return ['Which conversation needs me most?', 'Draft a reply to the latest message', 'Show replies'];
  if (p === '/integrations') return ['What is connected right now?', 'How do I connect WhatsApp?', 'What can Nimbus do with email?'];
  return ['What needs me?', 'Show replies', 'Create an agent'];
}

function Opening() {
  const { pathname } = useLocation();
  const store = useChatStore();
  const title = routeTitle(pathname);
  return (
    <div className="space-y-3 px-1 py-2">
      <p className="rounded-2xl rounded-tl-[4px] border bg-card px-3.5 py-2.5 text-[14px] leading-normal">I am looking at {title} with you. Ask me about it, or tell me what to do.</p>
      <div className="flex flex-wrap gap-2">
        {suggestionsFor(pathname).map((q) => <Button key={q} size="sm" variant="outline" className="h-auto rounded-full px-3 py-1.5 text-[13px]" onClick={() => void store.send(q)}>{q}</Button>)}
      </div>
    </div>
  );
}

/** Slim Ask Nimbus slide-over (about 380px) for every page except Home. Loaded on first open; it shares the one continuous thread. */
export default function AssistantPanel() {
  const { open, setOpen, pendingPrompt, consumePrompt } = useAssistantPanel();
  const store = useChatStore();
  const { loading } = useChatState();
  const { pathname } = useLocation();
  useEffect(() => {
    if (open && pendingPrompt && !loading) { const t = consumePrompt(); if (t) void store.send(t); }
  }, [open, pendingPrompt, loading, consumePrompt, store]);
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetContent side="right" hideClose className="inset-y-3 right-3 h-[calc(100dvh-24px)] w-[380px] max-w-[calc(100vw-24px)] rounded-2xl border max-lg:w-[calc(100vw-24px)] sm:max-w-[380px]" aria-describedby={undefined}>
        <SheetDescription className="sr-only">Ask Nimbus about this page</SheetDescription>
        <div className="flex items-center gap-2.5 border-b bg-accent px-4 py-3">
          <Nimbus width={44} />
          <div className="min-w-0 flex-1"><SheetTitle className="text-[14px]">Nimbus</SheetTitle><p className="truncate text-xs text-muted-foreground">Looking at: {routeTitle(pathname)}</p></div>
          <Button size="sm" variant="ghost" aria-label="Close Nimbus" onClick={() => setOpen(false)}>Close</Button>
        </div>
        <div className="min-h-0 flex-1"><ChatRuntime><Thread empty={<Opening />} placeholder="Ask about this page..." /></ChatRuntime></div>
      </SheetContent>
    </Sheet>
  );
}
