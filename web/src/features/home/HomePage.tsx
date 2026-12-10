import { Fragment, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAgents, useApprovals, useChannels, useContacts, useFeed, useJobs, useYesterday } from '@/api/hooks';
import { markFromNimbus } from '@/lib/setup-events';
import { useChatState, useChatStore } from '@/components/chat/store-context';
import { useAssistantPanel } from '@/components/chat/panel-context';
import { Nimbus, type NimbusMood } from '@/components/shell/Nimbus';
import { ShellActions } from '@/components/shell/shell-slots';
import { useSession } from '@/features/auth/session';
import { buildBriefing, checkedAgo, greetingFor, openingMode, readLastVisit, statusLine, writeLastVisit } from '@/lib/welcome';
import { usePeriod } from '@/lib/sky';
import { ActivityMenu } from './ActivityMenu';
import { CREATE_SENTENCE, WELCOME_OPTIONS, WELCOME_QUESTION, homeChips, openCardKind, stageOf, type HomeChip } from './chips';
import './home.css';

// Owner: features/home. Nimbus Home. Arrival is light (no chat engine); the conversation mounts the lazy engine on first interaction.
const loadConversation = () => import('@/components/chat/HomeConversation');
const HomeConversation = lazy(loadConversation);

function Words({ text, base = 0 }: { text: string; base?: number }) {
  return <>{text.split(' ').map((w, i) => <Fragment key={i}>{i > 0 && ' '}<span className="hm-w" style={{ ['--i' as string]: i + base }}>{w}</span></Fragment>)}</>;
}

function DaySummary() {
  const y = useYesterday().data;
  if (!y) return null;
  return (
    <details className="hm-daysum">
      <summary>{y.label} &middot; {y.headline}</summary>
      <p>{y.detail}</p>
    </details>
  );
}

export default function HomePage() {
  const session = useSession();
  const store = useChatStore();
  const chat = useChatState();
  const approvals = useApprovals('pending');
  const feed = useFeed();
  const jobs = useJobs();
  const agents = useAgents();
  const channels = useChannels();
  const contacts = useContacts();
  const nav = useNavigate();
  const panel = useAssistantPanel();
  const period = usePeriod();
  const inputRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [mode, setMode] = useState<'arrive' | 'chat' | null>(null);
  const [engine, setEngine] = useState(false);
  const [lastVisit] = useState(() => readLastVisit());
  const [mountedAt] = useState(() => Date.now());
  const [intro, setIntro] = useState(true);
  const [happy, setHappy] = useState(false);
  const [tick, setTick] = useState(0);

  const needsYou = approvals.data?.length ?? 0;
  const name = session.data?.user.name ?? '';

  // Hybrid opening rule: decided once, when the thread and the approvals have loaded.
  useEffect(() => {
    if (mode !== null || chat.loading || !approvals.data) return;
    const m = openingMode({ now: new Date(), lastVisit, needsYou: approvals.data.length, hasThread: chat.messages.some((x) => !x.hidden) });
    if (chat.running || chat.messages.length) { setMode('chat'); setEngine(true); return; } // a follow-up Nimbus is already working on (setup finished): show the conversation
    setMode(m === 'resume' ? 'chat' : 'arrive');
    if (m === 'resume') setEngine(true);
  }, [mode, chat.loading, chat.messages, approvals.data, lastVisit]);

  // Remember when the owner was last here (written when they leave, never on arrival, so the briefing counts since the previous visit).
  useEffect(() => {
    const stamp = () => writeLastVisit();
    const onHide = () => { if (document.visibilityState === 'hidden') stamp(); };
    window.addEventListener('pagehide', stamp);
    document.addEventListener('visibilitychange', onHide);
    return () => { window.removeEventListener('pagehide', stamp); document.removeEventListener('visibilitychange', onHide); stamp(); };
  }, []);
  // /?ask=people|agent (an empty-state button elsewhere): Nimbus takes it from here.
  const [qs, setQs] = useSearchParams();
  const ask = qs.get('ask');
  useEffect(() => {
    if (mode === null || !ask) return;
    const text = ask === 'people' ? 'I want to add my people.' : ask === 'agent' ? 'Help me create my first agent.' : ask === 'edit' ? `I want to change my agent "${(qs.get('agent') ?? '').slice(0, 120)}". What can I change?` : '';
    const n = new URLSearchParams(qs); n.delete('ask'); n.delete('agent'); setQs(n, { replace: true });
    if (text) go(text);
  }, [mode, ask]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const t = window.setTimeout(() => setIntro(false), 4200); return () => window.clearTimeout(t); }, []);
  useEffect(() => { const t = window.setInterval(() => setTick((n) => n + 1), 60_000); return () => window.clearInterval(t); }, []);

  const go = useCallback((message: string, hidden = false) => {
    if (!message.trim()) return;
    setMode('chat');
    setEngine(true);
    void store.send(message, [], { hidden });
  }, [store]);

  // On Home, "ask Nimbus" (palette) and Ctrl J act on this page instead of the slide-over.
  useEffect(() => {
    panel.registerHome({ ask: (t) => go(t), focus: () => inputRef.current?.focus() });
    return () => panel.registerHome(null);
  }, [panel, go]);

  // A brief smile when something just finished well.
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !chat.running) {
      const last = chat.messages[chat.messages.length - 1];
      if (last?.parts.some((p) => p.type === 'data-notice' && (p.data as { level?: string }).level === 'success')) {
        setHappy(true);
        const t = window.setTimeout(() => setHappy(false), 2500);
        wasRunning.current = chat.running;
        return () => window.clearTimeout(t);
      }
    }
    wasRunning.current = chat.running;
  }, [chat.running, chat.messages]);

  const runningAgents = (agents.data ?? []).filter((a) => a.status === 'running').length;
  const minutes = 2 + Math.floor((Date.now() - mountedAt) / 60_000) + 0 * tick;
  const notConnected = channels.data ? [...(channels.data.whatsapp.status !== 'connected' ? ['WhatsApp'] : []), ...(channels.data.email.connected ? [] : ['Email'])] : [];
  const idleStatus = statusLine({ running: runningAgents, replies: needsYou, notConnected });
  const fresh = !!contacts.data && !!agents.data && contacts.data.length === 0 && agents.data.length === 0 && needsYou === 0 && !chat.messages.some((x) => !x.hidden);
  const openCard = openCardKind(chat.messages);
  const openJob = (jobs.data ?? []).find((j) => j.status === 'planning' || j.status === 'working' || j.status === 'waiting_on_owner' || j.status === 'blocked');
  const jobRefetch = jobs.refetch;
  useEffect(() => { if (!chat.running) void jobRefetch(); }, [chat.running, jobRefetch]); // the ledger changes while Nimbus works: read it again when it stops
  const status = chat.running ? 'Working on it' : openJob ? openJob.line : openCard === 'approval' ? 'Going through what needs you' : openCard === 'plan' ? 'Planning Lead Outreach' : openCard === 'setup' ? 'Setting up Lead Outreach' : openCard === 'test' ? 'Ready to preview' : idleStatus;
  const lastMsg = chat.messages[chat.messages.length - 1];
  const thinking = chat.running && lastMsg?.role === 'assistant' && lastMsg.parts.length === 0;
  const mood: NimbusMood = thinking ? 'think' : happy ? 'happy' : 'idle';

  const briefing = useMemo(() => (fresh ? WELCOME_QUESTION : buildBriefing({ feed: feed.data ?? [], since: lastVisit, needsYou })), [fresh, feed.data, lastVisit, needsYou]);
  const greeting = fresh ? `Welcome, ${name.trim().split(/\s+/)[0] || 'there'}.` : greetingFor(period, name);

  const arriving = mode !== 'chat';
  const stage = stageOf({ people: contacts.data?.length ?? 0, agents: agents.data?.length ?? 0, running: runningAgents });
  const chips = fresh && arriving ? WELCOME_OPTIONS : homeChips({ needsYou, running: chat.running, openCard: !arriving && openCard !== null, stage });
  const onChip = (c: HomeChip) => {
    if (c.key === 'go') go('Go through what needs me', true);
    else if (c.key === 'replies') go('Show replies', true);
    else if (c.key === 'create') go(CREATE_SENTENCE);
    else if (c.key === 'reach') go('I want to reach out to people.');
    else if (c.key === 'connect') go('Help me connect WhatsApp or email.');
    else if (c.key === 'look') go('I just want to look around. What is here?');
    else if (c.key === 'status') go('How is it going?', true);
    else if (c.key === 'import') { markFromNimbus(); nav('/people?import=1'); }
    else go('What can you do?');
  };
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const v = text.trim();
    if (chat.running && !v) { store.stop(); return; } // empty input while working = Stop; typed text is queued ("Queued") and sent next
    if (!v) return;
    setText('');
    go(v);
  };

  if (mode === null) return <div className="hm" data-mode="arrive" aria-busy="true" />;
  const arrive = mode === 'arrive';
  return (
    <div className="hm" data-mode={mode} data-fresh={fresh && arrive ? 'true' : undefined}>
      <div aria-hidden className="pointer-events-none fixed inset-0 -z-[9] bg-white/50 transition-opacity duration-[600ms] dark:bg-[#1E232B]/35" style={{ opacity: arrive ? 0 : 1 }} />
      <ShellActions><ActivityMenu checked={checkedAgo(minutes)} /></ShellActions>
      {!arrive && <h1 className="sr-only">Nimbus</h1>}
      <div className="hm-hdr">
        <Nimbus label="Nimbus, your assistant" mood={mood} speaking={(arrive && intro) || chat.running} />
        <div className="hm-cstat" aria-live="polite"><b>Nimbus</b><span>{status}</span></div>
        <div className="hm-gb" aria-hidden={!arrive}>
          {arrive ? <h1 aria-live="polite"><Words text={greeting} /></h1> : <p className="m-0 text-[28px] font-semibold">{greeting}</p>}
          <p><Words text={briefing} base={4} /></p>
          <div className="hm-live"><i aria-hidden />{idleStatus}</div>
        </div>
      </div>
      <div className="hm-feed">
        {engine && <Suspense fallback={null}><HomeConversation top={<DaySummary />} /></Suspense>}
      </div>
      <div className="hm-dock">
        {!arrive && chips.length > 0 && <div className="hm-chips">{chips.map((c) => <button key={c.key} type="button" className="hm-chip" onClick={() => onChip(c)}>{c.pip && <span className="pip" aria-hidden />}{c.label}</button>)}</div>}
        <form className="hm-composer" onSubmit={onSubmit} autoComplete="off">
          <input ref={inputRef} autoFocus id="nimbus-input" aria-label="Message Nimbus" placeholder={arrive ? 'Tell Nimbus what to do...' : 'Reply to Nimbus...'} value={text} onChange={(e) => setText(e.target.value)} onFocus={() => { void loadConversation(); }} />
          {chat.running && <button className="hm-send" type="button" aria-label="Stop" title="Stop" onClick={() => store.stop()}><svg viewBox="0 0 24 24" aria-hidden><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" /></svg></button>}
          <button className="hm-send" type="submit" aria-label={chat.running ? 'Queue message' : 'Send'} disabled={!text.trim()}>
            <svg viewBox="0 0 24 24" aria-hidden><path d="M12 19V5M5 12l7-7 7 7" /></svg>
          </button>
        </form>
        {arrive && <div className="hm-chips">{chips.map((c) => <button key={c.key} type="button" className="hm-chip" onClick={() => onChip(c)}>{c.pip && <span className="pip" aria-hidden />}{c.label}</button>)}</div>}
      </div>
    </div>
  );
}
