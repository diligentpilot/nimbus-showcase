import { useState, type FormEvent } from 'react';
import { Check, ChevronDown, Coins, LogOut, Plus } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { toast } from '@/components/ui/sonner';
import { useSignOut } from '@/features/auth/session';
import { useCreateWorkspace, useWorkspaces } from '@/api/hooks';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useApi, useWorkspaceId } from '@/api/provider';
import { initials } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Skeleton } from '@/components/ui/skeleton';

/** Workspace tile (name, sub-line, chevron). `compact` = avatar-only tile for the phone top row; its menu also carries theme and sign out. */
export function WorkspaceSwitcher({ compact }: { compact?: boolean }) {
  const { data, isLoading } = useWorkspaces();
  const api = useApi();
  const id = useWorkspaceId();
  const qc = useQueryClient();
  const nav = useNavigate();
  const signOut = useSignOut();
  const [creating, setCreating] = useState(false);
  const current = data?.find((w) => w.id === id);
  if (isLoading || !current) return <Skeleton className={compact ? 'size-10 rounded-[14px]' : 'h-[58px] rounded-[14px]'} />;
  const switchTo = async (wid: string) => {
    if (wid === id) return;
    await api.workspaces.switchTo(wid);
    await qc.invalidateQueries({ queryKey: ['workspaces'] });
    nav('/');
    toast(`Switched to ${data!.find((w) => w.id === wid)?.name}`);
  };
  return (
    <>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button aria-label={`Switch business, current: ${current.name}`} className={cn('tile tile-lift flex items-center gap-2.5 rounded-[14px] text-left', compact ? 'size-10 justify-center' : 'w-full p-2.5')}>
          <Avatar className="size-7 rounded-lg"><AvatarFallback className="rounded-lg bg-accent text-[13px] font-bold text-primary">{initials(current.name)}</AvatarFallback></Avatar>
          <span className={cn('min-w-0 flex-1', compact && 'hidden')}><span className="block truncate text-[14px] font-semibold leading-tight">{current.name}</span><span className="block truncate text-xs text-muted-foreground">{current.city} · {current.plan}</span></span>
          <ChevronDown aria-hidden className={cn('size-3.5 text-muted-foreground', compact && 'hidden')} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuLabel>Workspaces</DropdownMenuLabel>
        {data!.map((w) => (
          <DropdownMenuItem key={w.id} onSelect={() => void switchTo(w.id)}>
            <Avatar className="size-6 rounded-md"><AvatarFallback className="rounded-md text-[10px]">{initials(w.name)}</AvatarFallback></Avatar>
            <span className="flex-1 truncate">{w.name}</span>{w.id === id && <Check />}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => setCreating(true)}><Plus /> Add a business</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => nav('/credits')}><Coins /> Credits</DropdownMenuItem>
      {compact && (<><DropdownMenuSeparator /><DropdownMenuItem destructive onSelect={() => { void signOut().then(() => nav('/signin')); }}><LogOut /> Sign out</DropdownMenuItem></>)}
      </DropdownMenuContent>
    </DropdownMenu>
    <CreateWorkspaceDialog open={creating} onOpenChange={setCreating} />
    </>
  );
}

/** Mock "Create workspace": a name, then the new workspace opens (it starts empty). */
export function CreateWorkspaceDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const create = useCreateWorkspace();
  const nav = useNavigate();
  const [name, setName] = useState('');
  const [err, setErr] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    if (n.length < 2) return setErr('Add a business name to continue');
    create.mutate(n, { onSuccess: (w) => { onOpenChange(false); setName(''); nav('/'); toast(`${w.name} is ready. It starts empty, so a good first step is to ask Nimbus.`); }, onError: () => setErr('The workspace could not be created. Try again.') });
  };
  return (
    <Dialog open={open} onOpenChange={(o) => { onOpenChange(o); if (!o) { setErr(''); setName(''); } }}>
      <DialogContent className="max-w-sm">
        <DialogHeader><DialogTitle>Add a business</DialogTitle><DialogDescription>Each business keeps its own agents, people and channels.</DialogDescription></DialogHeader>
        <form onSubmit={submit} noValidate className="grid gap-3">
          <div className="grid gap-1.5"><Label htmlFor="ws-name">Business name</Label><Input id="ws-name" value={name} autoComplete="organization" aria-invalid={!!err} onChange={(e) => { setName(e.target.value); setErr(''); }} />{err && <p role="alert" className="text-xs text-danger">{err}</p>}</div>
          <DialogFooter><Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button><Button type="submit" disabled={create.isPending}>Add business</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
