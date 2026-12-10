// Conversations: one chronological thread per person across WhatsApp, email and calls.
// SECURITY: replies, subjects, transcripts and research text come from outsiders. Everything is inserted with textContent / text nodes.
import { api, jsonBody, state, refreshStatus } from './core.js';
import { h, mount, icon, chip, chanIcon, dialog, confirmDialog, empty, errBox, loading, toast } from './dom.js';
import {
  statusChipView, STATUS_FILTERS, CHANNEL_FILTERS, filterTimeline, timelineItemView, replyChoices, approveOutcome, replyOutcome,
  shortAge, dayLabel, researchView, timeLabel, meetingView, meetingDay, learnedView, toLocalInput, fromLocalInput, tzShort,
} from './lib.js';

const cs = { status: 'all', q: '', rows: [], total: 0, counts: {}, channel: 'all', loadedFor: null };
const PAGE = 40;
const cardOpen = new Map(); // person -> whether their contact card is open (kept across the 20 second refresh)

/** The Conversations screen. `leadId` is the open person (or null), `query` carries ?status= from Today. */
export async function conversationsPage(content, { leadId, query }, every) {
  if (query && query.get('status')) cs.status = query.get('status');
  const listBox = h('div', { class: 'clist-rows' });
  const more = h('div', { class: 'more' });
  const statusRow = h('div', { class: 'chips scroll', role: 'group', 'aria-label': 'Show conversations' });
  let timer;
  const search = h('input', {
    type: 'search', id: 'cq', placeholder: 'Search people', 'aria-label': 'Search by name, company, phone or email', value: cs.q, autocomplete: 'off',
    oninput: () => { clearTimeout(timer); timer = setTimeout(() => { cs.q = search.value.trim(); loadList(true); }, 250); },
  });
  const listPane = h('section', { class: 'clist', 'aria-label': 'People' },
    h('div', { class: 'clist-head' }, h('h1', { id: 'page-title', tabindex: '-1' }, 'Conversations'), search, statusRow),
    listBox, more);
  const threadHost = h('section', { class: 'cthread', 'aria-label': 'Conversation' });
  const wrap = h('div', { class: 'convo' + (leadId ? ' has-thread' : '') }, listPane, threadHost);
  mount(content, wrap);
  content.classList.add('fill');

  function drawFilters() {
    mount(statusRow, STATUS_FILTERS.map(([v, label]) => {
      const n = cs.counts[v];
      return h('button', {
        class: 'fchip', type: 'button', 'aria-pressed': cs.status === v ? 'true' : 'false',
        onclick: () => { cs.status = v; loadList(true); },
      }, label, v !== 'all' && n ? h('span', { class: 'n' }, String(n)) : null);
    }));
  }

  function drawRows() {
    if (!cs.rows.length) {
      mount(listBox, cs.q || cs.status !== 'all'
        ? empty('Nobody matches', 'Try a different search or filter.')
        : empty('No conversations yet', 'Add leads and their conversations show up here.', h('a', { class: 'btn', href: '#/leads' }, 'Add leads')));
      mount(more);
      return;
    }
    mount(listBox, h('ul', { class: 'rows', role: 'list' }, cs.rows.map((r) => {
      const chipV = statusChipView(r.status, r.statusLabel);
      return h('li', {}, h('a', { class: 'crow', href: '#/conversations/' + encodeURIComponent(r.leadId), 'aria-current': r.leadId === leadId ? 'true' : null },
        h('span', { class: 'crow-icon' }, r.lastChannel ? chanIcon(r.lastChannel, 16) : icon('conversations', 16)),
        h('span', { class: 'crow-main' },
          h('span', { class: 'crow-top' }, h('b', { class: 'crow-name' }, r.name), r.company ? h('span', { class: 'crow-co muted' }, r.company) : null, r.lastAt ? h('time', { class: 'crow-age muted', datetime: r.lastAt }, shortAge(r.lastAt)) : null),
          h('span', { class: 'crow-prev muted' }, r.preview),
          h('span', { class: 'crow-chips' }, chip(chipV), r.meetingAt ? h('span', { class: 'chip accent-soft', title: 'Meeting' }, `Meeting ${meetingDay(r.meetingAt, state.tz)}`) : null, r.drafts && r.status !== 'waiting_ok' ? h('span', { class: 'chip outline' }, `${r.drafts} draft${r.drafts === 1 ? '' : 's'}`) : null))));
    })));
    mount(more, cs.rows.length < cs.total ? h('button', { class: 'btn', type: 'button', onclick: () => loadList(false) }, `Show more (${cs.total - cs.rows.length} left)`) : null);
  }

  async function loadList(reset) {
    if (reset) { cs.rows = []; cs.total = 0; }
    const qs = new URLSearchParams({ limit: String(PAGE), offset: String(cs.rows.length) });
    if (cs.status !== 'all') qs.set('status', cs.status);
    if (cs.q) qs.set('q', cs.q);
    if (reset && !cs.rows.length) mount(listBox, loading('Loading conversations...'));
    try {
      const d = await api('/admin/conversations?' + qs);
      cs.rows = reset ? d.conversations : cs.rows.concat(d.conversations);
      cs.total = d.total;
      cs.counts = d.counts || {};
      drawFilters();
      drawRows();
    } catch (e) { if (e.status !== 401) mount(listBox, errBox(e)); }
  }

  // Quietly refresh the top of the list (no scroll jump, keeps "Show more" pages).
  async function refreshList() {
    const qs = new URLSearchParams({ limit: String(Math.max(PAGE, cs.rows.length)), offset: '0' });
    if (cs.status !== 'all') qs.set('status', cs.status);
    if (cs.q) qs.set('q', cs.q);
    try {
      const d = await api('/admin/conversations?' + qs);
      cs.rows = d.conversations; cs.total = d.total; cs.counts = d.counts || {};
      drawFilters(); drawRows();
    } catch { /* keep what is shown */ }
  }

  const thread = leadId ? makeThread(threadHost, leadId, { onChange: refreshList }) : null;
  if (!leadId) mount(threadHost, h('div', { class: 'thread-empty' }, empty('Pick a conversation', 'Choose someone on the left to see everything we have said to each other.')));
  drawFilters();
  await Promise.all([loadList(true), thread ? thread.load(true) : null]);
  every(20000, () => { refreshList(); if (thread) thread.load(false); });
}

// =====================================================================================
// One person's thread
// =====================================================================================
function makeThread(host, leadId, { onChange }) {
  let data = null;
  const head = h('header', { class: 'thead' });
  const banner = h('div', { class: 'tbanner-host' });
  const brief = h('div', {});
  const contact = h('div', { class: 'contact-host' });
  const filters = h('div', { class: 'chips', role: 'group', 'aria-label': 'Show messages from' });
  const tl = h('ol', { class: 'timeline', 'aria-label': 'Conversation' });
  const scroller = h('div', { class: 'tscroll' }, brief, filters, tl);
  const flash = h('div', { class: 'flash', 'aria-live': 'polite' });
  const composerHost = h('div', { class: 'composer-host' });
  mount(host, head, banner, contact, scroller, flash, composerHost);
  let composer = null;
  let flashTimer;
  const say = (text, ok) => {
    clearTimeout(flashTimer);
    const cls = ok ? 'ok' : /test mode/i.test(text || '') ? 'info' : 'error';
    mount(flash, text ? h('div', { class: 'msg ' + cls, role: cls === 'error' ? 'alert' : 'status' }, text) : null);
    if (text) flashTimer = setTimeout(() => mount(flash), 9000);
  };

  const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
  const editing = () => !!tl.querySelector('.draft.editing') || !!tl.querySelector('textarea:focus, input:focus');

  async function load(first) {
    if (!first && editing()) return;
    let d;
    try { d = await api('/admin/conversations/' + encodeURIComponent(leadId)); }
    catch (e) {
      if (e.status === 401) return;
      if (first) mount(host, h('div', { class: 'thread-empty' }, e.status === 404 ? empty('We can\'t find that person', 'They may have been removed.', h('a', { class: 'btn', href: '#/conversations' }, 'Back to conversations')) : errBox(e)));
      return;
    }
    const stick = first || nearBottom();
    data = d;
    state.paused = !!d.paused;
    drawHead(); drawBanner(); drawContact(); drawBrief(); drawFilters(); drawTimeline();
    if (!composer) { composer = makeComposer(); mount(composerHost, composer.el); } else composer.update();
    if (stick) requestAnimationFrame(() => { scroller.scrollTop = scroller.scrollHeight; });
    if (first) document.title = `${d.lead.name} - Conversations - Outreach`;
  }

  async function refreshAll(msg, ok) {
    await load(true);
    onChange();
    refreshStatus();
    if (msg) say(msg, ok);
  }

  // ---------- header ----------
  function drawHead() {
    const l = data.lead;
    const open = data.handoff;
    const canSwitch = data.status !== 'stopped' && data.status !== 'booked';
    const sw = canSwitch ? h('button', {
      class: 'btn switch' + (open ? ' on' : ''), type: 'button', role: 'switch', 'aria-checked': open ? 'true' : 'false',
      onclick: () => (open ? handBack() : takeOver()),
    }, h('span', { class: 'knob', 'aria-hidden': 'true' }), open ? 'Hand back to AI' : 'Take over') : null;
    mount(head,
      h('a', { class: 'back', href: '#/conversations' }, icon('back', 16), 'All conversations'),
      h('div', { class: 'thead-top' },
        h('div', { class: 'thead-name' }, h('h2', {}, l.name), chip(statusChipView(data.status, data.statusLabel))),
        h('div', { class: 'thead-actions' }, sw, quietMenu())),
      h('p', { class: 'thead-meta muted' }, [l.company, l.phone, l.email].filter(Boolean).join('  ·  ') || 'No contact details'),
      h('p', { class: 'thead-meta muted small' }, `From ${l.source}${l.cameAt ? ', ' + timeLabel(l.cameAt, state.tz) : ''}`));
  }

  function quietMenu() {
    const l = data.lead;
    const items = [];
    if (l.status !== 'DNC' && l.status !== 'BOOKED') items.push(['Mark meeting booked', () => bookMeeting()]);
    if (l.status !== 'DNC' && l.status !== 'COMPLETED' && l.status !== 'BOOKED') items.push(['Close as not interested', () => closeLead()]);
    if (l.status !== 'DNC') items.push(['Mark do-not-contact', () => markDnc(), true]);
    if (!items.length) return null;
    const menu = h('details', { class: 'menu' },
      h('summary', { class: 'btn icon-btn', 'aria-label': 'More actions' }, icon('more', 18)),
      h('div', { class: 'menu-list', role: 'menu' }, items.map(([label, fn, danger]) => h('button', {
        class: 'menu-item' + (danger ? ' danger' : ''), type: 'button', role: 'menuitem', onclick: () => { menu.open = false; fn(); },
      }, label))));
    menu.addEventListener('keydown', (e) => { if (e.key === 'Escape') { menu.open = false; menu.querySelector('summary').focus(); } });
    const away = (e) => { if (!menu.isConnected) document.removeEventListener('click', away); else if (menu.open && !menu.contains(e.target)) menu.open = false; };
    document.addEventListener('click', away);
    return menu;
  }

  // ---------- handoff banner ----------
  function drawBanner() {
    const hd = data.handoff;
    const bits = [];
    if (hd && !hd.tookOver) {
      bits.push(h('div', { class: 'tbanner needs', role: 'status' },
        h('div', { class: 'tb-text' }, h('b', {}, 'Why this needs you'), h('p', {}, hd.reason || 'Needs a person'), hd.summary ? h('p', { class: 'muted pre' }, hd.summary) : null),
        h('div', { class: 'tb-actions' }, h('button', { class: 'btn', type: 'button', onclick: () => bookMeeting() }, 'Book meeting'))));
    } else if (hd) {
      bits.push(h('div', { class: 'tbanner you', role: 'status' }, h('div', { class: 'tb-text' }, h('b', {}, "You're replying"), h('p', { class: 'muted' }, "The AI won't send anything to them until you hand this back."))));
    }
    if (data.dryRun && (data.dryRun.email || data.dryRun.whatsapp || data.dryRun.voice) && data.timeline.some((i) => i.dryRun)) {
      bits.push(h('div', { class: 'tbanner quiet small muted' }, 'Some messages here were recorded in test mode and never sent. They are marked.'));
    }
    mount(banner, bits);
  }

  // ---------- contact card: the meeting and what the call learned ----------
  function drawContact() {
    const m = meetingView(data.meeting, state.tz);
    const lv = learnedView(data.learned, state.tz);
    if (!m && !lv) { mount(contact); return; }
    const row = (k, v) => h('div', { class: 'cc-row' }, h('dt', {}, k), h('dd', {}, v));
    const meetingBlock = m ? h('div', { class: 'cc-meeting' },
      h('dl', { class: 'cc-rows' },
        row('Meeting', m.hasTime
          ? [h('b', {}, m.when), m.status ? h('span', { class: 'muted' }, ` (${m.status})`) : null, m.source ? h('div', { class: 'small muted' }, m.source[0].toUpperCase() + m.source.slice(1)) : null]
          : [h('span', { class: 'muted' }, 'Booked, time not set'), m.source ? h('div', { class: 'small muted' }, m.source[0].toUpperCase() + m.source.slice(1)) : null])),
      h('button', { class: 'btn cc-edit', type: 'button', onclick: () => editMeeting(), 'aria-label': m.hasTime ? 'Edit meeting time' : 'Set meeting time' }, m.editLabel)) : null;
    const learnedBlock = lv ? h('div', { class: 'cc-learned' },
      h('h3', {}, 'What we learned'),
      h('dl', { class: 'cc-rows' },
        lv.interest ? row('Interest', h('span', { class: `chip ${lv.interest.tone}` }, lv.interest.label)) : null,
        lv.rows.map((r) => row(r.label, r.value))),
      lv.plain ? h('p', { class: 'cc-plain' }, lv.plain) : null,
      lv.notes ? h('p', { class: 'cc-notes' }, lv.notes) : null,
      lv.when ? h('p', { class: 'small muted cc-src' }, `From the call, ${lv.when}`) : null) : null;
    // Open by default; on a phone it starts folded (the summary still shows the meeting and interest) so the messages keep their room.
    const phone = typeof matchMedia === 'function' && matchMedia('(max-width: 760px)').matches;
    const open = cardOpen.has(leadId) ? cardOpen.get(leadId) : !phone;
    const glance = h('span', { class: 'cc-glance muted small' }, m && m.hasTime ? `Meeting ${m.when}` : m ? 'Meeting booked' : '', lv && lv.interest ? h('span', { class: `chip ${lv.interest.tone}` }, lv.interest.label) : null);
    const card = h('details', { class: 'contact' }, h('summary', {}, h('span', {}, 'About them'), glance), h('div', { class: 'contact-body' }, meetingBlock, learnedBlock));
    card.open = open;
    card.addEventListener('toggle', () => { cardOpen.set(leadId, card.open); });
    mount(contact, card);
  }

  async function editMeeting() {
    const input = h('input', { type: 'datetime-local', id: 'em-when', 'aria-label': 'Meeting date and time', value: data.meeting && data.meeting.startsAt ? toLocalInput(data.meeting.startsAt, state.tz) : '' });
    const v = await dialog({
      title: 'Meeting time', text: 'Change when the meeting is. This only updates the record. Nobody is told.', okLabel: 'Save',
      body: h('div', { class: 'field' }, h('label', { for: 'em-when' }, `Date and time${tzShort(state.tz) ? ` (${tzShort(state.tz)})` : ''}`), input),
      read: () => ({ when: input.value }), validate: () => (fromLocalInput(input.value, state.tz) ? '' : 'Pick a date and time.'),
    });
    if (!v) return;
    try {
      await api(`/admin/leads/${encodeURIComponent(leadId)}/meeting`, jsonBody({ startsAt: fromLocalInput(v.when, state.tz) }));
      await refreshAll('Meeting time updated.', true);
    } catch (e) { if (e.status !== 401) say(e.message, false); }
  }

  // ---------- research ----------
  function drawBrief() {
    const r = data.research ? researchView({ brief: data.research }) : null;
    if (!r || !(r.summary || r.whatTheyDo || r.signals.length)) { mount(brief); return; }
    const link = (text, url) => (url ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, text) : document.createTextNode(text));
    const ul = (items) => (items.length ? h('ul', {}, items.map((i) => h('li', {}, i))) : null);
    mount(brief, h('details', { class: 'brief' }, h('summary', {}, 'What we know about them'),
      h('div', { class: 'brief-body' },
        r.summary ? h('p', {}, r.summary) : null,
        r.whatTheyDo ? h('p', {}, h('b', {}, 'What they do. '), r.whatTheyDo) : null,
        r.signals.length ? [h('h4', {}, 'Recent news'), h('ul', {}, r.signals.map((s) => h('li', {}, s.text, s.url ? [' (', link('source', s.url), ')'] : null)))] : null,
        r.pains.length ? [h('h4', {}, 'Likely pain points'), ul(r.pains)] : null,
        r.hooks.length ? [h('h4', {}, 'Ways to open'), ul(r.hooks)] : null,
        r.avoid.length ? [h('h4', {}, "Don't mention"), ul(r.avoid)] : null,
        r.sources.length ? h('p', { class: 'small' }, 'Sources: ', r.sources.map((s, i) => [i ? ', ' : '', link(s.title, s.url)])) : null,
        r.confidence ? h('p', { class: 'small muted' }, `Confidence: ${r.confidence}`) : null)));
  }

  function drawFilters() {
    mount(filters, CHANNEL_FILTERS.map(([v, label]) => h('button', {
      class: 'fchip', type: 'button', 'aria-pressed': cs.channel === v ? 'true' : 'false',
      onclick: () => { cs.channel = v; drawFilters(); drawTimeline(); },
    }, v !== 'all' ? chanIcon(v, 14) : null, label)));
  }

  // ---------- timeline ----------
  function drawTimeline() {
    const items = filterTimeline(data.timeline, cs.channel);
    if (!items.length) { mount(tl, h('li', { class: 'tl-empty muted' }, 'Nothing yet. When we message or call them, it shows up here.')); return; }
    const out = [];
    if (data.truncated) out.push(h('li', { class: 'sys' }, h('span', {}, 'Older activity is not shown')));
    let lastDay = '';
    for (const it of items) {
      const day = dayLabel(it.at, state.tz);
      if (day !== lastDay) { out.push(h('li', { class: 'day', 'aria-hidden': 'true' }, h('span', {}, day))); lastDay = day; }
      out.push(renderItem(timelineItemView(it, state.tz)));
    }
    mount(tl, out);
  }

  function meta(v, who) {
    return h('div', { class: 'meta' }, v.channel ? chanIcon(v.channel, 13) : null, h('time', {}, v.when), h('span', { class: 'dot', 'aria-hidden': 'true' }, '·'), h('span', {}, who || v.author),
      v.recorded ? h('span', { class: 'rec' }, v.recorded) : null);
  }

  function renderItem(v) {
    switch (v.kind) {
      case 'system':
        return h('li', { class: `sys ${v.tone}` }, h('span', {}, v.text), h('time', {}, v.when));
      case 'bubble':
        return h('li', { class: `row ${v.side}` }, h('div', { class: `bubble ${v.side}` }, v.text), meta(v));
      case 'email': {
        const body = h('div', { class: 'email-full pre', hidden: true }, v.text);
        const prev = h('p', { class: 'email-prev' }, v.preview);
        const btn = v.expandable ? h('button', { class: 'linkbtn', type: 'button', 'aria-expanded': 'false', onclick: () => {
          const open = body.hidden;
          body.hidden = !open; prev.hidden = open; btn.setAttribute('aria-expanded', String(open)); btn.textContent = open ? 'Show less' : 'Show the full email';
        } }, 'Show the full email') : null;
        return h('li', { class: `row ${v.side}` }, h('article', { class: `card email ${v.side}`, 'aria-label': `Email: ${v.subject}` },
          h('div', { class: 'card-title' }, icon('email', 15), h('b', {}, v.subject)), prev, body, btn), meta(v));
      }
      case 'call': {
        const lines = v.transcript.length
          ? h('div', { class: 'transcript' }, v.transcript.map((l) => h('p', { class: 'tline' + (l.ai ? ' ai' : '') }, h('b', {}, l.who), ' ', l.text)),
            h('p', { class: 'small muted' }, "We don't keep call recordings, only this transcript."))
          : null;
        return h('li', { class: 'row center' }, h('article', { class: 'card call', 'aria-label': v.title },
          h('div', { class: 'card-title' }, icon('voice', 15), h('b', {}, v.title), h('span', { class: 'muted' }, [v.status, v.duration].filter(Boolean).join(' · '))),
          v.objective && !v.outcome ? h('p', { class: 'muted small' }, `Goal: ${v.objective}`) : null,
          v.outcome ? h('p', { class: 'outcome' }, h('b', {}, 'Outcome. '), v.outcome) : null,
          v.details.length ? h('p', { class: 'small muted' }, v.details.map(([k, val], i) => [i ? '  ·  ' : '', `${k}: ${val}`])) : null,
          lines ? h('details', { class: 'tdetails' }, h('summary', {}, 'Transcript'), lines) : null), meta(v));
      }
      case 'draft': return renderDraft(v);
      default: return h('li', {});
    }
  }

  function renderDraft(v) {
    const subject = h('input', { type: 'text', id: `ds${v.approvalId}`, value: v.subject, 'aria-label': 'Subject' });
    const body = h('textarea', { id: `db${v.approvalId}`, rows: '5', 'aria-label': 'Message' });
    body.value = v.text;
    const msg = h('div', { 'aria-live': 'polite' });
    const li = h('li', { class: 'row right' });
    const card = h('article', { class: 'card draft', 'aria-label': 'Draft waiting for your OK' });
    li.append(card);
    const view = h('div', {});
    const editor = h('div', { class: 'editor', hidden: true },
      v.draftChannel === 'email' ? h('div', { class: 'field' }, h('label', { for: subject.id }, 'Subject'), subject) : null,
      h('div', { class: 'field' }, h('label', { for: body.id }, 'Message'), body));
    const bApprove = h('button', { class: 'btn soft', type: 'button', onclick: () => run(false) }, 'Approve');
    const bEdit = h('button', { class: 'btn', type: 'button', hidden: !v.canEdit, onclick: () => toggle(true) }, 'Edit');
    const bDiscard = h('button', { class: 'btn quiet', type: 'button', onclick: () => discard() }, 'Discard');
    const bSave = h('button', { class: 'btn soft', type: 'button', hidden: true, onclick: () => run(true) }, 'Approve with my edits');
    const bCancel = h('button', { class: 'btn', type: 'button', hidden: true, onclick: () => toggle(false) }, 'Cancel');
    function toggle(on) {
      card.classList.toggle('editing', on); editor.hidden = !on; view.hidden = on;
      bApprove.hidden = on; bEdit.hidden = on || !v.canEdit; bDiscard.hidden = on; bSave.hidden = !on; bCancel.hidden = !on;
      if (on) body.focus(); else { body.value = v.text; subject.value = v.subject; }
    }
    const buttons = () => [bApprove, bEdit, bDiscard, bSave, bCancel];
    async function run(edited) {
      if (edited && !body.value.trim()) { mount(msg, h('div', { class: 'msg error', role: 'alert' }, 'Write a message first.')); return; }
      buttons().forEach((b) => { b.disabled = true; });
      mount(msg);
      const before = Math.max(0, ...data.timeline.map((i) => i.eid || 0));
      try {
        const payload = edited ? { subject: v.draftChannel === 'email' ? subject.value : undefined, body: body.value } : null;
        const r = await api(`/admin/approvals/${v.approvalId}/approve`, payload ? jsonBody(payload) : { method: 'POST' });
        await load(true);
        onChange(); refreshStatus();
        if (!r.ok) say('Someone already dealt with this draft.', false);
        else { const out = approveOutcome(data.timeline, before); say(out.text, out.ok); }
      } catch (e) {
        if (e.status === 401) return;
        buttons().forEach((b) => { b.disabled = false; });
        mount(msg, errBox(e));
      }
    }
    async function discard() {
      buttons().forEach((b) => { b.disabled = true; });
      try {
        const r = await api(`/admin/approvals/${v.approvalId}/reject`, { method: 'POST' });
        await refreshAll(r.ok ? 'Draft discarded. Nothing was sent. The AI may suggest something else.' : 'Someone already dealt with this draft.', r.ok);
      } catch (e) { if (e.status !== 401) { buttons().forEach((b) => { b.disabled = false; }); mount(msg, errBox(e)); } }
    }
    mount(view,
      v.isCall ? h('p', {}, h('b', {}, 'The AI wants to call them. '), v.text) : [v.subject ? h('p', { class: 'draft-subject' }, h('b', {}, v.subject)) : null, h('div', { class: 'pre' }, v.text)]);
    mount(card,
      h('div', { class: 'card-title' }, v.draftChannel ? chanIcon(v.draftChannel, 15) : null, h('b', {}, 'Draft waiting for your OK'), h('span', { class: 'muted' }, `from AI · ${v.when}`)),
      view, editor, v.recorded ? h('p', { class: 'small muted' }, v.recorded) : null,
      h('div', { class: 'actions' }, bApprove, bEdit, bDiscard, bSave, bCancel), msg);
    return li;
  }

  // ---------- actions ----------
  async function takeOver() {
    try { await api(`/admin/leads/${encodeURIComponent(leadId)}/handoff`, jsonBody({ reason: 'you took over' })); await refreshAll("You're replying. The AI won't send anything until you hand this back.", true); }
    catch (e) { if (e.status !== 401) say(e.message, false); }
  }
  async function handBack() {
    try { await api(`/admin/handoffs/${encodeURIComponent(leadId)}/resolve`, jsonBody({ resolution: 'resume' })); await refreshAll('Handed back. The AI looks at this conversation again within a minute.', true); }
    catch (e) { if (e.status !== 401) say(e.message, false); }
  }
  async function decide(resolution, extra) {
    if (!data.handoff) await api(`/admin/leads/${encodeURIComponent(leadId)}/handoff`, jsonBody({ reason: 'you updated this conversation' }));
    await api(`/admin/handoffs/${encodeURIComponent(leadId)}/resolve`, jsonBody({ resolution, ...(extra || {}) }));
  }
  async function bookMeeting() {
    const when = h('input', { type: 'datetime-local', id: 'bm-when', 'aria-label': 'Meeting time' });
    const v = await dialog({
      title: 'Mark meeting booked', text: `Stops the AI for ${data.lead.name}. Add the time if you know it.`, okLabel: 'Mark booked',
      body: h('div', { class: 'field' }, h('label', { for: 'bm-when' }, `Meeting time (optional${tzShort(state.tz) ? ', ' + tzShort(state.tz) : ''})`), when), read: () => ({ when: when.value }),
    });
    if (!v) return;
    try { await decide('booked', v.when ? { startsAt: fromLocalInput(v.when, state.tz) } : {}); await refreshAll('Meeting marked as booked.', true); }
    catch (e) { if (e.status !== 401) say(e.message, false); }
  }
  async function closeLead() {
    if (!(await confirmDialog(`Close ${data.lead.name} as not interested?`, "We'll stop messaging and calling them. You can still read this conversation.", 'Close', true))) return;
    try { await decide('closed'); await refreshAll('Closed as not interested.', true); } catch (e) { if (e.status !== 401) say(e.message, false); }
  }
  async function markDnc() {
    if (!(await confirmDialog(`Mark ${data.lead.name} do-not-contact?`, "They'll never be contacted again on any channel, and their email and phone go on the blocklist. You can't undo this here.", 'Mark do-not-contact', true))) return;
    try { await api(`/admin/leads/${encodeURIComponent(leadId)}/dnc`, { method: 'POST' }); await refreshAll('Marked do-not-contact.', true); } catch (e) { if (e.status !== 401) say(e.message, false); }
  }

  // ---------- reply box ----------
  function makeComposer() {
    let chosen = null;
    const lastIn = [...data.timeline].reverse().find((i) => i.direction === 'in' && (i.channel === 'email' || i.channel === 'whatsapp'));
    const lastSubject = [...data.timeline].reverse().find((i) => i.type === 'email' && i.subject);
    const text = h('textarea', { id: 'reply-text', rows: '1', placeholder: 'Write a message', 'aria-label': 'Your message', onkeydown: (e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); send(); } } });
    text.addEventListener('input', () => { text.style.height = '44px'; text.style.height = Math.min(text.scrollHeight, 150) + 'px'; });
    const subject = h('input', { type: 'text', id: 'reply-subject', 'aria-label': 'Subject', value: lastSubject ? (/^re:/i.test(lastSubject.subject) ? lastSubject.subject : 'Re: ' + lastSubject.subject).slice(0, 200) : 'Re: your enquiry' });
    const subjectField = h('div', { class: 'field subj' }, subject);
    const picker = h('div', { class: 'picker', role: 'radiogroup', 'aria-label': 'Send by' });
    const reasons = h('ul', { class: 'reasons small muted' });
    const hint = h('p', { class: 'small muted hint-line', 'aria-live': 'polite' });
    const sendBtn = h('button', { class: 'btn primary', type: 'button', onclick: () => send() }, icon('send', 16), 'Send');
    let choices = null;

    function update() {
      choices = replyChoices(data.channels, { paused: data.paused, preferred: chosen || (lastIn && lastIn.channel) });
      if (!chosen || !choices.options.find((o) => o.channel === chosen && !o.disabled)) chosen = choices.selected;
      mount(picker, choices.options.map((o) => h('button', {
        class: 'pick' + (o.channel === chosen ? ' on' : ''), type: 'button', role: 'radio', 'aria-checked': o.channel === chosen ? 'true' : 'false',
        'aria-disabled': o.disabled ? 'true' : null, disabled: o.disabled ? true : null, title: o.reason || o.note || null,
        onclick: () => { chosen = o.channel; update(); text.focus(); },
      }, chanIcon(o.channel, 15), o.channel === 'voice' ? 'Call now' : o.label)));
      subjectField.hidden = chosen !== 'email';
      const sel = choices.options.find((o) => o.channel === chosen);
      mount(reasons, [...(data.paused ? [h('li', {}, 'Outreach is paused. Resume it on Today to send.')] : []), ...choices.reasons.map((r) => h('li', {}, r))]);
      const bits = [];
      if (sel && sel.note) bits.push(sel.note);
      if (!data.handoff && data.status !== 'stopped' && data.status !== 'booked') bits.push('Sending takes over from the AI until you hand it back.');
      hint.textContent = bits.join(' ');
      const off = !choices.selected || data.paused;
      sendBtn.disabled = off; text.disabled = off;
      text.placeholder = off ? (data.paused ? 'Paused' : 'No channel can be used right now') : 'Write a message';
    }

    async function send() {
      const ch = chosen;
      const body = text.value.trim();
      if (!ch) return;
      if (!body) { say('Write a message first.', false); return; }
      sendBtn.disabled = true;
      try {
        if (!data.handoff) await api(`/admin/leads/${encodeURIComponent(leadId)}/handoff`, jsonBody({ reason: 'you took over' }));
        const r = await api(`/admin/leads/${encodeURIComponent(leadId)}/reply`, jsonBody({ channel: ch, subject: ch === 'email' ? subject.value : undefined, body }));
        text.value = '';
        const out = replyOutcome(r, ch, state.dry);
        await refreshAll(out.text, out.ok);
      } catch (e) {
        if (e.status === 401) return;
        await load(false);
        say(e.message, false);
      }
      update();
    }

    update();
    const el = h('form', { class: 'composer', onsubmit: (e) => e.preventDefault(), 'aria-label': 'Reply' },
      picker, subjectField, h('div', { class: 'composer-row' }, text, sendBtn), reasons, hint);
    return { el, update };
  }

  return { load };
}
