import { useState } from 'react';
import { ExternalLink, RefreshCw, Search } from 'lucide-react';
import {
  useApplyEnrichment, useContactEnrichment, useContactTimeline, useContactTranscript, useEnrichContact, useSetHandler, useSetTestContact, useThreads,
} from '@/api/hooks';
import type { Confidence, ResolvedFieldFacts } from '@/api/types';
import { useSession } from '@/features/auth/session';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/sonner';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Pill } from '@/features/agents/parts';
import { formatDate, formatTime, initials, timeAgo } from '@/lib/format';
import { CONFIDENCE_LABEL, CONFIDENCE_TONE, fieldLabel, formatFactValue, safeHttpUrl, sourceHostname } from './enrichment-utils';
import { CHANNEL_NAME, STATUS_LABEL, STATUS_TONE, type PersonRow } from './logic';
import './people.css';

/** Right-side drawer: contact details, owner with Take over / Hand back, timeline, and the conversation transcript. */
export default function ContactDrawer({ row, open, onClose }: { row?: PersonRow; open: boolean; onClose: () => void }) {
  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="pl-dr sm:max-w-[500px]" hideClose={false}>{row && <Body row={row} />}</SheetContent>
    </Sheet>
  );
}

function Body({ row }: { row: PersonRow }) {
  const c = row.contact;
  const timeline = useContactTimeline(c.id);
  const transcript = useContactTranscript(c.id);
  const enrichment = useContactEnrichment(c.id);
  const enrich = useEnrichContact();
  const apply = useApplyEnrichment();
  const threads = useThreads('all');
  const setHandler = useSetHandler();
  const [showAll, setShowAll] = useState(false);
  const setTest = useSetTestContact();
  const session = useSession();
  const [test, setTest_] = useState(!!c.testContact);
  const canChange = session.data?.role !== 'viewer'; // owner, admin and member (the server checks again)
  const flipTest = (on: boolean) => { setTest_(on); setTest.mutate({ id: c.id, on }, { onSuccess: (r) => toast(on ? `${c.name.split(' ')[0]} is now a test contact.${r.retried ? ' A held message goes out now.' : ''}` : 'The normal sending rules apply again.'), onError: () => { setTest_(!on); toast('That could not be changed. Your role may not allow it.'); } }); };
  const runLookup = () => {
    enrich.mutate(c.id, {
      onSuccess: (res) => {
        if (res.result.status === 'completed') {
          toast(res.result.factsFound ? `Found ${res.result.factsFound} business ${res.result.factsFound === 1 ? 'detail' : 'details'}.` : 'Lookup finished. No new business details were found.');
        } else {
          toast(res.result.reason ?? 'Could not run business lookup.');
        }
      },
      onError: (err) => toast(err instanceof Error ? err.message : 'Business lookup failed. Try again.'),
    });
  };
  const applyFact = (field: 'business_email' | 'business_phone', value: string) => {
    apply.mutate(
      { leadId: c.id, field, value },
      {
        onSuccess: () => toast(field === 'business_email' ? 'Email updated.' : 'Phone updated.'),
        onError: (err) => toast(err instanceof Error ? err.message : 'Could not update contact details.'),
      },
    );
  };
  const thread = threads.data?.find((t) => t.contactId === c.id);
  const msgs = transcript.data ?? [];
  const shownMsgs = showAll ? msgs : msgs.slice(-3);
  const facts = enrichment.data?.facts ?? [];
  return (
    <>
      <header className="pl-dr-hd">
        <span className="pl-avatar" aria-hidden>{initials(c.name)}</span>
        <div style={{ flex: 1, minWidth: 0 }}><SheetTitle>{c.name}</SheetTitle><SheetDescription>{c.company} · {c.city}</SheetDescription></div>
        <Pill tone={STATUS_TONE[c.status]} dot>{STATUS_LABEL[c.status]}</Pill>
      </header>
      <div className="pl-dr-body">
        <section className="pl-sec" aria-label="Contact">
          <h3>Contact</h3>
          {[['Phone', c.phone], ['Email', c.email], ['Preferred channel', CHANNEL_NAME[row.channel]], ['Source', c.source], ['Added', formatDate(c.addedAt)], ['Score', String(row.score)]].map(([k, v]) => <div className="ag-kv" key={k}><span>{k}</span><b style={{ fontVariantNumeric: 'normal' }}>{v}</b></div>)}
        </section>
        <section className="pl-sec" aria-label="What we found">
          <div className="pl-wf-hd">
            <h3>What we found</h3>
            {canChange && (
              <button type="button" className="ag-btn sm" disabled={enrich.isPending} onClick={runLookup}>
                {facts.length ? <RefreshCw size={12} aria-hidden /> : <Search size={12} aria-hidden />}
                {enrich.isPending ? 'Looking up...' : facts.length ? 'Refresh' : 'Find business info'}
              </button>
            )}
          </div>
          {enrichment.isLoading ? (
            <Skeleton className="h-16 w-full" />
          ) : enrichment.isError ? (
            <div className="pl-wf-empty">
              <p className="ag-muted" style={{ fontSize: 13, margin: 0 }}>Could not load business details.</p>
              <button type="button" className="ag-btn sm" onClick={() => void enrichment.refetch()}>Try again</button>
            </div>
          ) : !facts.length ? (
            <p className="ag-muted" style={{ fontSize: 13, margin: 0 }}>No business details found yet. Click &ldquo;Find business info&rdquo; to look up public details.</p>
          ) : (
            <div className="pl-wf-list">
              {facts.map((f) => (
                <FactRow
                  key={f.field}
                  fact={f}
                  currentEmail={c.email}
                  currentPhone={c.phone}
                  canChange={canChange}
                  applying={apply.isPending}
                  onApply={applyFact}
                />
              ))}
            </div>
          )}
        </section>
        {canChange && (
          <section className="pl-sec" aria-label="Test contact">
            <h3>Test contact</h3>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <span id="pl-test" style={{ fontSize: 13 }}><b style={{ fontWeight: 600 }}>Test contact: my own number</b><small className="ag-muted" style={{ display: 'block', fontSize: 12 }}>Messages to a number you use for testing can be sent as often as you like. Opt-outs and contact hours still apply.</small></span>
              <Switch aria-labelledby="pl-test" checked={test} disabled={setTest.isPending} onCheckedChange={flipTest} />
            </div>
          </section>
        )}
        <section className="pl-sec" aria-label="Owner">
          <h3>Owner</h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 13 }}>{row.ownerIsYou ? 'You are handling this person.' : row.contact.agentName ? `${row.contact.agentName} is handling this person.` : 'No agent is working on this person yet.'}</span>
            {thread && <button type="button" className={`ag-btn sm${row.ownerIsYou ? '' : ' p'}`} disabled={setHandler.isPending} onClick={() => setHandler.mutate({ id: thread.id, handler: row.ownerIsYou ? 'ai' : 'owner' })} style={{ marginLeft: 'auto' }}>{row.ownerIsYou ? 'Hand back' : 'Take over'}</button>}
          </div>
        </section>
        <section className="pl-sec" aria-label="Timeline">
          <h3>Timeline</h3>
          {timeline.isLoading ? <Skeleton className="h-16 w-full" /> : !timeline.data?.length ? <p className="ag-muted" style={{ fontSize: 13 }}>Nothing has happened yet.</p> : (
            <ol className="pl-tl">{timeline.data.map((e) => <li key={e.id}><span>{e.text}</span><time dateTime={e.at} title={`${formatDate(e.at)}, ${formatTime(e.at)}`}>{timeAgo(e.at)}</time></li>)}</ol>
          )}
        </section>
        <section className="pl-sec" aria-label="Conversation">
          <h3>Conversation</h3>
          {transcript.isLoading ? <Skeleton className="h-16 w-full" /> : !msgs.length ? <p className="ag-muted" style={{ fontSize: 13 }}>No messages yet.</p> : (
            <>
              <div className="pl-tr">
                {shownMsgs.map((m) => (
                  <div key={m.id} className={`pl-m${m.direction === 'out' ? ' out' : ''}`}>
                    {m.text}
                    {m.call && <div className="pl-call">{m.call.lines.map((l, i) => <div key={i}><b>{l.who === 'agent' ? 'Agent' : c.name.split(' ')[0]}:</b> {l.text}</div>)}</div>}
                    <small>{m.by === 'contact' ? c.name.split(' ')[0] : m.by === 'owner' ? 'You' : 'Agent'} · {CHANNEL_NAME[m.channel]} · {formatTime(m.at)}</small>
                  </div>
                ))}
              </div>
              {msgs.length > 3 && <button type="button" className="ag-btn sm" style={{ marginTop: 10 }} aria-expanded={showAll} onClick={() => setShowAll((s) => !s)}>{showAll ? 'Show fewer messages' : `Show all ${msgs.length} messages`}</button>}
            </>
          )}
        </section>
      </div>
    </>
  );
}

function FactMeta({
  value,
  confidence,
  sourceUrl,
  field,
  currentEmail,
  currentPhone,
  canChange,
  applying,
  onApply,
  tag,
}: {
  value: unknown;
  confidence: Confidence;
  sourceUrl: string;
  field: string;
  currentEmail: string;
  currentPhone: string;
  canChange: boolean;
  applying: boolean;
  onApply: (field: 'business_email' | 'business_phone', value: string) => void;
  tag?: string;
}) {
  const text = formatFactValue(value);
  const safeUrl = safeHttpUrl(sourceUrl);
  const isEmail = field === 'business_email';
  const isPhone = field === 'business_phone';
  const phoneDigits = text.replace(/\D/g, '');
  const alreadyUsed = isEmail
    ? text.trim().toLowerCase() === currentEmail.trim().toLowerCase()
    : isPhone
      ? !!phoneDigits && phoneDigits === currentPhone.replace(/\D/g, '')
      : false;

  return (
    <div className="pl-wf-item">
      {tag && <span className="pl-wf-tag">{tag}</span>}
      <div className="pl-wf-val">{text || 'Not listed'}</div>
      <div className="pl-wf-meta">
        <Pill tone={CONFIDENCE_TONE[confidence]}>{CONFIDENCE_LABEL[confidence]}</Pill>
        {safeUrl && (
          <a href={safeUrl} target="_blank" rel="noopener noreferrer" className="pl-wf-src">
            {sourceHostname(safeUrl)}
            <ExternalLink size={11} aria-hidden />
          </a>
        )}
        {canChange && (isEmail || isPhone) && !!text && (
          <button
            type="button"
            className="ag-btn sm"
            disabled={applying || alreadyUsed}
            onClick={() => onApply(isEmail ? 'business_email' : 'business_phone', text)}
          >
            {alreadyUsed ? 'In use' : isEmail ? 'Use this email' : 'Use this phone'}
          </button>
        )}
      </div>
    </div>
  );
}

function FactRow({
  fact,
  currentEmail,
  currentPhone,
  canChange,
  applying,
  onApply,
}: {
  fact: ResolvedFieldFacts;
  currentEmail: string;
  currentPhone: string;
  canChange: boolean;
  applying: boolean;
  onApply: (field: 'business_email' | 'business_phone', value: string) => void;
}) {
  return (
    <div className="pl-wf-card" data-testid={`fact-${fact.field}`}>
      <div className="pl-wf-lbl">
        <span>{fieldLabel(fact.field)}</span>
        {fact.hasConflict && <Pill tone="warn">Sources disagree</Pill>}
      </div>
      {fact.hasConflict && fact.alternatives.length > 0 ? (
        <div className="pl-wf-cmp" data-testid={`conflict-${fact.field}`}>
          <FactMeta
            tag="Primary"
            value={fact.primary.value}
            confidence={fact.primary.confidence}
            sourceUrl={fact.primary.sourceUrl}
            field={fact.field}
            currentEmail={currentEmail}
            currentPhone={currentPhone}
            canChange={canChange}
            applying={applying}
            onApply={onApply}
          />
          {fact.alternatives.map((alt, idx) => (
            <FactMeta
              key={`${alt.sourceUrl}_${idx}`}
              tag="Other source"
              value={alt.value}
              confidence={alt.confidence}
              sourceUrl={alt.sourceUrl}
              field={fact.field}
              currentEmail={currentEmail}
              currentPhone={currentPhone}
              canChange={canChange}
              applying={applying}
              onApply={onApply}
            />
          ))}
        </div>
      ) : (
        <FactMeta
          value={fact.primary.value}
          confidence={fact.primary.confidence}
          sourceUrl={fact.primary.sourceUrl}
          field={fact.field}
          currentEmail={currentEmail}
          currentPhone={currentPhone}
          canChange={canChange}
          applying={applying}
          onApply={onApply}
        />
      )}
    </div>
  );
}
