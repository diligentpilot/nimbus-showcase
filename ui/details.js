// Details: the numbers behind Today (secondary page) and the analyst chat. Not in the main navigation.
import { api, jsonBody, state } from './core.js';
import { h, mount, empty, errBox, loading, pageHead } from './dom.js';
import { pct, formatDuration, formatWhen, channelLabel, dryRunChannels } from './lib.js';

const dash = { range: '7d', from: '', to: '' };
const chatHistory = [];

export async function detailsPage(content, route, every) {
  const tab = route.sub === 'ask' ? 'ask' : 'numbers';
  const tabs = h('div', { class: 'tabs', role: 'group', 'aria-label': 'Details' },
    h('a', { class: 'tab', href: '#/details', 'aria-current': tab === 'numbers' ? 'page' : null }, 'The numbers'),
    h('a', { class: 'tab', href: '#/details/ask', 'aria-current': tab === 'ask' ? 'page' : null }, 'Ask a question'));
  const body = h('div', {});
  mount(content, h('p', { class: 'crumb' }, h('a', { href: '#/today' }, 'Back to Today')), pageHead('Details', 'The numbers behind Today, in plain words.'), tabs, body);
  if (tab === 'ask') return ask(body);
  return numbers(body, every);
}

async function numbers(body, every) {
  const updated = h('span', { class: 'muted small', 'aria-live': 'polite' });
  const out = h('div', {});
  const sel = h('select', { id: 'range', 'aria-label': 'Period', onchange: () => { dash.range = sel.value; syncCustom(); if (dash.range !== 'custom') load(); } },
    [['today', 'Today'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['all', 'All time'], ['custom', 'Pick dates']].map(([v, l]) => h('option', { value: v, selected: dash.range === v }, l)));
  const from = h('input', { type: 'date', id: 'from', value: dash.from, 'aria-label': 'From date' });
  const to = h('input', { type: 'date', id: 'to', value: dash.to, 'aria-label': 'To date' });
  const customRow = h('div', { class: 'row' }, from, to, h('button', { class: 'btn', type: 'button', onclick: () => { dash.from = from.value; dash.to = to.value; load(); } }, 'Show'));
  const syncCustom = () => { customRow.hidden = dash.range !== 'custom'; };
  syncCustom();
  mount(body, h('div', { class: 'toolbar' }, sel, customRow, h('button', { class: 'btn', type: 'button', onclick: () => load() }, 'Refresh'), updated), out);

  async function load() {
    const qs = new URLSearchParams({ range: dash.range });
    if (dash.range === 'custom') { if (!dash.from || !dash.to) { mount(out, h('div', { class: 'msg info' }, 'Pick a start and an end date, then press Show.')); return; } qs.set('from', dash.from); qs.set('to', dash.to); }
    try {
      const d = await api('/admin/dashboard?' + qs);
      state.tz = d.timezone || state.tz;
      render(out, d);
      updated.textContent = 'Updated ' + new Date().toLocaleTimeString();
    } catch (e) { if (e.status !== 401) mount(out, errBox(e)); }
  }
  every(30000, load);
  mount(out, loading());
  await load();
}

function bar(label, value, max, valueText, cls) {
  const fill = h('div', { class: 'barfill' + (cls ? ' ' + cls : '') });
  fill.style.width = (max ? Math.max(0, Math.min(100, (value / max) * 100)) : 0) + '%';
  return h('div', { class: 'barrow' }, h('span', {}, label), h('div', { class: 'bartrack', role: 'img', 'aria-label': `${label}: ${valueText}` }, fill), h('span', { class: 'small' }, valueText));
}
const tableOf = (heads, rows) => h('div', { class: 'tablewrap' }, h('table', {},
  h('thead', {}, h('tr', {}, heads.map((x, i) => h('th', { class: i ? 'num' : '' }, x)))),
  h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c, i) => h('td', { class: i ? 'num' : '' }, c)))))));
const card = (id, title, ...kids) => h('section', { class: 'block', 'aria-labelledby': id }, h('h2', { id }, title), ...kids);

function speedCard(s) {
  const tile = (label, value, sub) => h('div', { class: 'stat' }, h('div', { class: 'stat-n' }, value), h('div', { class: 'stat-l' }, label), sub ? h('div', { class: 'small muted' }, sub) : null);
  const p = (v) => (v == null ? '-' : `${v}%`);
  return card('h-speed', 'How fast we reach new enquiries',
    !s || (!s.leads && !s.pending)
      ? empty('No enquiries yet', 'When someone fills in your form or ad, this shows how quickly we got to them.')
      : [h('div', { class: 'stats' },
        tile('Typical wait for a first try', formatDuration(s.medianSec), 'half were faster than this'),
        tile('Slowest 1 in 10', formatDuration(s.p90Sec)),
        tile('Tried within 1 minute', p(s.within1minPct), `${s.attempted} of ${s.leads} tried`),
        tile('Tried within 5 minutes', p(s.within5minPct)),
        tile('Calls answered', p(s.answerRate), `${s.callsAnswered} of ${s.callsEnded}`),
        tile('Told us what they want', p(s.qualificationRate), `${s.qualified} people`),
        tile('Meetings', String(s.meetings), 'from enquiries')),
      s.pending ? h('p', { class: 'small muted' }, `${s.pending} ${s.pending === 1 ? 'enquiry is' : 'enquiries are'} waiting for calling hours to open.`) : null]);
}

function render(out, d) {
  const r = d.report, f = r.funnel;
  const maxCh = Math.max(1, f.leads);
  const hours = r.repliesByHour;
  const maxH = Math.max(1, ...hours.map((x) => x.replies));
  const peak = hours.reduce((a, b) => (b.replies > a.replies ? b : a), hours[0]);
  const dry = state.dry;
  mount(out,
    h('div', { class: 'cols' },
      card('h-funnel', 'How leads move along',
        bar('Leads', f.leads, maxCh, String(f.leads)), bar('Contacted', f.contacted, maxCh, `${f.contacted} (${pct(f.contacted, f.leads)})`),
        bar('Replied', f.replied, maxCh, `${f.replied} (${pct(f.replied, f.contacted)})`), bar('Interested', f.interested, maxCh, `${f.interested} (${pct(f.interested, f.contacted)})`),
        bar('Booked', f.booked, maxCh, `${f.booked} (${pct(f.booked, f.contacted)})`), bar('Asked us to stop', f.dnc, maxCh, `${f.dnc} (${pct(f.dnc, f.contacted)})`, 'warn'),
        h('p', { class: 'small muted' }, 'Replied includes people who asked us to stop. Percentages are of the people we contacted.')),
      card('h-cost', 'Cost per meeting',
        h('div', { class: 'stat-n big' }, r.cost.perMeeting == null ? 'Not yet' : `${r.cost.currency} ${r.cost.perMeeting}`),
        h('p', { class: 'muted' }, r.cost.perMeeting == null ? 'No meetings booked in this period.' : `${r.meetings.total} ${r.meetings.total === 1 ? 'meeting' : 'meetings'} booked.`),
        h('p', { class: 'small muted' }, `Estimated spend ${r.cost.currency} ${r.cost.total}: email ${r.cost.email}, WhatsApp ${r.cost.whatsapp}, calls ${r.cost.voice}. Based on the prices set on the server.`))),
    speedCard(d.inbound),
    card('h-ch', 'Results by channel',
      tableOf(['Channel', 'Sent or called', 'Replies', 'Calls answered'], ['email', 'whatsapp', 'voice'].map((c) => {
        const v = r.channels[c];
        return [channelLabel(c) + (dry[c] ? ' (test mode)' : ''), c === 'voice' ? String(v.callsPlaced) : String(v.sends), c === 'voice' ? '-' : String(v.replies), c === 'voice' ? `${v.answeredCalls} of ${v.callsEnded}` : '-'];
      })),
      dryRunChannels(dry).length ? h('p', { class: 'small muted' }, `${dryRunChannels(dry).join(', ')}: recorded in test mode only. Nothing was really sent or called.`) : null),
    card('h-steps', 'Which message gets replies',
      r.steps.length ? tableOf(['Channel and step', 'Sent', 'Replied', 'Reply rate', 'Booked'], r.steps.map((s) => [`${channelLabel(s.channel)} #${s.step}`, String(s.sent), String(s.replied), pct(s.replied, s.sent), String(s.booked)]))
        : empty('Nothing sent yet', 'This fills in after the first messages go out.')),
    card('h-hours', `When people reply (${state.tz} time)`,
      hours.some((x) => x.replies) ? [
        (() => {
          const g = h('div', { class: 'hours', role: 'img', 'aria-label': `Replies by hour. Busiest hour ${peak.hour}:00 with ${peak.replies} replies.` });
          hours.forEach((x) => { const hb = h('div', { class: 'hb' + (x.replies ? '' : ' zero'), title: `${x.hour}:00, ${x.replies} replies` }); hb.style.height = (x.replies ? Math.max(4, (x.replies / maxH) * 100) : 2) + '%'; g.append(h('div', { class: 'col' }, hb)); });
          return g;
        })(),
        h('div', { class: 'hourlabels', 'aria-hidden': 'true' }, hours.map((x) => h('span', {}, x.hour % 6 === 0 ? String(x.hour) : ''))),
        h('p', { class: 'small muted' }, `Busiest hour: ${peak.hour}:00 (${peak.replies} replies).`)] : empty('No replies yet', 'This fills in once people reply.')),
    h('div', { class: 'cols' },
      card('h-meet', 'Meetings booked',
        d.meetings.length ? h('ul', { class: 'rows plain', role: 'list' }, d.meetings.map((m) => h('li', {}, h('a', { class: 'lrow', href: '#/conversations/' + encodeURIComponent(m.leadId) },
          h('span', { class: 'lrow-main' }, h('b', {}, m.leadName), m.company ? h('span', { class: 'muted' }, m.company) : null),
          h('span', { class: 'lrow-side muted small' }, m.startsAt ? formatWhen(m.startsAt, state.tz) : 'Time not set'))))) : empty('No meetings yet', 'Booked meetings show up here.')),
      card('h-health', 'Problems and held-back messages',
        h('p', {}, h('b', {}, String(r.errors)), ` ${r.errors === 1 ? 'problem' : 'problems'}, `, h('b', {}, String(r.policyBlocks)), ' held back by the safety rules, ', h('b', {}, `${(r.dncRate * 100).toFixed(1)}%`), ' asked us to stop.'),
        r.dncRate > 0.02 ? h('div', { class: 'msg error' }, 'More than 2% asked us to stop. Check who you are contacting and how the messages read.') : null,
        r.policyBlockReasons.length ? [h('h3', {}, 'Why messages were held back'), h('ul', {}, r.policyBlockReasons.map((p) => h('li', {}, `${p.reason} (${p.count})`)))] : null)),
    card('h-err', 'Recent problems',
      d.recentErrors.length ? h('ul', { class: 'rows plain', role: 'list' }, d.recentErrors.map((e) => h('li', {}, h('a', { class: 'lrow', href: '#/conversations/' + encodeURIComponent(e.leadId) },
        h('span', { class: 'lrow-main' }, h('b', {}, e.leadName), h('span', { class: 'muted' }, e.message)),
        h('span', { class: 'lrow-side muted small' }, `${formatWhen(e.ts, state.tz)}${e.channel ? ' · ' + channelLabel(e.channel) : ''}`))))) : empty('No problems', 'Nothing has gone wrong in this period.')));
}

// ---------- the analyst chat ----------
const TOOL_LABELS = { get_handoffs: 'people waiting on you', get_report: 'the report', list_leads: 'the lead list', get_lead_timeline: "a lead's history", search_events: 'the activity log', get_approvals: 'waiting drafts', get_throttle_state: 'WhatsApp limits' };
const toolLabel = (n) => TOOL_LABELS[n] || n;

async function ask(body) {
  const log = h('div', { class: 'chat', 'aria-live': 'polite', role: 'log' });
  const input = h('textarea', { id: 'question', rows: '2', placeholder: 'Ask about your leads and results', 'aria-label': 'Your question' });
  const send = h('button', { class: 'btn primary', type: 'button', onclick: () => submit() }, 'Ask');
  const busy = h('div', { class: 'muted small', 'aria-live': 'polite' });
  const bubble = (role, text, used) => {
    const m = h('div', { class: 'm ' + (role === 'user' ? 'user' : 'bot') }, text);
    if (used && used.length) m.append(h('span', { class: 'used' }, 'Looked at: ' + [...new Set(used)].map(toolLabel).join(', ')));
    log.append(m); m.scrollIntoView({ block: 'nearest' });
  };
  chatHistory.forEach((m) => bubble(m.role, m.content));
  if (!chatHistory.length) log.append(h('div', { class: 'm bot' }, 'Ask me about your leads and results, for example "Who replied this week?". I only read your data. I can\'t send or change anything.'));
  async function submit(text, task) {
    const q = (text || input.value).trim();
    if (!q) return;
    input.value = '';
    bubble('user', task === 'playbook_advice' ? 'Suggest playbook improvements' : q);
    send.disabled = true; busy.textContent = 'Thinking...';
    try {
      const r = await api('/admin/analyst', jsonBody({ question: q, history: chatHistory.slice(-10), task }));
      chatHistory.push({ role: 'user', content: task ? 'Suggest playbook improvements' : q }, { role: 'assistant', content: r.answer });
      bubble('assistant', r.answer, r.toolsUsed);
    } catch (e) { if (e.status !== 401) bubble('assistant', e.message); }
    send.disabled = false; busy.textContent = '';
    input.focus();
  }
  input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); submit(); } });
  const chips = ['Who replied this week?', 'What is working best?', 'Who is waiting for my OK?', 'Is WhatsApp being held back?'].map((t) => h('button', { class: 'fchip', type: 'button', onclick: () => submit(t) }, t));
  chips.push(h('button', { class: 'fchip', type: 'button', onclick: () => submit('Review my results and suggest improvements to my playbook.', 'playbook_advice') }, 'Suggest playbook improvements'));
  mount(body,
    h('div', { class: 'chips wrap' }, chips), log, busy,
    h('div', { class: 'composer-simple' }, input, send),
    h('p', { class: 'small muted' }, 'Answers come from your own data and can be wrong. The chat stays in this browser tab. Suggestions never change your playbook.'),
    chatHistory.length ? h('button', { class: 'btn quiet', type: 'button', onclick: () => { chatHistory.length = 0; ask(body); } }, 'Clear chat') : null);
}
