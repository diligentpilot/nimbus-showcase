import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Info, Inbox as InboxIcon } from 'lucide-react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useContacts, useReply, useSetHandler, useThread, useThreads } from '@/api/hooks';
import type { ChannelKind, InboxThread } from '@/api/types';
import { EmptyState } from '@/components/shell/EmptyState';
import { ErrorState } from '@/components/shell/ErrorState';
import { Page, PageHeader } from '@/components/shell/PageHeader';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/sonner';
import { Pill } from '@/features/agents/parts';
import { STATUS_LABEL, STATUS_TONE, scoreOf } from '@/features/people/logic';
import { formatTime, initials, timeAgo } from '@/lib/format';
import { useMediaQuery } from '@/lib/use-media';
import { CHANNEL_LABEL, FILTERS, canSend, countFor, draftFor, filterThreads, ownerLabel, paneFor, type InboxFilter, replyNote } from './logic';
import '@/features/agents/agents.css';
import '@/features/people/people.css';
import './inbox.css';

const channelName = (c: ChannelKind) => (c === 'email' ? 'Email' : c === 'call' ? 'Voice calls' : c === 'instagram' ? 'Instagram' : c === 'facebook' ? 'Facebook' : 'WhatsApp');

// Owner: features/inbox. Three floating panes: conversations, thread with take over / hand back, contact context.
export default function InboxPage() {
  const { threadId } = useParams();
  const nav = useNavigate();
  const all = useThreads('all');
  const thread = useThread(threadId);
  const contacts = useContacts();
  const setHandler = useSetHandler();
  const reply = useReply();
  const wide = useMediaQuery('(min-width: 861px)');
  const [filter, setFilter] = useState<InboxFilter>('all');
  const [channel, setChannel] = useState<ChannelKind | 'all'>('all');
  const [query, setQuery] = useState('');
  const [info, setInfo] = useState(false);
  const [text, setText] = useState('');
  const list = all.data ?? [];
  const shown = useMemo(() => filterThreads(list, filter, query, channel), [list, filter, query, channel]);
  const t = thread.data ?? undefined;
  const contact = contacts.data?.find((c) => c.id === t?.contactId);

  // On a wide screen open the first conversation straight away; a phone starts at the list.
  useEffect(() => { if (wide && !threadId && list.length) nav(`/inbox/${list[0]!.id}`, { replace: true }); }, [wide, threadId, list, nav]);
  useEffect(() => { setText(''); setInfo(false); }, [threadId]);

  const open = (id: string) => nav(`/inbox/${id}`);
  const takeOver = (th: InboxThread) => setHandler.mutate({ id: th.id, handler: 'owner' }, { onSuccess: () => toast(`You took over from ${th.agentName ?? 'the agent'}. The agent is paused on this conversation.`) });
  const handBack = (th: InboxThread) => setHandler.mutate({ id: th.id, handler: 'ai' }, { onSuccess: () => toast(`Handed back to ${th.agentName ?? 'the agent'}. It will carry on from here.`) });
  const send = (th: InboxThread) => {
    if (!canSend(th, text)) return;
    reply.mutate({ id: th.id, text: text.trim() }, { onSuccess: (r) => {
      setText('');
      if (r.notSent) { const w = channelName(th.channel); toast(`Not sent: ${w} isn't connected.`, { action: { label: `Connect ${w}`, onClick: () => nav(`/integrations?open=${th.channel === 'call' ? 'voice' : th.channel}`) } }); }
      else toast(`Reply to ${th.contactName.split(' ')[0]} sent.`);
    } });
  };
  const toggleHandler = (th: InboxThread) => (th.handler === 'owner' ? handBack(th) : takeOver(th));

  return (
    <Page>
      <PageHeader title="Inbox" description="WhatsApp, email and voice calls in one place. Take over any conversation to reply yourself." />
      <div className="ib" data-pane={paneFor(threadId, info)}>
        <section className="tile ib-listp" aria-label="Conversations">
          <div className="ib-filters" role="group" aria-label="Filter conversations">
            {FILTERS.map((f) => <button key={f.id} type="button" className="ag-chip" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>{f.label}<span className="c">{countFor(list, f.id)}</span></button>)}
          </div>
          <div className="ib-search">
            <input className="ag-in" placeholder="Search conversations" aria-label="Search conversations" value={query} onChange={(e) => setQuery(e.target.value)} />
            <select className="ag-in" aria-label="Channel" value={channel} onChange={(e) => setChannel(e.target.value as ChannelKind | 'all')}>
              <option value="all">All channels</option><option value="whatsapp">WhatsApp</option><option value="email">Email</option><option value="call">Voice</option><option value="instagram">Instagram</option><option value="facebook">Facebook</option>
            </select>
          </div>
          {all.isError ? <div className="ib-empty"><ErrorState title="Conversations could not load" onRetry={() => void all.refetch()} retrying={all.isRefetching} className="border-0 shadow-none" /></div>
            : all.isLoading ? <div style={{ padding: 12 }}><Skeleton className="h-14 w-full" /><Skeleton className="mt-2 h-14 w-full" /><Skeleton className="mt-2 h-14 w-full" /></div>
            : !list.length ? <div className="ib-empty"><EmptyState icon={InboxIcon} title="No replies yet" action={<Link className="ag-btn p" to="/?ask=agent">Create your first agent with Nimbus</Link>}>Replies show up here once an agent is running and people write back.</EmptyState></div>
            : !shown.length ? <div className="ib-empty"><p className="ag-muted" style={{ fontSize: 13 }}>No conversations match.</p></div>
            : (
              <ul className="ib-list">
                {shown.map((c) => (
                  <li key={c.id}>
                    <button type="button" className={`ib-row${c.unread ? ' unread' : ''}`} aria-current={c.id === threadId} aria-label={`${c.contactName}, ${CHANNEL_LABEL[c.channel]}`} onClick={() => open(c.id)}>
                      <span className="top"><b>{c.contactName}</b><time dateTime={c.lastMessageAt}>{timeAgo(c.lastMessageAt)}</time></span>
                      <span className="pv">{c.preview}</span>
                      <span className="tags"><Pill>{CHANNEL_LABEL[c.channel]}</Pill>{c.needsOwner && <Pill tone="warn">Needs you</Pill>}{c.handler === 'owner' && <span className="pl-you">You</span>}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
        </section>

        <section className="tile ib-thread" aria-label="Conversation">
          {!threadId ? <div className="ib-empty"><EmptyState title="Pick a conversation">Choose one on the left to read it, or take over from the agent.</EmptyState></div>
            : thread.isLoading ? <div style={{ padding: 16 }}><Skeleton className="h-40 w-full" /></div>
            : !t ? <div className="ib-empty"><EmptyState title="That conversation is gone" action={<Link className="ag-btn p" to="/inbox">Back to inbox</Link>}>It may have been removed.</EmptyState></div>
            : (
              <>
                <div className="ib-hd">
                  <Link to="/inbox" className="ag-btn sm ib-back" aria-label="Back to conversations"><ArrowLeft size={14} aria-hidden /> Back</Link>
                  <div style={{ minWidth: 0 }}><b>{t.contactName}</b><div className="sub">{t.company} · {CHANNEL_LABEL[t.channel]}</div></div>
                  <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 }}>
                    {t.handler === 'owner' ? <span className="pl-you">Owner: You</span> : <Pill tone="info">Owner: {ownerLabel(t)}</Pill>}
                    <button type="button" className="ag-btn sm ib-info" aria-label="Contact details" onClick={() => setInfo(true)}><Info size={14} aria-hidden /></button>
                  </span>
                </div>
                <div className="ib-msgs" role="log" aria-label="Messages">
                  {t.messages.map((m) => (
                    <div key={m.id} className={`ib-m${m.by === 'owner' ? ' me' : m.direction === 'out' ? ' out' : ''}`}>
                      {m.text}
                      {!!m.pills?.length && <div className="ib-pills" aria-label="Buttons sent with this message">{m.pills.map((x) => <span key={x}>{x}</span>)}</div>}
                      {m.notSent && <div className="ib-notsent" role="status">Not sent: {channelName(m.channel)} isn't connected. <Link to={`/integrations?open=${m.channel === 'call' ? 'voice' : m.channel}`}>Connect {channelName(m.channel)}</Link></div>}
                      {m.call && <div className="ib-call"><b>{m.call.outcome}</b>{m.call.lines.map((l, i) => <div key={i}>{l.who === 'agent' ? 'Agent' : t.contactName.split(' ')[0]}: {l.text}</div>)}</div>}
                      <small>{m.by === 'owner' ? 'You' : m.by === 'agent' ? t.agentName ?? 'Agent' : t.contactName.split(' ')[0]} · {formatTime(m.at)}</small>
                    </div>
                  ))}
                </div>
                <div className="ib-cmp">
                  {t.handler !== 'owner' && (
                    <div className="ib-banner"><span>{ownerLabel(t)} is handling this. Take over to reply yourself.</span><button type="button" className="ag-btn sm p" disabled={setHandler.isPending} onClick={() => takeOver(t)}>Take over</button></div>
                  )}
                  {t.handler === 'owner' && (
                    <div className="ib-banner" style={{ background: 'var(--info-soft)', color: 'var(--info-soft-foreground)' }}><span>You are handling this. {t.agentName ?? 'The agent'} is paused here.</span><button type="button" className="ag-btn sm" disabled={setHandler.isPending} onClick={() => handBack(t)}>Hand back</button></div>
                  )}
                  {t.handler === 'owner' && replyNote(t) && <div className="ib-notsent">{replyNote(t)}</div>}
                  <form className="ib-send" onSubmit={(e) => { e.preventDefault(); send(t); }}>
                    <textarea className="ag-in" rows={1} aria-label="Reply" placeholder={t.handler === 'owner' ? 'Write a reply...' : 'Replying is off while the agent owns this'} disabled={t.handler !== 'owner'} value={text} onChange={(e) => setText(e.target.value)} />
                    <button type="submit" className="ag-btn p" disabled={!canSend(t, text) || reply.isPending}>Send</button>
                  </form>
                  <div style={{ marginTop: 8 }}><button type="button" className="ag-chip" style={{ height: 28, fontSize: 12 }} disabled={t.handler !== 'owner'} onClick={() => setText(draftFor(t))}>Ask Nimbus for a draft</button></div>
                </div>
              </>
            )}
        </section>

        <section className="tile ib-ctxp ib-ctx" aria-label="Contact details">
          {t ? (
            <>
              <button type="button" className="ag-btn sm ib-back" style={{ marginBottom: 12 }} onClick={() => setInfo(false)}><ArrowLeft size={14} aria-hidden /> Back to conversation</button>
              <div className="who"><span className="pl-avatar" aria-hidden>{initials(t.contactName)}</span><b>{t.contactName}</b><span className="ag-muted" style={{ fontSize: 13 }}>{t.company}</span></div>
              {[['Phone', contact?.phone ?? 'Not shared'], ['Status', contact ? STATUS_LABEL[contact.status] : 'Unknown'], ['Channel', CHANNEL_LABEL[t.channel]], ['Owner', ownerLabel(t)], ['Score', contact ? String(scoreOf(contact)) : 'Not scored']].map(([k, v]) => <div className="ag-kv" key={k}><span>{k}</span><b>{k === 'Status' && contact ? <Pill tone={STATUS_TONE[contact.status]} dot>{v}</Pill> : v}</b></div>)}
              <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
                <button type="button" className={`ag-btn${t.handler === 'owner' ? '' : ' p'}`} style={{ flex: 1 }} disabled={setHandler.isPending} onClick={() => toggleHandler(t)}>{t.handler === 'owner' ? 'Hand back' : 'Take over'}</button>
                <Link className="ag-btn" to={`/people?open=${t.contactId}`}>Open contact</Link>
              </div>
            </>
          ) : <div className="ib-empty"><p className="ag-muted" style={{ fontSize: 13 }}>Details appear here when you pick a conversation.</p></div>}
        </section>
      </div>
    </Page>
  );
}
