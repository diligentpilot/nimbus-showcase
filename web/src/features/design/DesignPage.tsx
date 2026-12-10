import { useState } from 'react';
import { Bot, Inbox, Plus, Search } from 'lucide-react';
import { Page, PageHeader } from '@/components/shell/PageHeader';
import { EmptyState } from '@/components/shell/EmptyState';
import { Nimbus } from '@/components/shell/Nimbus';
import { SkyBackground } from '@/components/SkyBackground';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/components/ui/sonner';
import { RenderBlock, ApprovalCard } from '@/components/chat';
import type { BlockByType } from '@/api/chat-types';
import { tokens } from '@/styles/tokens.generated';
import { appSkyDark, appSkyLight, type Period } from '@/lib/sky';
import { cn } from '@/lib/utils';

// Owner: shared. Route /design. Lists tokens and every shared component in light and dark. Add new shared components here.
const GROUPS: [string, string[]][] = [
  ['Surfaces', ['background', 'card', 'popover', 'muted', 'secondary', 'accent']],
  ['Text', ['foreground', 'muted-foreground', 'sky-text', 'card-foreground']],
  ['Brand', ['primary', 'primary-foreground', 'sky', 'sky-foreground', 'ring']],
  ['Status', ['success', 'success-soft', 'warning', 'warning-soft', 'danger', 'danger-soft', 'info', 'info-soft', 'destructive']],
  ['Warm', ['warm', 'warm-foreground', 'butter', 'butter-foreground']],
  ['Lines', ['border', 'input']],
  ['Charts', ['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5']],
];

const sampleBlocks: { [K in keyof BlockByType]: BlockByType[K] } = {
  lead_table: { v: 1, title: 'New leads', total: 2, rows: [{ id: '1', name: 'Rajesh Gupta', company: 'Gupta Sweets', status: 'new', note: 'Gurgaon', lastActivity: 'Not contacted' }, { id: '2', name: 'Anita Verma', company: 'Khanna Clinic', status: 'replied', note: 'Noida', lastActivity: '2 hours ago' }], actions: [{ label: 'Start an agent for these', prompt: 'start' }] },
  plan_card: { v: 1, planId: 'p', name: 'Lead Outreach', summary: 'Call, WhatsApp, then email.', steps: [{ id: '1', text: 'Place a voice AI call', channel: 'call' }, { id: '2', text: 'Two days later, send a WhatsApp message', channel: 'whatsapp' }, { id: '3', text: 'Two days later, send an email', channel: 'email' }], stopWhen: ['They agree to a meeting', 'They ask to stop'], status: 'draft' },
  setup_form: { v: 1, formId: 'f', title: 'Set up Lead Outreach', intro: 'WhatsApp is already connected. I only need these.', done: [{ label: 'WhatsApp connected' }], fields: [{ name: 'leads', label: 'Leads list', type: 'csv', required: true }, { name: 'email', label: 'Email sender', type: 'email', required: true }], submitLabel: 'Save and preview' },
  approval_card: { v: 1, approvalId: 'a', title: 'Send a WhatsApp message to Rajesh Gupta?', channel: 'whatsapp', recipient: 'Rajesh Gupta', body: 'Hi Rajesh, here is the quote for 3 split ACs: Rs 1,38,000 including GST.', why: 'He asked for a quote.', status: 'pending' },
  test_run_preview: { v: 1, runId: 'r', agentName: 'Lead Outreach', totalPeople: 21, people: [{ name: 'Rajesh Gupta', company: 'Gupta Sweets', channel: 'call' }], messages: [{ to: 'WhatsApp', channel: 'whatsapp', text: 'Hi, this is Sharma Cooling. Would you like a quote?' }], status: 'preview' },
  chart: { v: 1, kind: 'bar', title: 'Replies per day', unit: 'replies', points: [{ label: 'Mon', value: 5 }, { label: 'Tue', value: 6 }, { label: 'Wed', value: 8 }] },
  call_transcript: { v: 1, contactName: 'Vikram Malhotra', durationSec: 134, outcome: 'Asked for a site visit', summary: 'Interested in two units.', lines: [{ who: 'agent', text: 'Hello Vikram, calling from Sharma Cooling.' }, { who: 'contact', text: 'Yes, go ahead.' }] },
  notice: { v: 1, level: 'success', title: 'Reply approved', text: 'It was sent from your WhatsApp number.' },
  setup_checklist: { v: 1, title: 'Ready to start?', progress: { done: 1, total: 3 }, items: [{ id: 'people', label: 'People imported', done: true, detail: '12 people' }, { id: 'whatsapp', label: 'WhatsApp', done: false, detail: 'Not connected', action: { label: 'Connect WhatsApp', href: '/app/integrations?open=whatsapp' } }, { id: 'email', label: 'Email', done: false, detail: 'Not connected' }], action: { label: 'Connect WhatsApp', href: '/app/integrations?open=whatsapp' } },
  workflow_preview: { v: 1, title: 'Follow-up flow', trigger: 'A new lead arrives', steps: [{ id: 's1', label: 'Send a WhatsApp message', kind: 'message' }, { id: 's2', label: 'Wait two days', kind: 'wait' }] },
  prompt: { v: 1, promptKind: 'choice', promptId: 'q1', question: 'Which channel first?', options: [{ value: 'whatsapp', label: 'WhatsApp' }, { value: 'email', label: 'Email' }] },
  start_card: { v: 1, agentId: 'ag', agentName: 'Say hi to Prakhar', channels: [{ channel: 'whatsapp', name: 'WhatsApp', connected: false }], steps: [{ id: 's1', text: 'Hi', channel: 'whatsapp', timing: 'Right away' }, { id: 's2', text: 'Hi', channel: 'whatsapp', timing: '+5 min' }], schedule: 'Every day, 10 am to 6 pm IST', autonomy: 'acts_alone', stopWhen: ['they opt out'], totalPeople: 1, audience: 'Prakhar', messages: [{ to: 'Prakhar · Right away WhatsApp', channel: 'whatsapp', text: 'Hi', person: 'Prakhar' }, { to: 'Prakhar · +5 min WhatsApp', channel: 'whatsapp', text: 'Hi', held: true, reason: 'Held: too soon after the last WhatsApp message', person: 'Prakhar' }], notes: ['One message would be held by your sending rules.'], nextLine: 'WhatsApp is not connected, so those steps cannot send yet. It will send on its own, following your sending rules. You can pause it any time.' },
  prospect_review: { v: 1, searchId: 'ps_sample', query: 'commercial architects', location: 'Pune', status: 'open', source: 'google_places', totalFound: 12, matchedCount: 10, selectedCount: 10, maybeCount: 1, duplicateCount: 2, samples: [{ id: 'c1', name: 'Acme Studio', area: 'Pune, Maharashtra', website: 'https://acmestudio.example', phone: '+919000000001', match: 'yes', confidence: 'high', matchReason: 'Commercial B2B architecture practice.', channels: ['whatsapp', 'call'] }], channels: { whatsapp: 8, call: 10, email: 3, isHeuristic: true }, estimatedCostInr: 4.0, remainingDailySearches: 19, remainingDailyAdds: 200, dndHeadsUp: 'These are cold contacts. Calls to numbers on the DND registry can be a problem.', actions: [{ label: 'Add these 10 people', prompt: 'Add selected prospects from ps_sample' }] },
};

function Swatches({ mode }: { mode: 'light' | 'dark' }) {
  return (
    <div className="space-y-4">
      {GROUPS.map(([g, names]) => (
        <div key={g}><p className="mb-1.5 text-xs font-medium text-muted-foreground">{g}</p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {names.map((n) => (
              <div key={n} className="flex items-center gap-2 rounded-md border bg-card p-1.5">
                <span className="size-8 shrink-0 rounded border" style={{ background: `var(--${n})` }} />
                <span className="min-w-0 text-[11px] leading-tight"><span className="block truncate font-medium">--{n}</span><span className="block font-mono text-muted-foreground">{tokens[mode][n]}</span></span>
              </div>))}
          </div>
        </div>))}
    </div>
  );
}

function Components() {
  const [on, setOn] = useState(true);
  return (
    <div className="space-y-6">
      <Section title="Buttons">
        <div className="flex flex-wrap gap-2"><Button>Primary</Button><Button variant="sky">Sky</Button><Button variant="secondary">Secondary</Button><Button variant="outline">Outline</Button><Button variant="ghost">Ghost</Button><Button variant="destructive">Destructive</Button><Button disabled>Disabled</Button><Button size="icon" aria-label="Add"><Plus /></Button></div>
      </Section>
      <Section title="Form controls">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5"><Label htmlFor={`i-${on}`}>Input</Label><Input id={`i-${on}`} placeholder="Business name" /></div>
          <div className="space-y-1.5"><Label>Select</Label><Select defaultValue="a"><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="a">Ask me before sending</SelectItem><SelectItem value="b">Acts alone</SelectItem></SelectContent></Select></div>
          <div className="space-y-1.5 sm:col-span-2"><Label>Textarea</Label><Textarea placeholder="Describe the job" /></div>
          <label className="flex items-center gap-2 text-sm"><Switch checked={on} onCheckedChange={setOn} /> Switch</label>
          <label className="flex items-center gap-2 text-sm"><Checkbox defaultChecked /> Checkbox</label>
        </div>
      </Section>
      <Section title="Badges and avatar">
        <div className="flex flex-wrap items-center gap-2"><Badge variant="default">Default</Badge><Badge>Secondary</Badge><Badge variant="outline">Outline</Badge><Badge variant="success">Running</Badge><Badge variant="warning">Waiting for you</Badge><Badge variant="danger">Failed</Badge><Badge variant="info">Info</Badge><Badge variant="muted">Paused</Badge><Avatar><AvatarFallback>PS</AvatarFallback></Avatar></div>
      </Section>
      <Section title="Card, table, tabs">
        <Card><CardHeader><CardTitle>Card title</CardTitle><CardDescription>Supporting text in muted foreground.</CardDescription></CardHeader><CardContent>
          <Table><TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Status</TableHead></TableRow></TableHeader><TableBody><TableRow><TableCell>Rajesh Gupta</TableCell><TableCell><Badge variant="info">New</Badge></TableCell></TableRow><TableRow><TableCell>Anita Verma</TableCell><TableCell><Badge variant="success">Replied</Badge></TableCell></TableRow></TableBody></Table>
          <Tabs defaultValue="a" className="mt-3"><TabsList><TabsTrigger value="a">Overview</TabsTrigger><TabsTrigger value="b">Activity</TabsTrigger></TabsList><TabsContent value="a">Overview content</TabsContent><TabsContent value="b">Activity content</TabsContent></Tabs></CardContent></Card>
      </Section>
      <Section title="Overlays">
        <div className="flex flex-wrap gap-2">
          <Dialog><DialogTrigger asChild><Button variant="outline">Dialog</Button></DialogTrigger><DialogContent><DialogHeader><DialogTitle>Pause all agents?</DialogTitle><DialogDescription>Nothing will be sent until you resume.</DialogDescription></DialogHeader><Button>Pause</Button></DialogContent></Dialog>
          <Sheet><SheetTrigger asChild><Button variant="outline">Sheet</Button></SheetTrigger><SheetContent><SheetHeader><SheetTitle>Details</SheetTitle><SheetDescription>Slide-over panel.</SheetDescription></SheetHeader></SheetContent></Sheet>
          <DropdownMenu><DropdownMenuTrigger asChild><Button variant="outline">Dropdown</Button></DropdownMenuTrigger><DropdownMenuContent><DropdownMenuItem>Rename</DropdownMenuItem><DropdownMenuItem destructive>Delete</DropdownMenuItem></DropdownMenuContent></DropdownMenu>
          <Popover><PopoverTrigger asChild><Button variant="outline">Popover</Button></PopoverTrigger><PopoverContent>Small contextual content.</PopoverContent></Popover>
          <Tip label="A tooltip"><Button variant="outline">Tooltip</Button></Tip>
          <Button variant="outline" onClick={() => toast('Reply approved', { description: 'Sent from your WhatsApp number.' })}>Toast</Button>
          <Button variant="outline" onClick={() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))}><Search /> Command palette</Button>
        </div>
      </Section>
      <Section title="Loading and empty">
        <div className="grid gap-3 sm:grid-cols-2"><div className="space-y-2"><Skeleton className="h-5 w-40" /><Skeleton className="h-16" /></div>
          <EmptyState icon={Inbox} title="Nothing needs you right now" action={<Button size="sm"><Bot /> Add an agent</Button>}>When someone replies, it shows up here.</EmptyState></div>
      </Section>
      <Section title="Nimbus">
        <div className="flex items-end gap-6">{(['idle', 'happy', 'think', 'sleep'] as const).map((m) => <div key={m} className="text-center text-xs"><Nimbus width={88} mood={m} label={`Nimbus, ${m}`} />{m}</div>)}<div className="text-center text-xs"><Nimbus width={88} speaking label="Nimbus, speaking" />speaking</div></div>
      </Section>
      <Section title="Chat blocks (with plain-text fallbacks)">
        <RenderBlock type="lead_table" data={sampleBlocks.lead_table} />
        <RenderBlock type="plan_card" data={sampleBlocks.plan_card} />
        <RenderBlock type="setup_form" data={sampleBlocks.setup_form} />
        <ApprovalCard data={sampleBlocks.approval_card} onDecide={() => {}} />
        <ApprovalCard data={{ ...sampleBlocks.approval_card, approvalId: 'b' }} decision={{ decision: 'approve' }} onDecide={() => {}} />
        <RenderBlock type="test_run_preview" data={sampleBlocks.test_run_preview} />
        <RenderBlock type="chart" data={sampleBlocks.chart} />
        <RenderBlock type="call_transcript" data={sampleBlocks.call_transcript} />
        <RenderBlock type="notice" data={sampleBlocks.notice} />
      </Section>
    </div>
  );
}
const Section = ({ title, children }: { title: string; children: React.ReactNode }) => (<section><h3 className="mb-2 text-[13px] font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>{children}<Separator className="mt-6" /></section>);

const PERIODS: Period[] = ['morning', 'day', 'evening', 'night'];

export default function DesignPage() {
  return (
    <Page className="max-w-7xl">
      <PageHeader title="Design system" description="Tokens and shared components, light and dark side by side. Cloud palette: baby-blue sky, white tiles, soft slate at night." />
      <section className="mb-8"><h2 className="mb-2 text-sm font-semibold">Sky backgrounds by time of day</h2>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {(['light', 'dark'] as const).flatMap((m) => PERIODS.map((p) => (
            <div key={`${m}-${p}`} className={cn(m, 'relative isolate h-24 overflow-hidden rounded-lg border')}><SkyBackground period={p} className="-z-0" /><span className="absolute bottom-2 left-2 rounded bg-card px-1.5 py-0.5 text-xs font-medium text-foreground">{m} {p}</span></div>
          )))}
        </div>
        <p className="mt-1 text-xs text-sky-text">Gradient stops (light): {PERIODS.map((p) => `${p} ${appSkyLight[p].join(' ')}`).join(' | ')}. Dark: {PERIODS.map((p) => `${p} ${appSkyDark[p][0]}`).join(', ')}.</p>
      </section>
      <div className="grid gap-6 lg:grid-cols-2">
        {(['light', 'dark'] as const).map((mode) => (
          <div key={mode} className={cn(mode === 'dark' ? 'dark' : 'light', 'rounded-xl border bg-background p-4 text-foreground')} data-testid={`specimen-${mode}`}>
            <h2 className="mb-3 text-base font-semibold capitalize">{mode}</h2>
            <Swatches mode={mode} />
            <Separator className="my-6" />
            <Components />
          </div>))}
      </div>
    </Page>
  );
}
