// Leads: import a list, add one person, see recent people.
import { api, jsonBody, state, refreshStatus } from './core.js';
import { h, mount, icon, empty, errBox, loading, pageHead } from './dom.js';
import { CONSENT_CHOICES, importSummaryText, leadStatusWord, shortAge } from './lib.js';

const PAGE = 15;

export async function leadsPage(content) {
  let consent = 'existing_contact';
  const file = h('input', { type: 'file', id: 'csv', accept: '.csv,text/csv', class: 'sr-only' });
  const dnd = h('input', { type: 'file', id: 'dnd', accept: '.csv,.txt,text/csv,text/plain' });
  const fileName = h('span', { class: 'muted small' }, 'No file chosen');
  const result = h('div', { 'aria-live': 'polite' });
  const btn = h('button', { class: 'btn primary', type: 'submit' }, 'Import leads');
  const drop = h('label', { class: 'drop', for: 'csv' }, icon('leads', 22), h('b', {}, 'Choose a CSV file'), h('span', { class: 'muted small' }, 'or drop it here'), fileName);
  const showFile = () => { fileName.textContent = file.files[0] ? file.files[0].name : 'No file chosen'; drop.classList.toggle('has', !!file.files[0]); };
  file.addEventListener('change', showFile);
  ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files.length) { try { file.files = e.dataTransfer.files; showFile(); } catch { /* browser refused: use the button */ } } });

  const radios = CONSENT_CHOICES.map((c) => h('label', { class: 'radio' },
    h('input', { type: 'radio', name: 'consent', value: c.value, checked: c.value === consent, onchange: () => { consent = c.value; } }),
    h('span', {}, h('b', {}, c.label), c.help)));

  const importForm = h('form', { class: 'block', 'aria-labelledby': 'h-import', onsubmit: async (ev) => {
    ev.preventDefault();
    mount(result);
    const f = file.files[0], dn = dnd.files[0];
    if (!f) { result.append(h('div', { class: 'msg error', role: 'alert' }, 'Choose a CSV file first.')); return; }
    if (f.size + (dn ? dn.size : 0) > 4.5 * 1024 * 1024) { result.append(h('div', { class: 'msg error', role: 'alert' }, 'That file is too big (about 4 MB at most). Split it and upload the parts one by one.')); return; }
    btn.disabled = true; btn.textContent = 'Importing...';
    try {
      let dndInfo = null;
      if (dn) dndInfo = await api('/admin/dnd', { method: 'POST', headers: { 'content-type': 'text/csv' }, body: await dn.text() });
      const sum = await api('/admin/leads/import?consent=' + encodeURIComponent(consent), { method: 'POST', headers: { 'content-type': 'text/csv' }, body: await f.text() });
      mount(result, importResult(sum, dndInfo));
      loadRecent(true);
      refreshStatus();
    } catch (e) { if (e.status !== 401) result.append(errBox(e)); }
    btn.disabled = false; btn.textContent = 'Import leads';
  } },
    h('h2', { id: 'h-import' }, 'Import a list'),
    h('div', { class: 'field' }, file, drop),
    h('p', { class: 'small muted' }, 'Columns: name, company, email, phone (email or phone is required). Anything else is kept as a note. ', h('a', { href: '/legacy/sample-leads.csv', download: 'sample-leads.csv' }, 'Download a sample file')),
    h('fieldset', { class: 'field' }, h('legend', {}, 'How do you know these people?'), radios,
      h('p', { class: 'small muted' }, 'A consent column in your file wins for that row. Not sure? Pick cold list, it is the safest.')),
    h('details', { class: 'fold' }, h('summary', {}, 'Add a do-not-disturb list (optional)'),
      h('div', { class: 'field' }, h('label', { for: 'dnd' }, 'Phone numbers that must never be called or messaged'), dnd, h('p', { class: 'small muted' }, 'A CSV or text file. We load it before the import.'))),
    h('div', { class: 'actions' }, btn), result);

  // ----- add one person -----
  const f = {
    name: h('input', { id: 'tl-name', type: 'text', autocomplete: 'off' }), phone: h('input', { id: 'tl-phone', type: 'tel', autocomplete: 'off' }),
    email: h('input', { id: 'tl-email', type: 'email', autocomplete: 'off' }), company: h('input', { id: 'tl-company', type: 'text', autocomplete: 'off' }),
    asked: h('input', { id: 'tl-asked', type: 'checkbox' }),
  };
  const oneResult = h('div', { 'aria-live': 'polite' });
  const oneBtn = h('button', { class: 'btn', type: 'submit' }, 'Add person');
  const oneForm = h('form', { class: 'block', 'aria-labelledby': 'h-one', onsubmit: async (ev) => {
    ev.preventDefault();
    mount(oneResult);
    if (!f.phone.value.trim() && !f.email.value.trim()) { oneResult.append(h('div', { class: 'msg error', role: 'alert' }, 'Add a phone number or an email.')); return; }
    oneBtn.disabled = true;
    try {
      const r = await api('/admin/leads/intake', jsonBody({ name: f.name.value, phone: f.phone.value, email: f.email.value, company: f.company.value, asked_to_be_contacted: f.asked.checked }));
      oneResult.append(h('div', { class: 'msg ' + (r.contactable ? 'ok' : 'error'), role: 'status' },
        r.duplicate ? 'We already added this person in the last 24 hours, so nothing new started. ' : r.contactable ? 'Added. The first message or call starts within moments, or when calling hours open. ' : "Added, but they're on a do-not-contact list, so nothing will be sent. "),
      h('a', { href: '#/conversations/' + encodeURIComponent(r.lead_id) }, 'Open their conversation'));
      loadRecent(true);
      refreshStatus();
    } catch (e) { if (e.status !== 401) oneResult.append(errBox(e)); }
    oneBtn.disabled = false;
  } },
    h('h2', { id: 'h-one' }, 'Add one person'),
    h('p', { class: 'muted' }, 'Handy for trying the whole flow on your own phone.'),
    h('div', { class: 'formgrid' },
      h('div', { class: 'field' }, h('label', { for: 'tl-name' }, 'Name'), f.name),
      h('div', { class: 'field' }, h('label', { for: 'tl-company' }, 'Company'), f.company),
      h('div', { class: 'field' }, h('label', { for: 'tl-phone' }, 'Phone'), f.phone),
      h('div', { class: 'field' }, h('label', { for: 'tl-email' }, 'Email'), f.email)),
    h('label', { class: 'radio', for: 'tl-asked' }, f.asked, h('span', {}, h('b', {}, 'This person asked to be contacted'), "Leave this off if you're not sure. They're then treated as an existing contact with the standard daily limits.")),
    h('div', { class: 'actions' }, oneBtn), oneResult);

  // ----- recent people -----
  const listBox = h('div', {});
  const moreBox = h('div', { class: 'more' });
  let rows = [], total = 0, q = '', timer;
  const search = h('input', { type: 'search', id: 'lq', placeholder: 'Search name, company, phone or email', 'aria-label': 'Search leads', autocomplete: 'off',
    oninput: () => { clearTimeout(timer); timer = setTimeout(() => { q = search.value.trim(); loadRecent(true); }, 250); } });
  async function loadRecent(reset) {
    if (reset) rows = [];
    const qs = new URLSearchParams({ limit: String(PAGE), offset: String(rows.length) });
    if (q) qs.set('q', q);
    try {
      const d = await api('/admin/leads?' + qs);
      rows = reset ? d.leads : rows.concat(d.leads); total = d.total;
      mount(listBox, rows.length
        ? h('ul', { class: 'rows plain', role: 'list' }, rows.map((l) => h('li', {}, h('a', { class: 'lrow', href: '#/conversations/' + encodeURIComponent(l.id) },
          h('span', { class: 'lrow-main' }, h('b', {}, l.name), l.company ? h('span', { class: 'muted' }, l.company) : null),
          h('span', { class: 'lrow-side muted small' }, leadStatusWord(l.status), l.lastEventAt ? ' · ' + shortAge(l.lastEventAt) : '')))))
        : empty(q ? 'Nobody matches' : 'No leads yet', q ? 'Try a different search.' : 'Import a list or add one person above.'));
      mount(moreBox, rows.length < total ? h('button', { class: 'btn', type: 'button', onclick: () => loadRecent(false) }, `Show more (${total - rows.length} left)`) : null);
    } catch (e) { if (e.status !== 401) mount(listBox, errBox(e)); }
  }

  mount(content,
    pageHead('Leads', 'Add people and see who is on your list.'),
    h('div', { class: 'cols' }, importForm, oneForm),
    h('section', { class: 'block', 'aria-labelledby': 'h-recent' }, h('h2', { id: 'h-recent' }, 'Recent leads'), search, listBox, moreBox));
  mount(listBox, loading());
  await loadRecent(true);
}

function importResult(s, dnd) {
  const reasons = new Map();
  (s.skipped || []).forEach((k) => reasons.set(k.reason, (reasons.get(k.reason) || 0) + 1));
  const noContact = !s.imported && s.skipped.length && s.skipped.every((k) => /no (valid )?email or phone/.test(k.reason));
  return h('div', { class: 'msg ' + (s.imported ? 'ok' : 'error'), role: 'status' },
    h('b', {}, importSummaryText(s)),
    dnd ? h('p', {}, `Do-not-disturb list: ${dnd.loaded} ${dnd.loaded === 1 ? 'number' : 'numbers'} loaded${dnd.invalid ? `, ${dnd.invalid} ignored` : ''}.`) : null,
    noContact ? h('p', {}, 'Every row was missing an email or phone. Check that the first row names the columns email and phone.') : null,
    reasons.size ? h('ul', {}, [...reasons].map(([r, n]) => h('li', {}, `${r}: ${n}`))) : null,
    s.skipped.length ? h('details', { class: 'fold' }, h('summary', {}, 'Show skipped rows'), h('ul', {}, s.skipped.slice(0, 50).map((k) => h('li', {}, `Line ${k.row}: ${k.reason}${k.name ? ` (${k.name})` : ''}`)), s.skipped.length > 50 ? h('li', {}, `and ${s.skipped.length - 50} more`) : null)) : null,
    (s.warnings || []).length ? h('details', { class: 'fold' }, h('summary', {}, `${s.warnings.length} ${s.warnings.length === 1 ? 'note' : 'notes'}`), h('ul', {}, s.warnings.slice(0, 30).map((w) => h('li', {}, w)))) : null,
    s.imported ? h('p', {}, h('a', { href: '#/conversations' }, 'Open conversations')) : null);
}
