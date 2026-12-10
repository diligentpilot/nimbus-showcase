import { useState } from 'react';
import { Info, TriangleAlert } from 'lucide-react';
import type { ApprovalCardBlock } from '@/api/chat-types';
import { RISK_LABEL } from '@/api/chat-blocks';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { useChatActions } from '../actions';
import { BlockShell, channelLabel, ChannelIcon, DonePill, Kicker } from './shared';

const STARTS = new Set(['start_agent', 'launch_agent', 'update_agent', 'resume_agent', 'merge_agents']);
/** Words for the buttons and the result of a start-like decision. */
const VERBS: Record<string, { ready: string; button: string; title: string; done: string; not: string }> = {
  update_agent: { ready: 'Ready to change', button: 'Approve the change', title: 'Change it now?', done: 'Changed', not: 'Not changed' },
  resume_agent: { ready: 'Ready to resume', button: 'Approve and resume', title: 'Resume it now?', done: 'Resumed', not: 'Not resumed' },
  merge_agents: { ready: 'Ready to merge', button: 'Approve and merge', title: 'Merge them now?', done: 'Merged', not: 'Not merged' },
};
const verbOf = (tool?: string) => (tool && VERBS[tool]) || { ready: 'Ready to start', button: 'Approve and start', title: 'Start it now?', done: 'Started', not: 'Not started' };

export interface ApprovalCardProps {
  data: ApprovalCardBlock;
  /** Set once the owner has decided. Undefined = pending. */
  decision?: { decision: 'approve' | 'deny' | 'skip'; editedBody?: string };
  onDecide: (decision: 'approve' | 'deny' | 'skip', editedBody?: string) => void;
}

/**
 * The inline "needs you" card: one item in plain words with exactly Approve / Edit / Skip (Skip means "ask me later", never lost).
 * Pure view. Wired as the `request_approval` tool UI in the thread (assistant-ui round trip) and from tests and /design.
 */
export function ApprovalCard(props: ApprovalCardProps) {
  return props.data.kind === 'tool' ? <ToolApprovalCard {...props} /> : <MessageApprovalCard {...props} />;
}

/** A refusal or failure, in plain words, on the card itself. */
function CardError({ text }: { text?: string }) {
  return text ? <p role="alert" className="flex items-start gap-1.5 rounded-lg bg-danger-soft px-2.5 py-1.5 text-[13px] text-danger-soft-foreground"><TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />{text}</p> : null;
}

/** Tool variant: something Nimbus wants to do, in one sentence, how far it reaches, and Approve / Not now (ask me later) / Decline. No edit: nothing here is editable. Two have their own wording. */
function ToolApprovalCard({ data, decision, onDecide }: ApprovalCardProps) {
  const { sendText } = useChatActions();
  const status = decision ? (decision.decision === 'deny' ? 'denied' : decision.decision === 'skip' ? 'skipped' : 'approved') : data.status;
  const risk = data.risk ? RISK_LABEL[data.risk] : undefined;
  const starts = !!data.tool && STARTS.has(data.tool);
  const own = data.tool === 'mark_test_contact'; // "Is Prakhar your own or a test number?" with Yes / No
  const asks = data.tool === 'confirm_existing_contact' || own; // a question with a Yes and a No
  if (status !== 'pending') {
    const vb = verbOf(data.tool);
    const label = starts ? (status === 'approved' ? vb.done : vb.not) : own ? (status === 'approved' ? 'Test contact' : 'Normal contact') : asks ? (status === 'approved' ? 'Existing contact' : 'Cold contact') : status === 'denied' ? 'Declined' : status === 'skipped' ? 'Not now. I will ask again later' : 'Approved';
    return (
      <BlockShell label={data.title} className="bg-transparent shadow-none">
        <div className="space-y-1.5 px-3.5 py-3">
          <DonePill live={false} tone={status === 'approved' ? 'success' : 'info'}>{label}</DonePill>
          <p className="pl-1 text-[13px] text-muted-foreground" data-testid="decision-outcome">{starts && status === 'approved' && decision?.editedBody ? decision.editedBody : data.title}</p>
        </div>
      </BlockShell>
    );
  }
  const locked = !!data.busy || !!data.closed;
  const primary = starts ? verbOf(data.tool).button : own ? 'Yes, my own or a test number' : asks ? 'Yes, they are an existing contact' : 'Approve';
  return (
    <BlockShell label={data.title}>
      <div className="space-y-2 p-3.5">
        <Kicker pip progress={data.progress}>{starts ? verbOf(data.tool).ready : 'Needs you'}</Kicker>
        <h4 className="text-[15px] font-semibold leading-snug">{starts ? verbOf(data.tool).title : data.title}</h4>
        {starts ? <p className="text-xs text-muted-foreground">{data.tool === 'update_agent' ? 'This changes the agent you already have. It does not create a new one.' : 'It starts working right away and contacts people on the plan above. Your sending rules still apply, and you can pause it any time.'}</p>
          : own ? <p className="text-xs text-muted-foreground">Only say yes for your own number or a number you use for testing. Opt-outs and contact hours still apply. You can also just reply yes or no.</p>
          : asks ? <p className="text-xs text-muted-foreground">If they do not know you yet, WhatsApp and calls stay off for them. You can also just reply yes or no.</p>
          : risk && <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><Info aria-hidden className="size-3.5 shrink-0" />{risk}</p>}
        <CardError text={data.error} />
        {data.closed ? <p className="text-xs text-muted-foreground">This one cannot be decided here any more.</p> : (
          <div className="flex flex-wrap items-center gap-2 pt-1.5">
            <Button size="sm" className="rounded-xl" disabled={locked} onClick={() => onDecide('approve')}>{data.busy ? 'Working...' : primary}</Button>
            {starts ? <Button size="sm" variant="outline" className="rounded-xl" disabled={locked} onClick={() => { onDecide('deny'); sendText('I want to change the plan before it starts.'); }}>Edit plan</Button>
              : asks ? <Button size="sm" variant="outline" className="rounded-xl" disabled={locked} onClick={() => onDecide('deny')}>{own ? 'No, it is a real contact' : 'No, it is a cold contact'}</Button>
              : (<>
                <Button size="sm" variant="outline" className="rounded-xl" disabled={locked} onClick={() => onDecide('skip')}>Not now</Button>
                <Button size="sm" variant="ghost" className="rounded-xl text-muted-foreground" disabled={locked} onClick={() => onDecide('deny')}>Decline</Button>
              </>)}
          </div>
        )}
      </div>
    </BlockShell>
  );
}

function MessageApprovalCard({ data, decision, onDecide }: ApprovalCardProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(data.body);
  const status = decision ? (decision.decision === 'deny' ? 'denied' : decision.decision === 'skip' ? 'skipped' : decision.editedBody && decision.editedBody !== data.body ? 'edited_approved' : 'approved') : data.status;
  const body = decision?.editedBody ?? data.body;
  const pending = status === 'pending';
  const meta = <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><ChannelIcon channel={data.channel} /> {channelLabel(data.channel)} to {data.recipient}{data.subject ? `, subject: ${data.subject}` : ''}</p>;
  if (!pending) {
    const label = status === 'denied' ? 'Dropped' : status === 'skipped' ? 'Skipped. I will ask again later' : status === 'edited_approved' ? 'Approved with your edit' : 'Approved';
    return (
      <BlockShell label={data.title} className="bg-transparent shadow-none">
        <div className="space-y-1.5 px-3.5 py-3">
          <DonePill live={false} tone={status === 'skipped' || status === 'denied' ? 'info' : 'success'}>{label}</DonePill>
          {status !== 'skipped' && <p className="whitespace-pre-wrap pl-1 text-[13px] text-muted-foreground">{body}</p>}
        </div>
      </BlockShell>
    );
  }
  return (
    <BlockShell label={data.title}>
      <div className="space-y-2 p-3.5">
        <Kicker pip progress={data.progress}>Needs you</Kicker>
        <h4 className="text-[15px] font-semibold leading-snug">{data.title}</h4>
        {meta}
        {editing ? (
          <div className="space-y-2">
            <Textarea aria-label="Message text" value={draft} onChange={(e) => setDraft(e.target.value)} rows={5} className="text-[14px]" />
            <div className="flex gap-2">
              <Button size="sm" onClick={() => { setEditing(false); onDecide('approve', draft); }}>Approve edited message</Button>
              <Button size="sm" variant="ghost" onClick={() => { setEditing(false); setDraft(data.body); }}>Cancel</Button>
            </div>
          </div>
        ) : (
          <div className="whitespace-pre-wrap rounded-xl border bg-card px-3 py-2.5 text-[14px] leading-normal">{body}</div>
        )}
        {data.why && <p className="flex items-start gap-1.5 text-xs text-muted-foreground"><Info aria-hidden className="mt-0.5 size-3.5 shrink-0" /> Why this reply: {data.why}</p>}
        <CardError text={data.error} />
        {!editing && !data.closed && (
          <div className="flex flex-wrap items-center gap-2 pt-1.5">
            <Button size="sm" className="rounded-xl" disabled={!!data.busy} onClick={() => onDecide('approve')}>Approve</Button>
            <Button size="sm" variant="outline" className="rounded-xl" disabled={!!data.busy} onClick={() => setEditing(true)}>Edit</Button>
            <Button size="sm" variant="ghost" className="rounded-xl text-muted-foreground" disabled={!!data.busy} onClick={() => onDecide('skip')}>Skip</Button>
          </div>
        )}
      </div>
    </BlockShell>
  );
}
