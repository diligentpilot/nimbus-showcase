import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';

const ROWS: [string, string][] = [
  ['Ctrl or Cmd + K', 'Open the command palette'], ['Ctrl or Cmd + J', 'Open or close the assistant'], ['G then N', 'Go to Nimbus'], ['G then A', 'Go to Agents'],
  ['G then P', 'Go to People'], ['G then I', 'Go to Inbox'], ['G then T', 'Go to Integrations'], ['/', 'Open the command palette'],
  ['Enter', 'Send a chat message'], ['Shift + Enter', 'New line in a message'], ['Esc', 'Close a panel or stop typing a command'], ['?', 'Show this list'],
];
export function ShortcutsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader><DialogTitle>Keyboard shortcuts</DialogTitle><DialogDescription>Shortcuts pause while you are typing in a field.</DialogDescription></DialogHeader>
        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
          {ROWS.map(([k, d]) => (<div key={k} className="contents"><dt><kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-xs">{k}</kbd></dt><dd className="text-muted-foreground">{d}</dd></div>))}
        </dl>
      </DialogContent>
    </Dialog>
  );
}
