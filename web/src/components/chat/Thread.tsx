import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { ActionBarPrimitive, ComposerPrimitive, MessagePrimitive, ThreadPrimitive, useAui, useAuiState, type DataMessagePartComponent } from '@assistant-ui/react';
import { ArrowDown, ArrowUp, AtSign, ChevronRight, Copy, FileSpreadsheet, Loader2, Paperclip, Pencil, RefreshCw, Slash, Square, X } from 'lucide-react';
import type { BlockByType, BlockType, FilePart, UIMessage } from '@/api/chat-types';
import { useContacts } from '@/api/hooks';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/components/ui/sonner';
import { cn } from '@/lib/utils';
import { RenderBlock, blockRegistry } from './blocks';
import { blockSummary, blockToText, isCollapsible } from './blocks/fallback';
import { Markdown } from './Markdown';
import { ToolRow } from './ToolRow';
import { ApprovalTool } from './ApprovalTool';
import { useChatState } from './store-context';
import { Nimbus } from '@/components/shell/Nimbus';

/* ---------- parts ---------- */
/** True for the cards of an older assistant message: they fold to one line (newest turn stays open; cards the owner must act on never fold). */
const CollapseCtx = createContext(false);
function BlockPart({ type, data }: { type: BlockType; data: BlockByType[BlockType] }) {
  const older = useContext(CollapseCtx);
  const [open, setOpen] = useState(false);
  if (!older || !isCollapsible(type, data)) return <RenderBlock type={type} data={data} />;
  return (
    <div className="my-1.5">
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} data-testid="collapsed-card" className="flex w-full items-center gap-2 rounded-lg border bg-card px-3 py-1.5 text-left text-[13px] text-muted-foreground hover:bg-accent/60">
        <ChevronRight aria-hidden className={cn('size-3.5 shrink-0 transition-transform', open && 'rotate-90')} /><span className="min-w-0 flex-1 truncate">{blockSummary(type, data)}</span><span className="text-xs">{open ? 'Hide' : 'Show'}</span>
      </button>
      {open && <RenderBlock type={type} data={data} />}
    </div>
  );
}
const blockParts: Record<string, DataMessagePartComponent> = {};
for (const type of Object.keys(blockRegistry) as BlockType[]) {
  blockParts[type] = ({ data }) => <BlockPart type={type} data={data as BlockByType[typeof type]} />;
}

/** "Nimbus is working... 12s" with the tool it is on right now. Shown for the whole turn so a slow answer never looks stuck. */
export function Working({ raw }: { raw: UIMessage }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const secs = Math.max(0, Math.round((now - new Date(raw.createdAt).getTime()) / 1000));
  const running = [...raw.parts].reverse().find((p) => p.type === 'tool' && p.state === 'running') as { label: string } | undefined;
  // the current step in words: the tool that is running, or "Thinking" before anything has happened
  const step = running?.label ?? (raw.parts.length === 0 ? 'Thinking it through' : '');
  return (
    <p role="status" data-testid="working" className="mt-1.5 flex items-center gap-2 text-[13px] text-muted-foreground">
      <Loader2 aria-hidden className="size-3.5 animate-spin motion-reduce:animate-none" />
      <span>Nimbus is working... {secs}s{step ? <> <span aria-hidden>·</span> {step}</> : null}</span>
    </p>
  );
}
const FileChip: DataMessagePartComponent = ({ data }) => {
  const f = data as FilePart;
  return (
    <div className="mb-1.5 w-full max-w-sm overflow-hidden rounded-lg border bg-card text-card-foreground">
      <p className="flex items-center gap-2 border-b px-3 py-1.5 text-xs font-medium"><FileSpreadsheet aria-hidden className="size-3.5" />{f.name}{f.preview ? `: ${f.preview.total} rows` : ''}</p>
      {f.preview && (
        <div className="overflow-x-auto text-xs"><table className="w-full"><thead><tr>{f.preview.columns.map((c) => <th key={c} className="px-2.5 py-1 text-left font-medium text-muted-foreground">{c}</th>)}</tr></thead>
          <tbody>{f.preview.rows.slice(0, 3).map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} className="px-2.5 py-1">{c}</td>)}</tr>)}</tbody></table></div>
      )}
    </div>
  );
};
const partComponents = {
  Text: ({ text }: { text: string }) => <Markdown text={text} />,
  tools: { by_name: { request_approval: ApprovalTool }, Fallback: ToolRow },
  data: { by_name: { ...blockParts, file: FileChip } },
};

/* ---------- messages ---------- */
/** 'home' = the compact 14px conversation on Nimbus Home (card avatar 32px, no copy/regenerate bar); 'panel' = the slim slide-over. */
const VariantCtx = createContext<'panel' | 'home'>('panel');

function useRaw(): UIMessage | undefined {
  return useAuiState((s) => (s.message as unknown as { metadata?: { custom?: { raw?: UIMessage } } }).metadata?.custom?.raw);
}

function UserMessage() {
  const raw = useRaw();
  const home = useContext(VariantCtx) === 'home';
  if (raw?.hidden) return null;
  return (
    <MessagePrimitive.Root className={cn('group flex flex-col items-end gap-1', home ? 'animate-[rise_0.4s_both] py-0' : 'py-2')} data-role="user">
      <div className={cn(home ? 'max-w-[80%] rounded-2xl rounded-br-[4px] border bg-card px-3.5 py-2 text-[14px] leading-normal text-card-foreground shadow-card' : 'max-w-[88%] rounded-2xl rounded-br-md bg-primary px-4 py-2.5 text-[14.5px] leading-relaxed text-primary-foreground [&_.md_a]:text-primary-foreground [&_.md_code]:bg-white/20')}>
        <MessagePrimitive.Parts components={partComponents} />
      </div>
      {raw?.queued && <p role="status" data-testid="queued" className="text-xs text-muted-foreground">Queued. Sends when Nimbus finishes.</p>}
      {!home && (
        <ActionBarPrimitive.Root hideWhenRunning className="flex gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 max-lg:opacity-100">
          <ActionBarPrimitive.Edit asChild><Button size="icon-sm" variant="ghost" aria-label="Edit message"><Pencil /></Button></ActionBarPrimitive.Edit>
          <ActionBarPrimitive.Copy asChild><Button size="icon-sm" variant="ghost" aria-label="Copy message"><Copy /></Button></ActionBarPrimitive.Copy>
        </ActionBarPrimitive.Root>
      )}
    </MessagePrimitive.Root>
  );
}

function AssistantMessage() {
  const raw = useRaw();
  const home = useContext(VariantCtx) === 'home';
  const running = useAuiState((st) => st.thread.isRunning);
  const stopped = raw?.status === 'stopped';
  const errored = raw?.status === 'error';
  const copyAll = () => {
    const t = (raw?.parts ?? []).map((p) => (p.type === 'text' ? p.text : p.type.startsWith('data-') ? blockToText(p.type.slice(5) as BlockType, (p as unknown as { data: never }).data) : '')).filter(Boolean).join('\n\n');
    void navigator.clipboard?.writeText(t).then(() => toast('Copied to clipboard'));
  };
  const streaming = raw?.status === 'streaming';
  const myId = useAuiState((st) => st.message.id);
  const lastAssistantId = useAuiState((st) => [...st.thread.messages].reverse().find((m) => m.role === 'assistant')?.id);
  const older = !streaming && lastAssistantId !== undefined && lastAssistantId !== myId;
  return (
    <MessagePrimitive.Root className={cn('group flex', home ? 'animate-[rise_0.4s_both] gap-2.5 py-0' : 'gap-3 py-2')} data-role="assistant">
      <span aria-hidden className={cn('shrink-0', home ? 'mt-0 w-8' : 'mt-0.5 w-8')}><Nimbus width={32} speaking={streaming && running} mood={streaming && raw?.parts.length === 0 ? 'think' : 'idle'} /></span>
      <article className={cn('min-w-0 flex-1 leading-relaxed', home ? 'pt-[3px] text-[14px] leading-normal' : 'text-[14.5px]')} aria-label="Nimbus message">
        <CollapseCtx.Provider value={older}><MessagePrimitive.Parts components={partComponents} /></CollapseCtx.Provider>
        {streaming && raw && <Working raw={raw} />}
        {/* ONE loader: the 'Nimbus is working' line above carries the step. The three-dot indicator was removed so the two never show together. */}
        {stopped && <p className="mt-1 text-xs text-muted-foreground">Stopped by you.</p>}
        {errored && (
          <p role="alert" className="mt-2 rounded-md bg-danger-soft px-3 py-2 text-sm text-danger-soft-foreground">{raw?.error}{' '}
            <ActionBarPrimitive.Reload asChild><button className="font-medium underline">Try again</button></ActionBarPrimitive.Reload></p>
        )}
        {!home && (
          <ActionBarPrimitive.Root hideWhenRunning className="mt-1 flex gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 max-lg:opacity-100">
            <Tip label="Copy"><Button size="icon-sm" variant="ghost" aria-label="Copy answer" onClick={copyAll}><Copy /></Button></Tip>
            <ActionBarPrimitive.Reload asChild><Button size="icon-sm" variant="ghost" aria-label="Regenerate answer"><RefreshCw /></Button></ActionBarPrimitive.Reload>
          </ActionBarPrimitive.Root>
        )}
      </article>
    </MessagePrimitive.Root>
  );
}

function EditComposer() {
  return (
    <MessagePrimitive.Root className="flex justify-end py-2">
      <ComposerPrimitive.Root className="w-full max-w-[88%] rounded-2xl border bg-card p-3 shadow-card">
        <ComposerPrimitive.Input className="max-h-40 w-full resize-none bg-transparent text-[14.5px] outline-hidden" aria-label="Edit your message" autoFocus />
        <div className="mt-2 flex justify-end gap-2">
          <ComposerPrimitive.Cancel asChild><Button size="sm" variant="ghost">Cancel</Button></ComposerPrimitive.Cancel>
          <ComposerPrimitive.Send asChild><Button size="sm">Save and resend</Button></ComposerPrimitive.Send>
        </div>
      </ComposerPrimitive.Root>
    </MessagePrimitive.Root>
  );
}

/* ---------- composer ---------- */
const SLASH = [
  { cmd: '/agent', hint: 'Create an agent from a sentence', text: 'reach out to my leads: first a voice AI call, then a WhatsApp message, then an email, repeat every 2 days until they agree to a meeting or opt out' },
  { cmd: '/leads', hint: 'Show people who match', text: 'Show me new leads nobody has contacted yet' },
  { cmd: '/approvals', hint: 'What is waiting for me', text: 'What drafts are waiting for my approval?' },
  { cmd: '/report', hint: 'How did this week go', text: 'How did this week go?' },
  { cmd: '/call', hint: 'Show the latest call', text: 'Show the latest call transcript' },
];

function SuggestionMenu({ items, index, onPick, label }: { items: { key: string; title: string; hint?: string }[]; index: number; onPick: (i: number) => void; label: string }) {
  if (!items.length) return null;
  return (
    <ul role="listbox" aria-label={label} className="absolute inset-x-0 bottom-full z-20 mb-2 max-h-56 overflow-y-auto rounded-lg border bg-popover p-1 shadow-pop">
      {items.map((it, i) => (
        <li key={it.key} role="option" aria-selected={i === index} id={`sugg-${i}`}>
          <button type="button" tabIndex={-1} onMouseDown={(e) => { e.preventDefault(); onPick(i); }} className={cn('flex w-full items-baseline gap-2 rounded-md px-2.5 py-2 text-left text-sm', i === index && 'bg-accent text-accent-foreground')}>
            <span className="font-medium">{it.title}</span>{it.hint && <span className="truncate text-xs text-muted-foreground">{it.hint}</span>}
          </button>
        </li>
      ))}
    </ul>
  );
}

function Composer({ placeholder = 'Tell Nimbus what to do...' }: { placeholder?: string }) {
  const aui = useAui();
  const text = useAuiState((s) => s.composer.text);
  const running = useAuiState((s) => s.thread.isRunning);
  const { working } = useChatState();
  const [idx, setIdx] = useState(0);
  const { data: contacts } = useContacts();
  const taRef = useRef<HTMLTextAreaElement>(null);

  const slashMatch = /^\/(\w*)$/.exec(text);
  const atMatch = /(?:^|\s)@([\w ]{0,20})$/.exec(text);
  const slashItems = slashMatch ? SLASH.filter((s) => s.cmd.startsWith(`/${slashMatch[1]}`)).map((s) => ({ key: s.cmd, title: s.cmd, hint: s.hint })) : [];
  const atItems = atMatch ? (contacts ?? []).filter((c) => c.name.toLowerCase().includes(atMatch[1]!.toLowerCase())).slice(0, 6).map((c) => ({ key: c.id, title: c.name, hint: c.company })) : [];
  const items = slashItems.length ? slashItems : atItems;
  const menuLabel = slashItems.length ? 'Commands' : 'People';
  useEffect(() => setIdx(0), [text]);

  const pick = (i: number) => {
    const it = items[i];
    if (!it) return;
    if (slashItems.length) aui.composer().setText(SLASH.find((s) => s.cmd === it.key)!.text);
    else aui.composer().setText(text.replace(/@[\w ]{0,20}$/, `@${it.title} `));
    taRef.current?.focus();
  };
  const onKeyDownCapture = (e: React.KeyboardEvent) => {
    // assistant-ui ignores Enter while a turn runs; we want it to queue the message ("Queued") instead of doing nothing.
    if (running && !items.length && e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && text.trim()) { e.preventDefault(); e.stopPropagation(); aui.composer().send(); return; }
    if (!items.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); setIdx((i) => (i + 1) % items.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); setIdx((i) => (i - 1 + items.length) % items.length); }
    else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); pick(idx); }
    else if (e.key === 'Escape') { e.stopPropagation(); aui.composer().setText(text.replace(/[/@][\w ]*$/, '')); }
  };

  return (
    <ComposerPrimitive.Root className="relative mx-auto w-full max-w-3xl px-3 pb-3 max-lg:pb-safe" onKeyDownCapture={onKeyDownCapture}>
      {working && <p role="status" className="px-2 pb-1.5 text-xs text-muted-foreground">Nimbus is still working on this. The rest will appear here.</p>}
      <ComposerPrimitive.AttachmentDropzone className="rounded-2xl border bg-card shadow-card transition-colors focus-within:border-primary data-[dragging]:border-primary data-[dragging]:bg-accent">
        <SuggestionMenu items={items} index={idx} onPick={pick} label={menuLabel} />
        <ComposerPrimitive.Attachments>{() => <div className="px-3 pt-2"><AttachmentChip /></div>}</ComposerPrimitive.Attachments>
        <ComposerPrimitive.Input
          ref={taRef}
          rows={1}
          placeholder={placeholder}
          aria-label="Message Nimbus"
          aria-keyshortcuts="Enter"
          aria-controls={items.length ? undefined : undefined}
          className="max-h-44 min-h-12 w-full resize-none bg-transparent px-4 pt-3 text-[15px] outline-hidden placeholder:text-muted-foreground max-lg:text-base"
        />
        <div className="flex items-center gap-1 px-2 pb-2">
          <ComposerPrimitive.AddAttachment asChild><Button size="icon-sm" variant="ghost" aria-label="Attach a CSV file"><Paperclip /></Button></ComposerPrimitive.AddAttachment>
          <Tip label="Commands: type /"><Button size="icon-sm" variant="ghost" aria-label="Insert a command" onClick={() => aui.composer().setText('/')}><Slash /></Button></Tip>
          <Tip label="Mention a person: type @"><Button size="icon-sm" variant="ghost" aria-label="Mention a person" onClick={() => aui.composer().setText(`${text}@`)}><AtSign /></Button></Tip>
          <span className="flex-1" />
          {running && <ComposerPrimitive.Cancel asChild><Button size="sm" variant="outline" aria-label="Stop generating"><Square className="fill-current" />Stop</Button></ComposerPrimitive.Cancel>}
          <ComposerPrimitive.Send asChild><Button size="icon-sm" aria-label={running ? 'Queue message' : 'Send message'}><ArrowUp /></Button></ComposerPrimitive.Send>
        </div>
      </ComposerPrimitive.AttachmentDropzone>
    </ComposerPrimitive.Root>
  );
}

function AttachmentChip() {
  const name = useAuiState((s) => (s as unknown as { attachment: { name: string } }).attachment.name);
  const aui = useAui();
  return (
    <span className="inline-flex items-center gap-1.5 rounded-md bg-accent px-2 py-1 text-xs text-accent-foreground">
      <FileSpreadsheet aria-hidden className="size-3.5" />{name}
      <button type="button" aria-label={`Remove ${name}`} className="rounded p-0.5 hover:bg-card" onClick={() => void (aui as unknown as { attachment: () => { remove: () => void } }).attachment().remove()}><X className="size-3" /></button>
    </span>
  );
}

/* ---------- thread ---------- */
/** Slim slide-over thread (non-Home pages): messages plus the full composer. `empty` is the context-aware opening shown while the thread is empty. */
export function Thread({ empty, placeholder }: { empty?: ReactNode; placeholder?: string }) {
  return (
    <VariantCtx.Provider value="panel">
      <ThreadPrimitive.Root className="relative flex h-full min-h-0 flex-col">
        <ThreadPrimitive.Viewport className="flex-1 overflow-y-auto scroll-smooth scrollbar-thin" aria-label="Conversation">
          <div className="mx-auto w-full max-w-3xl px-3 py-4">
            {empty && <ThreadPrimitive.Empty>{empty}</ThreadPrimitive.Empty>}
            <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage, EditComposer }} />
          </div>
        </ThreadPrimitive.Viewport>
        <ThreadPrimitive.ScrollToBottom asChild>
          <Button size="icon-sm" variant="outline" className="absolute bottom-28 right-4 z-10 rounded-full shadow-pop disabled:invisible" aria-label="Scroll to latest"><ArrowDown /></Button>
        </ThreadPrimitive.ScrollToBottom>
        <div aria-live="polite" className="sr-only" id="chat-live" />
        <Composer placeholder={placeholder} />
      </ThreadPrimitive.Root>
    </VariantCtx.Provider>
  );
}

/** Nimbus Home conversation: messages only (the composer and chips are Home's own light dock). The viewport is the scrolling `.feed`; `top` is the collapsed day-summary row. */
export function HomeMessages({ top }: { top?: ReactNode }) {
  return (
    <VariantCtx.Provider value="home">
      <ThreadPrimitive.Root className="flex h-full min-h-0 flex-col">
        <ThreadPrimitive.Viewport className="home-feed" aria-label="Conversation">
          <div className="home-in">
            {top}
            <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage, EditComposer }} />
          </div>
        </ThreadPrimitive.Viewport>
      </ThreadPrimitive.Root>
    </VariantCtx.Provider>
  );
}
