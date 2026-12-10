// Pure helpers for the operator UI. No DOM access here, so they can be unit-tested in Node.
// Every string that reaches the screen is either a literal from this file or untrusted data that the
// caller puts into the page with textContent. Nothing in this file builds HTML.

export const CONSENT_HELP = {
  inbound: {
    label: 'They contacted us first',
    help: 'A website form, an enquiry or a message they sent you. Email, WhatsApp and calls are all allowed.',
  },
  existing_contact: {
    label: 'Existing customers or contacts',
    help: 'People who already know you and have dealt with you before. WhatsApp is allowed.',
  },
  cold: {
    label: 'Cold list (never heard from us)',
    help: 'A bought or scraped list. WhatsApp is switched off for these people to protect your number from bans. Only email and calls are used.',
  },
};

const STATUS = { NEW: 'New', ACTIVE: 'In progress', BOOKED: 'Meeting booked', DNC: 'Do not contact', COMPLETED: 'Finished' };
export const statusLabel = (s) => STATUS[s] || String(s ?? '');
const CHANNEL = { email: 'Email', whatsapp: 'WhatsApp', voice: 'Phone call' };
export const channelLabel = (c) => CHANNEL[c] || (c ? String(c) : '');

export function pct(a, b) {
  return b ? `${Math.round((a / b) * 1000) / 10}%` : '-';
}

/** Only http(s) URLs may become links. Anything else (javascript:, data:, relative) returns null. */
export function safeHttpUrl(u) {
  if (typeof u !== 'string' || u.length > 2000) return null;
  try {
    const x = new URL(u.trim());
    return x.protocol === 'http:' || x.protocol === 'https:' ? x.href : null;
  } catch {
    return null;
  }
}

/** Seconds to a short human phrase: "42 s", "3.5 min", "2.1 h". */
export function formatDuration(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return '-';
  const n = Number(sec);
  if (n < 90) return `${Math.round(n)} s`;
  if (n < 5400) return `${Math.round((n / 60) * 10) / 10} min`;
  return `${Math.round((n / 3600) * 10) / 10} h`;
}

/** One line for a stored qualification (untrusted text: callers use textContent). */
export function qualificationLine(q) {
  if (!q || typeof q !== 'object') return '';
  return [q.interestLevel && `interest: ${asText(q.interestLevel)}`, q.budget && `budget: ${asText(q.budget)}`, q.timeline && `timeline: ${asText(q.timeline)}`, q.summary && asText(q.summary)]
    .filter(Boolean).join('; ');
}

export function formatWhen(iso, tz) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: tz || undefined, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
  } catch {
    return d.toLocaleString();
  }
}

const asText = (v) => (typeof v === 'string' ? v : v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
const list = (v) => (Array.isArray(v) ? v.map(asText).filter(Boolean) : []);

/** Normalise a research brief (untrusted, shape may vary) into plain strings and validated links. */
export function researchView(p) {
  p = p && typeof p === 'object' ? p : {};
  if (p.brief && typeof p.brief === 'object') p = p.brief; // the engine logs { brief }
  return {
    summary: asText(p.companySummary),
    whatTheyDo: asText(p.whatTheyDo),
    signals: (Array.isArray(p.recentSignals) ? p.recentSignals : []).map((s) => ({
      text: asText(s && typeof s === 'object' ? s.text : s),
      url: safeHttpUrl(s && typeof s === 'object' ? s.sourceUrl : null),
    })).filter((s) => s.text),
    pains: list(p.likelyPainPoints),
    hooks: list(p.personalizationHooks),
    avoid: list(p.doNotMention),
    confidence: asText(p.confidence),
    sources: (Array.isArray(p.sources) ? p.sources : []).map((s) => ({
      title: asText(s && s.title) || asText(s && s.url),
      url: safeHttpUrl(s && s.url),
    })).filter((s) => s.url),
    researchedAt: asText(p.researchedAt),
  };
}

const HANDOFF_RESOLVED = { resume: 'You handed this back to the automation', booked: 'You marked the meeting as booked', closed: 'You closed this lead as not interested', dnc: 'You marked this lead do-not-contact' };

function actionSummary(a) {
  if (!a || typeof a !== 'object') return '';
  switch (a.type) {
    case 'send_message': return `send ${channelLabel(a.channel)}: ${asText(a.intent)}`;
    case 'place_call': return `phone call: ${asText(a.objective)}`;
    case 'schedule_wake': return `check back later (${asText(a.reason)})`;
    case 'mark_dnc': return `mark do-not-contact (${asText(a.reason)})`;
    case 'complete': return `finish (${asText(a.reason)})`;
    case 'escalate': return `ask a human: ${asText(a.note)}`;
    default: return asText(a.type);
  }
}

/**
 * Turn one raw event into something a person can read.
 * Returns { tone, title, text?, extra? }. `text` and `extra` may be untrusted: callers must use textContent.
 * tone: in | out | note | warn | good | research
 */
export function describeEvent(ev, dryRun) {
  const p = (ev && ev.payload) || {};
  const ch = channelLabel(ev.channel);
  // Recorded by a test-mode adapter: the event says so, or (older events) the channel is in test mode right now.
  const rec = (ev.kind === 'message_sent' || ev.kind === 'call_placed') && (p.dryRun === true || !!(dryRun && dryRun[ev.channel]));
  switch (ev.kind) {
    case 'lead_created': return { tone: 'note', title: 'Added to your list' };
    case 'message_sent': return { tone: 'out', title: rec ? `Recorded (test mode): ${ch || 'message'}, nothing was sent` : `We sent a ${ch || 'message'}`, text: asText(p.body), extra: p.subject ? `Subject: ${asText(p.subject)}` : '' };
    case 'message_received': return { tone: 'in', title: `They replied${ch ? ' on ' + ch : ''}`, text: asText(p.text) };
    case 'call_placed': return { tone: 'out', title: rec ? 'Recorded (test mode): call, nobody was called' : 'We called them', text: p.objective ? `Goal of the call: ${asText(p.objective)}` : '' };
    case 'call_ended': {
      const mins = p.durationSec ? ` (${Math.max(1, Math.round(Number(p.durationSec) / 60))} min)` : '';
      return { tone: 'in', title: p.answered ? `Call answered${mins}` : 'Call not answered', text: asText(p.transcript), transcript: true, extra: p.qualification ? `What they told us: ${qualificationLine(p.qualification)}` : '' };
    }
    case 'decision': {
      if (p.completed) return { tone: 'note', title: 'Finished with this lead', text: asText(p.completed) };
      if (p.escalate) return { tone: 'warn', title: 'Needs a human', text: asText(p.escalate) };
      if (p.rejectedByHuman) return { tone: 'note', title: 'You rejected a draft' };
      const acts = (Array.isArray(p.actions) ? p.actions : []).map(actionSummary).filter(Boolean).join('; ');
      return { tone: 'note', title: 'The agent decided what to do next', text: asText(p.rationale), extra: acts ? `Plan: ${acts}` : '' };
    }
    case 'policy_block': return { tone: 'warn', title: `Held back by the safety rules${ch ? ' (' + ch + ')' : ''}`, text: asText(p.reason) };
    case 'approval_pending': return { tone: 'note', title: 'Draft waiting for your approval' };
    case 'dnc': return { tone: 'warn', title: 'Marked do-not-contact', text: asText(p.reason) };
    case 'booked': return { tone: 'good', title: 'Meeting booked', text: p.startsAt ? `Starts ${asText(p.startsAt)}` : '', extra: p.source ? `Source: ${asText(p.source)}` : '' };
    case 'handoff': {
      if (p.action === 'inbound') return { tone: 'warn', title: 'They wrote again while waiting on you', text: asText(p.text) };
      if (p.action === 'resolved') return { tone: p.resolution === 'booked' ? 'good' : 'note', title: HANDOFF_RESOLVED[p.resolution] || 'Handoff resolved', text: p.note ? `Your note: ${asText(p.note)}` : '' };
      return { tone: 'warn', title: 'Waiting on you', text: [asText(p.reason), asText(p.summary)].filter(Boolean).join('. ') };
    }
    case 'wake': return { tone: 'quiet', title: `Looked at this lead again${p.trigger ? ' (' + asText(p.trigger) + ')' : ''}` };
    case 'error': return { tone: 'warn', title: `Something went wrong${ch ? ' (' + ch + ')' : ''}`, text: asText(p.error || p.where) };
    case 'note': return { tone: 'note', title: 'Note', text: asText(p.text) };
    case 'research': return { tone: 'research', title: (p.brief || p.companySummary) ? 'Background research' : 'Background research (nothing found)', research: researchView(p) };
    default: return { tone: 'quiet', title: asText(ev.kind), text: Object.keys(p).length ? JSON.stringify(p).slice(0, 300) : '' };
  }
}

/** Channels in test mode (from the status endpoint's dryRun flags), e.g. ['Email', 'Phone call']. */
export function dryRunChannels(dryRun) {
  return ['email', 'whatsapp', 'voice'].filter((c) => dryRun && dryRun[c]).map(channelLabel);
}

/** Text of the persistent test-mode banner, or '' when every channel is live. */
export function testModeText(dryRun) {
  const l = dryRunChannels(dryRun);
  return l.length ? `Test mode: ${l.join(', ')} ${l.length === 1 ? 'is' : 'are'} not connected, so messages and calls are only recorded, never sent.` : '';
}

/** What did the latest event tell us after an approval was clicked? Used for the "did it go out?" message. */
export function outcomeAfterApprove(events, sinceId, dryRun) {
  const fresh = (events || []).filter((e) => e.id > sinceId);
  for (let i = fresh.length - 1; i >= 0; i--) {
    const e = fresh[i];
    const rec = (e.kind === 'message_sent' || e.kind === 'call_placed') && ((e.payload && e.payload.dryRun === true) || !!(dryRun && dryRun[e.channel]));
    if (rec) return { ok: false, text: `Recorded only: ${channelLabel(e.channel)} is in test mode, nothing was sent.` };
    if (e.kind === 'message_sent') return { ok: true, text: 'Sent.' };
    if (e.kind === 'call_placed') return { ok: true, text: 'Call placed.' };
    if (e.kind === 'policy_block') return { ok: false, text: `Approved, but not sent right now: ${asText(e.payload && e.payload.reason)}. The system will try again when allowed.` };
    if (e.kind === 'error') return { ok: false, text: `Approved, but sending failed: ${asText(e.payload && e.payload.error)}. It will be retried.` };
  }
  return { ok: true, text: 'Approved.' };
}

/** One line of a handoff card's conversation (all text is untrusted: callers use textContent). Returns { who, title, text, tone }. */
export function describeConversationItem(it, dryRun) {
  const ch = channelLabel(it.channel);
  const rec = it.dryRun === true || !!(dryRun && it.channel && dryRun[it.channel] && (it.kind === 'message_sent' || it.kind === 'call_placed'));
  switch (it.kind) {
    case 'message_received': return { who: 'Them', tone: 'in', title: `They wrote${ch ? ' on ' + ch : ''}`, text: asText(it.text) };
    case 'message_sent': return { who: it.by === 'human' ? 'You' : 'Us', tone: 'out', title: `${it.by === 'human' ? 'You' : 'The agent'} ${rec ? 'recorded (test mode)' : 'sent'} ${ch || 'a message'}`, text: asText(it.text), extra: it.subject ? `Subject: ${asText(it.subject)}` : '' };
    case 'call_placed': return { who: 'Us', tone: 'out', title: rec ? 'Call recorded (test mode)' : 'We called them', text: asText(it.text) };
    case 'call_ended': return { who: 'Them', tone: 'in', title: it.answered ? 'Call answered' : 'Call not answered', text: asText(it.text) };
    case 'booked': return { who: 'System', tone: 'good', title: 'Meeting booked', text: '' };
    case 'dnc': return { who: 'System', tone: 'warn', title: 'Marked do-not-contact', text: asText(it.text) };
    default: return { who: 'System', tone: 'quiet', title: it.action === 'resolved' ? 'Handoff resolved' : it.action === 'inbound' ? 'They wrote again' : 'Waiting on you', text: asText(it.text) };
  }
}

/** What happened after "Write a reply" was sent? `r` is the POST /admin/leads/:id/reply answer. */
export function replyOutcome(r, channel, dryRun) {
  const rec = !!(r && r.recorded) || !!(dryRun && dryRun[channel]);
  if (rec) return { ok: false, text: `Recorded only: ${channelLabel(channel)} is in test mode, nothing was sent.` };
  return { ok: true, text: 'Sent.' + (r && r.conversational ? ' It went out as a quick reply to their message.' : '') };
}

// =====================================================================================
// View helpers for the four-screen UI (Today, Conversations, Leads, Setup) and Details.
// Still pure: strings in, strings out. Text that came from outsiders is passed through untouched
// (never escaped, never turned into HTML) because callers put it on screen with textContent.
// =====================================================================================

export const CONSENT_CHOICES = [
  { value: 'existing_contact', label: "They're existing customers or contacts", help: 'People who already know you. We can use email, WhatsApp and calls.' },
  { value: 'inbound', label: 'They contacted us first', help: 'A form, an enquiry or a message they sent you. Everything is allowed.' },
  { value: 'cold', label: "It's a cold list", help: "WhatsApp stays off to protect your number. We use email and calls only." },
];

const CHIP = {
  needs_you: { label: 'Needs you', tone: 'danger' },
  you: { label: "You're replying", tone: 'accent' },
  waiting_ok: { label: 'Waiting for OK', tone: 'outline' },
  ai: { label: 'AI replying', tone: 'accent-soft' },
  new: { label: 'New', tone: 'neutral' },
  booked: { label: 'Booked', tone: 'good' },
  stopped: { label: 'Stopped', tone: 'muted' },
};
/** { label, tone } for a conversation status key. `label` from the server wins (it knows "Closed" from "Stopped"). */
export function statusChipView(key, label) {
  const c = CHIP[key] || { label: String(key ?? ''), tone: 'neutral' };
  return { label: label || c.label, tone: c.tone };
}

export const STATUS_FILTERS = [['all', 'All'], ['needs_you', 'Needs you'], ['waiting_ok', 'Waiting for OK'], ['booked', 'Booked'], ['stopped', 'Stopped']];
export const CHANNEL_FILTERS = [['all', 'All'], ['whatsapp', 'WhatsApp'], ['email', 'Email'], ['voice', 'Calls']];
export const channelWord = (c) => ({ whatsapp: 'WhatsApp', email: 'Email', voice: 'Call' }[c] || '');

function parts(iso, tz) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  try {
    const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz || undefined, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true });
    const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
    return { d, y: +p.year, m: +p.month, day: +p.day, time: `${p.hour}:${p.minute} ${String(p.dayPeriod || '').toLowerCase()}`.trim() };
  } catch {
    return { d, y: d.getFullYear(), m: d.getMonth() + 1, day: d.getDate(), time: d.toLocaleTimeString() };
  }
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayNumber = (p) => Math.floor(Date.UTC(p.y, p.m - 1, p.day) / 86400000);

/** "9:41 am" today, "Yesterday 4:05 pm", "12 Nov, 4:05 pm" otherwise. `now` is injectable for tests. */
export function timeLabel(iso, tz, now) {
  const p = parts(iso, tz);
  if (!p) return '';
  const n = parts((now || new Date()).toISOString(), tz);
  const diff = n ? dayNumber(n) - dayNumber(p) : 99;
  if (diff === 0) return p.time;
  if (diff === 1) return `Yesterday ${p.time}`;
  return `${p.day} ${MONTHS[p.m - 1]}, ${p.time}`;
}

/** "Wed 12 Nov" style day heading for the timeline. */
export function dayLabel(iso, tz, now) {
  const p = parts(iso, tz);
  if (!p) return '';
  const n = parts((now || new Date()).toISOString(), tz);
  const diff = n ? dayNumber(n) - dayNumber(p) : 99;
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return `${p.day} ${MONTHS[p.m - 1]}${n && p.y !== n.y ? ' ' + p.y : ''}`;
}

/** Short age for the list: "now", "5m", "3h", "2d", "3w". */
export function shortAge(iso, now) {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, ((now || new Date()).getTime() - t) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
  return `${Math.floor(s / (7 * 86400))}w`;
}

/** Channel chips never hide system moments (lead arrived, held back, handed over, booked). */
export function filterTimeline(items, channel) {
  const all = Array.isArray(items) ? items : [];
  if (!channel || channel === 'all') return all;
  return all.filter((it) => it.type === 'system' || it.channel === channel);
}

/** Who wrote it, in words: "AI", "You" or the lead's name (as given by the server). */
export const authorLabel = (it) => (it.author === 'ai' ? 'AI' : it.author === 'human' ? 'You' : asText(it.label));

export function recordedNote(it) {
  if (!it || !it.dryRun) return '';
  if (it.type === 'call') return 'Recorded, nobody was called (test mode)';
  if (it.type === 'draft') return 'Test mode: approving records it, nothing is sent';
  return 'Recorded, not sent (test mode)';
}

const oneLine = (s) => asText(s).replace(/\s+/g, ' ').trim();

/**
 * One timeline item as plain view data. kind: system | bubble | email | call | draft.
 * `text`, `subject`, `transcript[].text`, `outcome` etc. may be untrusted: callers must use textContent.
 */
export function timelineItemView(it, tz, now) {
  const when = timeLabel(it.at, tz, now);
  const base = { id: asText(it.id), when, channel: it.channel || null, author: authorLabel(it), recorded: recordedNote(it) };
  switch (it.type) {
    case 'system': return { ...base, kind: 'system', tone: it.tone || 'info', text: asText(it.text) };
    case 'email': {
      const text = asText(it.text);
      const short = oneLine(text).slice(0, 240);
      return { ...base, kind: 'email', side: it.direction === 'in' ? 'left' : 'right', subject: asText(it.subject) || '(no subject)', text, preview: short, expandable: text.length > 240 || text.includes('\n') };
    }
    case 'call': {
      const out = it.direction === 'out';
      let status;
      if (it.status === 'placed') status = it.dryRun ? 'Recorded, nobody was called' : 'Calling, no result yet';
      else status = it.answered ? 'Answered' : 'Not answered';
      const q = it.qualification || null;
      return {
        ...base, kind: 'call', title: out ? 'AI called them' : 'They called', status, duration: it.durationSec ? formatDuration(it.durationSec) : '',
        objective: asText(it.objective), outcome: asText(it.outcome),
        details: q ? [['Interest', q.interest], ['Budget', q.budget], ['Timeline', q.timeline]].filter(([, v]) => v).map(([k, v]) => [k, asText(v)]) : [],
        transcript: (Array.isArray(it.transcript) ? it.transcript : []).map((l) => ({ who: l.who === 'ai' ? 'AI' : 'Them', ai: l.who === 'ai', text: asText(l.text) })),
        hasTranscript: Array.isArray(it.transcript) && it.transcript.length > 0,
      };
    }
    case 'draft': return { ...base, kind: 'draft', approvalId: it.approvalId, subject: asText(it.subject), text: asText(it.text), canEdit: it.canEdit === true, isCall: it.kind === 'call', draftChannel: it.channel };
    default: return { ...base, kind: 'bubble', side: it.direction === 'in' ? 'left' : 'right', text: asText(it.text), quick: it.quickReply === true };
  }
}

/**
 * Reply box state from the conversation's `channels`. Unusable channels stay visible with the reason, so the person knows why.
 * Returns { options: [{channel,label,disabled,reason,note}], selected, reasons: [string] , paused }.
 */
export function replyChoices(channels, opts = {}) {
  const list = (Array.isArray(channels) ? channels : []).map((c) => ({
    channel: c.channel, label: asText(c.label) || channelWord(c.channel), disabled: !c.usable || !!opts.paused,
    reason: c.usable ? '' : asText(c.reason), note: asText(c.note), testMode: !!c.testMode,
  }));
  const usable = list.filter((o) => !o.disabled);
  const want = opts.preferred && usable.find((o) => o.channel === opts.preferred);
  const selected = want ? want.channel : usable[0] ? usable[0].channel : null;
  return {
    options: list, selected, paused: !!opts.paused,
    reasons: list.filter((o) => o.reason).map((o) => `${o.label}: ${o.reason.replace(/\.$/, '')}`),
  };
}

/** After Approve: what really happened, from the refreshed timeline (items with eid greater than `sinceEid`). */
export function approveOutcome(items, sinceEid) {
  const fresh = (Array.isArray(items) ? items : []).filter((it) => it.eid != null && it.eid > sinceEid);
  for (let i = fresh.length - 1; i >= 0; i--) {
    const it = fresh[i];
    if (it.type === 'system' && it.tone === 'warn') return { ok: false, text: asText(it.text) };
    if (it.type === 'system' && it.tone === 'error') return { ok: false, text: asText(it.text) };
    if (it.direction === 'out' && (it.type === 'message' || it.type === 'email' || it.type === 'call')) {
      if (it.dryRun) return { ok: false, text: it.type === 'call' ? 'Recorded in test mode. Nobody was called.' : 'Recorded in test mode. Nothing was sent.' };
      return { ok: true, text: it.type === 'call' ? 'Call placed.' : 'Sent.' };
    }
  }
  return { ok: true, text: 'Approved.' };
}

export const needsBadgeLabel = (n) => (n > 0 ? `${n} ${n === 1 ? 'thing needs' : 'things need'} you` : 'Nothing needs you');

export function pauseText(paused) {
  return paused ? { state: 'Outreach is paused', button: 'Resume outreach' } : { state: 'Outreach is running', button: 'Pause outreach' };
}

/** The empty-state line on Today: what happens next. */
export function nextUpText(nextAt, paused, tz) {
  if (paused) return 'Outreach is paused, so nothing goes out until you resume it.';
  if (!nextAt) return 'Nothing is scheduled right now.';
  return `The next check on a lead is ${timeLabel(nextAt, tz).toLowerCase()}.`;
}

export function needsYouRow(r) {
  const summary = asText(r.summary) || asText(r.reason) || 'Needs a person';
  return { id: asText(r.leadId), name: asText(r.name), company: asText(r.company), summary, since: asText(r.since), tookOver: !!r.tookOver, channel: r.lastChannel || null };
}

export const setupProgressText = (p) => (p ? `${p.done} of ${p.total} ready to go live` : '');

/** Full webhook URL: the configured public address when there is one, else the address this page was opened on. */
export function webhookUrl(publicUrl, origin, path) {
  const base = (publicUrl || origin || '').replace(/\/+$/, '');
  return base + path;
}

/** One-line summary of what an import did, in plain words. */
export function importSummaryText(s) {
  if (!s) return '';
  const skipped = Array.isArray(s.skipped) ? s.skipped.length : 0;
  if (!s.imported) return skipped ? `Nobody was added. ${skipped} ${skipped === 1 ? 'row was' : 'rows were'} skipped.` : 'Nobody was added.';
  return `${s.imported} ${s.imported === 1 ? 'person' : 'people'} added${skipped ? `, ${skipped} skipped` : ''}.`;
}

export const leadStatusWord = (s) => ({ NEW: 'New', ACTIVE: 'AI is following up', BOOKED: 'Meeting booked', DNC: 'Asked us to stop', COMPLETED: 'Closed' }[s] || asText(s));

// ---------------------------------------------------------------------------------------------------------------------
// Contact card: the meeting and what the call learned. Every string below can come from outside: callers use textContent.
// ---------------------------------------------------------------------------------------------------------------------

/** "Thu 20 Nov, 4:00 pm IST" in the configured timezone. Empty string for a bad date. */
export function meetingLabel(iso, tz) {
  const d = new Date(iso);
  if (!iso || isNaN(d.getTime())) return '';
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-IN', { timeZone: tz || undefined, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short' })
      .formatToParts(d).map((x) => [x.type, x.value]));
    return `${p.weekday} ${p.day} ${p.month}, ${p.hour}:${p.minute} ${String(p.dayPeriod || '').toLowerCase()} ${p.timeZoneName || ''}`.replace(/\s+/g, ' ').trim();
  } catch {
    return d.toISOString();
  }
}

/** "20 Nov" for the small chip in the conversation list. */
export function meetingDay(iso, tz) {
  const p = parts(iso, tz);
  return p ? `${p.day} ${MONTHS[p.m - 1]}` : '';
}

/** Short timezone name ("IST") for labels. */
export function tzShort(tz) {
  try { return new Intl.DateTimeFormat('en-IN', { timeZone: tz || undefined, timeZoneName: 'short' }).formatToParts(new Date()).find((x) => x.type === 'timeZoneName')?.value || ''; } catch { return ''; }
}

/** How the meeting came about, in plain words. */
export function meetingSource(source) {
  const s = asText(source).toLowerCase();
  if (s === 'voice') return 'agreed on the call';
  if (s === 'human') return 'marked by you';
  if (s === 'calcom') return 'booked via Cal.com';
  if (s === 'whatsapp') return 'agreed on WhatsApp';
  if (s === 'email') return 'agreed by email';
  return '';
}

/** View data for the Meeting line, or null when there is no meeting. */
export function meetingView(m, tz) {
  if (!m || typeof m !== 'object') return null;
  const when = m.startsAt ? meetingLabel(m.startsAt, tz) : '';
  return {
    when, hasTime: !!when, inPast: !!when && m.inPast === true, status: when && m.inPast === true ? 'was scheduled' : '',
    source: meetingSource(m.source), editLabel: when ? 'Edit' : 'Set time',
    text: when ? `Meeting: ${when}` : 'Meeting booked, time not set',
  };
}

const KNOWN_LABELS = [
  ['Territory', ['territory', 'city territory', 'city', 'area', 'location']],
  ['Works with', ['works with', 'working with', 'currently works with', 'companies', 'company']],
  ['Drug licence', ['drug licence', 'drug license', 'licence', 'license', 'dl']],
  ['GST', ['gst']],
  ['Experience', ['experience', 'years of experience']],
  ['Network', ['network']],
  ['Best time to call', ['best time to call', 'best time', 'call time', 'best time to contact']],
  ['Language', ['language', 'languages']],
];
const titleWord = (w) => (w === w.toUpperCase() && w.length <= 4 ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
const upFirst = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

export function learnedLabel(key) {
  const norm = asText(key).toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  for (const [label, names] of KNOWN_LABELS) if (names.includes(norm)) return label;
  return norm ? norm.split(' ').map(titleWord).join(' ') : '';
}

/**
 * Turn "City/territory: Indore, MP; works with: 2 PCD companies; GST: yes" into labelled rows. A piece without a "key:" belongs
 * to the row before it ("Indore; MP"); text before the first key, or a summary with no keys at all, comes back as `plain`.
 * Caps: 1500 characters read, 14 rows, 300 characters a value. Never throws.
 */
export function parseLearnedSummary(text) {
  const raw = asText(text).slice(0, 1500);
  const rows = [];
  const loose = [];
  for (const piece of raw.split(/[;\n]/)) {
    const s = piece.replace(/\s+/g, ' ').trim();
    if (!s) continue;
    const m = /^([A-Za-z][A-Za-z /&'().-]{0,38}?)\s*:\s*(.*)$/.exec(s);
    const key = m ? m[1].trim() : '';
    if (m && key.split(' ').length <= 5) {
      if (!m[2].trim()) continue; // "GST:" with nothing after it
      if (rows.length < 14) rows.push({ label: learnedLabel(key), value: upFirst(m[2].trim().slice(0, 300)) });
    } else if (rows.length) {
      const last = rows[rows.length - 1];
      last.value = `${last.value}; ${s}`.slice(0, 300);
    } else {
      loose.push(s);
    }
  }
  const plain = (rows.length ? loose.join('; ') : raw.replace(/\s+/g, ' ').trim()).slice(0, 600);
  return { rows, plain };
}

const INTEREST = { high: { label: 'High', tone: 'good' }, medium: { label: 'Medium', tone: 'accent-soft' }, low: { label: 'Low', tone: 'muted' }, none: { label: 'None', tone: 'muted' } };

/** View data for "What we learned", or null when there is nothing. */
export function learnedView(l, tz) {
  if (!l || typeof l !== 'object') return null;
  const parsed = parseLearnedSummary(l.summary);
  const rows = parsed.rows.slice();
  const budget = asText(l.budget).slice(0, 200);
  const timeline = asText(l.timeline).slice(0, 200);
  if (budget) rows.push({ label: 'Budget', value: upFirst(budget) });
  if (timeline) rows.push({ label: 'Timeline', value: upFirst(timeline) });
  const interest = INTEREST[asText(l.interestLevel).toLowerCase()] || null;
  const notes = asText(l.notes).replace(/\s+/g, ' ').trim().slice(0, 500);
  const view = { interest, rows, plain: parsed.plain, notes, when: l.updatedAt ? timeLabel(l.updatedAt, tz) : '' };
  return view.interest || rows.length || view.plain || notes ? view : null;
}

/** One row of "Meetings coming up" on Today. */
export function meetingRow(m, tz) {
  return { id: asText(m && m.leadId), name: asText(m && m.name), company: asText(m && m.company), when: meetingLabel(m && m.startsAt, tz), source: meetingSource(m && m.source) };
}

/** A datetime-local value ("2026-11-20T16:00") for an instant, as wall-clock time in tz. */
export function toLocalInput(iso, tz) {
  const d = new Date(iso);
  if (!iso || isNaN(d.getTime())) return '';
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz || undefined, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(d).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
  } catch { return ''; }
}

/** The instant (ISO string) for a datetime-local value typed as wall-clock time in tz. Empty string when it is not a date. */
export function fromLocalInput(value, tz) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(asText(value));
  if (!m) return '';
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  if (isNaN(guess)) return '';
  try {
    const off = (utc) => {
      const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(utc)).map((x) => [x.type, x.value]));
      return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - utc;
    };
    let t = guess - off(guess);
    t = guess - off(t);
    return new Date(t).toISOString();
  } catch {
    const d = new Date(guess);
    return isNaN(d.getTime()) ? '' : d.toISOString();
  }
}
