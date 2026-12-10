import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bot, Moon, Pause, Sparkles, Sun, Users } from 'lucide-react';
import { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from '@/components/ui/command';
import { useAgents, useContacts, useSetPaused, useSettings, useWorkspaces } from '@/api/hooks';
import { useApi, useWorkspaceId } from '@/api/provider';
import { useAssistantPanel } from '@/components/chat/panel-context';
import { toast } from '@/components/ui/sonner';
import { useQueryClient } from '@tanstack/react-query';
import { NAV } from './nav';
import { useTheme } from './theme';

/** Cmd/Ctrl+K. Groups: Go to, Actions, People and agents, and "Ask Nimbus" for any unmatched text. */
export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const nav = useNavigate();
  const [q, setQ] = useState('');
  const { ask } = useAssistantPanel();
  const theme = useTheme();
  const agents = useAgents();
  const contacts = useContacts();
  const settings = useSettings();
  const setPaused = useSetPaused();
  const workspaces = useWorkspaces();
  const api = useApi();
  const wsId = useWorkspaceId();
  const qc = useQueryClient();

  const run = (fn: () => void) => { onOpenChange(false); setQ(''); setTimeout(fn, 0); };
  const people = useMemo(() => (q.length > 1 ? (contacts.data ?? []).filter((c) => `${c.name} ${c.company}`.toLowerCase().includes(q.toLowerCase())).slice(0, 5) : []), [q, contacts.data]);

  return (
    <CommandDialog open={open} onOpenChange={(o) => { onOpenChange(o); if (!o) setQ(''); }} title="Command palette">
      <Command label="Command palette">
        <CommandInput value={q} onValueChange={setQ} placeholder="Search, jump, or ask Nimbus" />
        <CommandList>
          <CommandEmpty>Nothing matches. Press Enter to ask Nimbus instead.</CommandEmpty>
          <CommandGroup heading="Go to">
            {NAV.map((n) => <CommandItem key={n.to} value={`go ${n.label}`} onSelect={() => run(() => nav(n.to))}><n.icon />{n.label}<CommandShortcut>{n.shortcut.toUpperCase()}</CommandShortcut></CommandItem>)}
          </CommandGroup>
          <CommandGroup heading="Actions">
            <CommandItem value="add agent create new agent" onSelect={() => run(() => nav('/agents/new'))}><Bot />Add an agent</CommandItem>
            <CommandItem value="ask nimbus" onSelect={() => run(() => ask())}><Sparkles />Ask Nimbus<CommandShortcut>Ctrl J</CommandShortcut></CommandItem>
            <CommandItem value="pause resume all agents" onSelect={() => run(() => setPaused.mutate(!settings.data?.paused, { onSuccess: () => toast(settings.data?.paused ? 'Agents are back at work' : 'All agents paused') }))}><Pause />{settings.data?.paused ? 'Resume all agents' : 'Pause all agents'}</CommandItem>
            <CommandItem value="toggle theme dark light" onSelect={() => run(() => theme.setChoice(theme.resolved === 'dark' ? 'light' : 'dark'))}>{theme.resolved === 'dark' ? <Sun /> : <Moon />}Switch to {theme.resolved === 'dark' ? 'light' : 'dark'} theme</CommandItem>
            {workspaces.data?.filter((w) => w.id !== wsId).map((w) => (
              <CommandItem key={w.id} value={`switch workspace ${w.name}`} onSelect={() => run(() => { void api.workspaces.switchTo(w.id).then(() => { void qc.invalidateQueries({ queryKey: ['workspaces'] }); nav('/'); toast(`Switched to ${w.name}`); }); })}><Users />Switch to {w.name}</CommandItem>
            ))}
          </CommandGroup>
          {(agents.data?.length ?? 0) > 0 && (
            <CommandGroup heading="Agents">
              {agents.data!.map((a) => <CommandItem key={a.id} value={`agent ${a.name}`} onSelect={() => run(() => nav(`/agents/${a.id}`))}><Bot />{a.name}</CommandItem>)}
            </CommandGroup>
          )}
          {people.length > 0 && (
            <CommandGroup heading="People">
              {people.map((c) => <CommandItem key={c.id} value={`person ${c.name} ${c.company}`} onSelect={() => run(() => nav('/people'))}><Users />{c.name}<span className="text-xs text-muted-foreground">{c.company}</span></CommandItem>)}
            </CommandGroup>
          )}
          <CommandGroup heading="Ask">
            <CommandItem forceMount value={`ask the assistant ${q}`} onSelect={() => run(() => ask(q || undefined))}><Sparkles />{q ? `Ask Nimbus: "${q}"` : 'Ask Nimbus'}</CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>
    </CommandDialog>
  );
}
