// Today: what needs you, three numbers, pause switch.
import { api, jsonBody, state, refreshStatus } from './core.js';
import { h, mount, icon, chanIcon, dialog, confirmDialog, empty, errBox, loading, toast, pageHead } from './dom.js';
import { needsYouRow, pauseText, nextUpText, timeLabel, shortAge, meetingRow, fromLocalInput, tzShort } from './lib.js';

export async function todayPage(content, _route, every) {
  const body = h('div', {});
  mount(content, pageHead('Today', 'What needs you right now.'), body);
  mount(body, loading());

  async function load() {
    let d;
    try { d = await api('/admin/today'); } catch (e) { if (e.status !== 401) mount(body, errBox(e)); return; }
    state.paused = d.paused;
    render(d);
    refreshStatus();
  }

  async function togglePause(d) {
    if (d.paused) {
      if (!(await confirmDialog('Resume outreach?', "The AI starts contacting people again, inside calling hours and your approval rules.", 'Resume'))) return;
      await api('/admin/resume', { method: 'POST' }); toast('Outreach resumed.');
    } else {
      if (!(await confirmDialog('Pause outreach?', "Nothing new goes out. Replies and stop requests are still handled. You can resume any time.", 'Pause', true))) return;
      await api('/admin/pause', { method: 'POST' }); toast('Outreach paused.');
    }
    load();
  }

  async function bookMeeting(row) {
    const when = h('input', { type: 'datetime-local', id: 'td-when', 'aria-label': 'Meeting time' });
    const v = await dialog({
      title: 'Mark meeting booked', text: `Stops the AI for ${row.name}. Add the time if you know it.`, okLabel: 'Mark booked',
      body: h('div', { class: 'field' }, h('label', { for: 'td-when' }, `Meeting time (optional${tzShort(state.tz) ? ', ' + tzShort(state.tz) : ''})`), when), read: () => ({ when: when.value }),
    });
    if (!v) return;
    try {
      await api(`/admin/handoffs/${encodeURIComponent(row.id)}/resolve`, jsonBody({ resolution: 'booked', ...(v.when ? { startsAt: fromLocalInput(v.when, state.tz) } : {}) }));
      toast('Meeting marked as booked.');
      load();
    } catch (e) { if (e.status !== 401) toast(e.message); }
  }

  function render(d) {
    const p = pauseText(d.paused);
    const rows = d.needsYou.map(needsYouRow);
    const hasDrafts = d.drafts.count > 0;
    const num = (label, value, hint) => h('div', { class: 'stat' }, h('div', { class: 'stat-n' }, String(value)), h('div', { class: 'stat-l' }, label), hint ? h('div', { class: 'small muted' }, hint) : null);
    const nothing = !rows.length && !hasDrafts;

    const needs = h('section', { class: 'block', 'aria-labelledby': 'h-needs' },
      h('h2', { id: 'h-needs' }, 'Needs you', rows.length ? h('span', { class: 'count' }, String(rows.length)) : null),
      rows.length
        ? h('ul', { class: 'needs', role: 'list' }, rows.map((r, i) => h('li', { class: 'need' },
          h('a', { class: 'need-main', href: '#/conversations/' + encodeURIComponent(r.id) },
            h('span', { class: 'need-top' }, r.channel ? chanIcon(r.channel, 15) : null, h('b', {}, r.name), r.company ? h('span', { class: 'muted' }, r.company) : null,
              r.since ? h('time', { class: 'muted small', datetime: r.since, title: timeLabel(r.since, state.tz) }, shortAge(r.since)) : null),
            h('span', { class: 'need-sum' }, r.summary)),
          h('span', { class: 'need-actions' },
            h('a', { class: 'btn' + (i === 0 ? ' primary' : ''), href: '#/conversations/' + encodeURIComponent(r.id), 'aria-label': `Reply to ${r.name}` }, 'Reply'),
            h('button', { class: 'btn', type: 'button', onclick: () => bookMeeting(r), 'aria-label': `Book meeting with ${r.name}` }, 'Book meeting')))))
        : nothing
          ? h('div', { class: 'calm' }, icon('check', 22), h('div', {}, h('b', {}, 'Nothing needs you right now'), h('p', { class: 'muted' }, nextUpText(d.nextAt, d.paused, state.tz))))
          : h('p', { class: 'muted' }, 'Nobody is waiting on a reply from you.'));

    const drafts = hasDrafts ? h('section', { class: 'block', 'aria-labelledby': 'h-ok' },
      h('h2', { id: 'h-ok' }, 'Waiting for your OK', h('span', { class: 'count' }, String(d.drafts.count))),
      h('div', { class: 'need' },
        h('span', { class: 'need-main static' }, h('span', { class: 'need-sum' }, `${d.drafts.count} ${d.drafts.count === 1 ? 'draft is' : 'drafts are'} ready for ${d.drafts.people} ${d.drafts.people === 1 ? 'person' : 'people'}. Nothing goes out until you approve it.`)),
        h('span', { class: 'need-actions' }, h('a', { class: 'btn' + (rows.length ? '' : ' primary'), href: '#/conversations?status=waiting_ok' }, 'Review drafts')))) : null;

    const meets = (d.meetings || []).map((m) => meetingRow(m, state.tz));
    const meetings = meets.length ? h('section', { class: 'block', 'aria-labelledby': 'h-meet' },
      h('h2', { id: 'h-meet' }, 'Meetings coming up'),
      h('ul', { class: 'needs', role: 'list' }, meets.map((m) => h('li', { class: 'need' },
        h('a', { class: 'need-main', href: '#/conversations/' + encodeURIComponent(m.id) },
          h('span', { class: 'need-top' }, h('b', {}, m.name), m.company ? h('span', { class: 'muted' }, m.company) : null),
          h('span', { class: 'need-sum' }, m.when, m.source ? ` · ${m.source}` : ''))))),
      d.counts.meetingsUpcoming > meets.length ? h('p', { class: 'small muted' }, `Showing the next ${meets.length} of ${d.counts.meetingsUpcoming}.`) : null) : null;

    const test = ['email', 'whatsapp', 'voice'].filter((c) => d.dryRun[c]).length;
    mount(body,
      h('div', { class: 'today-top' },
        h('div', { class: 'pausebar' }, h('span', { class: 'pdot ' + (d.paused ? 'paused' : 'running'), 'aria-hidden': 'true' }), h('span', {}, p.state),
          h('button', { class: 'btn quiet', type: 'button', onclick: () => togglePause(d).catch((e) => { if (e.status !== 401) toast(e.message); }) }, p.button))),
      h('div', { class: 'stats' },
        num('New leads today', d.counts.newLeadsToday),
        num('Talking now', d.counts.talkingNow, 'active in the last 24 hours'),
        num('Meetings booked', d.counts.meetingsUpcoming, 'coming up')),
      needs, drafts, meetings,
      test ? h('p', { class: 'small muted' }, 'Some channels are still in test mode. ', h('a', { href: '#/setup' }, 'Finish setup')) : null,
      h('p', { class: 'small foot' }, h('a', { href: '#/details' }, 'See the numbers behind this'), '  ·  ', h('a', { href: '#/details/ask' }, 'Ask a question about your results')));
  }

  every(20000, load);
  await load();
}
