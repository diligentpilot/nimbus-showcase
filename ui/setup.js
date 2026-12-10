// Setup: a checklist where every step opens into an editable form built from what GET /admin/settings returns.
// Field lists are not hard-coded here (only ordering and friendly grouping), so new backend fields show up on their own.
// SECURITY: secrets are typed into password inputs, sent once, and never shown again. Text from the server goes in as text nodes.
import { api, jsonBody, jsonPut, state, refreshStatus, setLeaveGuard } from './core.js';
import { h, mount, icon, errBox, loading, pageHead, dialog, confirmDialog } from './dom.js';
import { setupProgressText, webhookUrl } from './lib.js';
import {
  SETUP_STEPS, MODE_KEYS, findGroup, FormModel, savePayload, mapErrors, appliedLines, appliedChannelsFor, connectView, connectProblem, connectBody,
  waStatusView, createQrPoller, testResultText, looksLikePhone, disabledNotice, progressPercent, partitionFields, whatsappModeKind, versionWhen,
} from './setup-lib.js';
import { fieldView, optionCards, copyRow } from './setup-forms.js';

export async function setupPage(content, _route, every, onLeave) {
  const body = h('div', {});
  mount(content, pageHead('Setup', 'Get each channel ready before you go live.'), body);
  mount(body, loading());
  const open = new Set();
  try { JSON.parse(sessionStorage.getItem('setup_open') || '[]').forEach((x) => open.add(x)); } catch { /* ignore */ }
  const remember = () => { try { sessionStorage.setItem('setup_open', JSON.stringify([...open])); } catch { /* ignore */ } };

  let settings = null;
  let settingsErr = null;
  let setup = null;
  let playbook = null;
  const forms = {}; // step id -> { model, views, pb }
  const heads = {}; // step id -> button
  const panels = {};
  const notes = {}; // step id -> { kind, text, lines } kept across a rebuild
  let connectResult = null; // emailingagents connect outcome, kept across a rebuild
  const pollers = new Set();
  let progressHost = null;

  const editable = () => !!(settings && settings.editable);
  const secretsOff = () => !!(settings && !settings.secretsEditable);
  const stopAll = () => { pollers.forEach((p) => p.stop()); pollers.clear(); };
  const anyDirty = () => Object.values(forms).some((f) => f.model.isDirty() || (f.pb && f.pb.text !== f.pb.original));
  const onUnload = (e) => { if (anyDirty()) { e.preventDefault(); e.returnValue = ''; } };
  window.addEventListener('beforeunload', onUnload);
  setLeaveGuard(anyDirty);

  async function loadAll() {
    setup = await api('/admin/setup');
    try { settings = await api('/admin/settings'); settingsErr = null; } catch (e) { if (e.status === 401) throw e; settings = null; settingsErr = e; }
    try { playbook = await api('/admin/playbook'); } catch (e) { if (e.status === 401) throw e; playbook = null; }
  }
  async function loadSetupOnly() { try { setup = await api('/admin/setup'); } catch { /* keep the old one */ } }

  function infoFor(def) {
    const s = (setup.steps || []).find((x) => x.id === def.id);
    if (s) return s;
    const g = findGroup(settings, def.group);
    const fields = g ? g.fields : [];
    const done = def.id === 'leads' ? fields.some((f) => f.isSet && f.type === 'secret') : null;
    return { id: def.id, title: def.title, done, summary: def.id === 'leads' ? (done ? 'Ready for your website form' : 'Add a secret for your website form') : def.summary, details: [], problems: [] };
  }

  // ---------- page ----------
  function render() {
    stopAll();
    Object.keys(forms).forEach((k) => delete forms[k]);
    progressHost = h('div', {});
    paintProgress();
    const notice = disabledNotice(settings);
    mount(body,
      progressHost,
      settingsErr ? h('div', { class: 'msg warn' }, h('b', {}, "Editing isn't available right now. "), settingsErr.message) : null,
      notice ? h('div', { class: 'msg info', id: 'edit-off' }, h('b', {}, notice.reason), h('p', {}, notice.how)) : null,
      h('ol', { class: 'steps-list' }, SETUP_STEPS.map((d, i) => stepItem(d, i + 1))),
      developers());
  }

  function paintProgress() {
    const p = setup.progress || { done: 0, total: 0 };
    const pct = progressPercent(p);
    const fill = h('div', { class: 'pfill' });
    fill.style.width = pct + '%';
    mount(progressHost, h('div', { class: 'progress-card' },
      h('div', { class: 'progress-top' }, h('b', {}, setupProgressText(p)), h('span', { class: 'muted small' }, p.done === p.total ? 'Everything is ready.' : 'Test mode is safe: nothing is sent until you connect a channel.')),
      h('div', { class: 'ptrack', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct), 'aria-label': setupProgressText(p) }, fill)));
  }

  function headKids(def, n) {
    const s = infoFor(def);
    const chipText = s.done === true ? 'Done' : s.done === false ? 'Needs setup' : 'Optional';
    return [
      h('span', { class: 'step-n' + (s.done ? ' done' : ''), 'aria-hidden': 'true' }, s.done ? icon('check', 16) : String(n)),
      h('span', { class: 'step-title' }, h('b', {}, def.title), h('span', { class: 'muted' }, s.summary || '')),
      h('span', { class: 'chip ' + (s.done ? 'good' : 'outline') }, chipText),
      h('span', { class: 'chev', 'aria-hidden': 'true' }, icon('back', 14)),
    ];
  }
  function paintHeads() { SETUP_STEPS.forEach((d, i) => { if (heads[d.id]) mount(heads[d.id], headKids(d, i + 1)); }); }

  function stepItem(def, n) {
    const isOpen = open.has(def.id);
    const panel = h('div', { class: 'step-panel', id: `panel-${def.id}`, hidden: !isOpen });
    panels[def.id] = panel;
    const btn = h('button', { class: 'step-head', type: 'button', id: `head-${def.id}`, 'aria-expanded': String(isOpen), 'aria-controls': `panel-${def.id}`, onclick: () => {
      const now = panel.hidden;
      panel.hidden = !now; btn.setAttribute('aria-expanded', String(now));
      if (now) { open.add(def.id); buildPanel(def); } else { open.delete(def.id); stopAll(); }
      remember();
    } }, headKids(def, n));
    heads[def.id] = btn;
    if (isOpen) buildPanel(def);
    return h('li', { class: 'step' }, btn, panel);
  }

  // ---------- one step ----------
  function buildPanel(def) {
    stopAll();
    const panel = panels[def.id];
    const info = infoFor(def);
    const group = findGroup(settings, def.group);
    const kids = [];
    if (def.id !== 'business' && info.details && info.details.length) kids.push(h('dl', { class: 'kv' }, info.details.map((x) => [h('dt', {}, x.label), h('dd', { class: x.ok === false ? 'warn' : '' }, x.value)])));
    if (info.problems && info.problems.length) kids.push(h('div', { class: 'msg info' }, h('b', {}, 'Still missing'), h('ul', {}, info.problems.map((p) => h('li', {}, p)))));
    if (!group) { kids.push(h('p', { class: 'small muted' }, settingsErr ? 'The form could not load. Reload the page to try again.' : 'Nothing to edit here.')); if (info.how) kids.push(h('p', { class: 'small muted' }, info.how)); mount(panel, kids); return; }

    const form = { model: new FormModel(group.fields), views: new Map(), pb: def.id === 'business' && playbook ? { text: playbook.text || '', original: playbook.text || '' } : null };
    forms[def.id] = form;
    const status = h('div', { class: 'savenote', role: 'status', 'aria-live': 'polite' });
    const saveBtn = h('button', { class: 'btn primary', type: 'submit', disabled: !editable() }, 'Save');
    const fo = { disabled: !editable(), secretsDisabled: secretsOff() };
    const reg = (v, key) => { form.views.set(key, v); return v.el; };
    const plain = (f) => reg(fieldView(f, form.model, { ...fo, canGenerate: f.generated === true && !(f.isSet && f.key === 'UNSUBSCRIBE_SECRET'), onGenerate: async (fl) => { await api('/admin/settings/generate-secret', jsonBody({ key: fl.key })); await loadSetupOnly(); paintHeads(); refreshStatus(); } }), f.key);
    const modeKey = MODE_KEYS[def.id];
    const modeField = group.fields.find((f) => f.key === modeKey && f.type === 'select');
    const dyn = h('div', { class: 'dyn' });
    let dynKeys = [];
    const fieldsOf = (list) => list.map(plain);

    const paintDyn = () => {
      dynKeys.forEach((k) => form.views.delete(k));
      const part = partitionFields(def.id, group.fields, modeField ? form.model.get(modeKey) : null);
      const k = [];
      if (def.id === 'whatsapp') {
        const kind = modeField ? whatsappModeKind(form.model.get(modeKey)) : 'off';
        if (kind === 'off') k.push(h('p', { class: 'muted' }, 'WhatsApp is off. In test mode, messages are only recorded and nothing is sent.'));
        if (kind === 'baileys') k.push(h('div', { class: 'msg warn', role: 'note' }, h('b', {}, 'This breaks WhatsApp\'s rules. '), "A linked phone isn't an official connection, and WhatsApp can ban the number. Use a spare number, never your main one."));
        k.push(fieldsOf(part.main));
        if (kind === 'baileys') k.push(linkArea(def, form, info), part.more.length ? h('details', { class: 'fold' }, h('summary', {}, 'More WhatsApp settings'), fieldsOf(part.more)) : null);
      } else if (def.id === 'email') {
        k.push(fieldsOf(part.main));
      } else k.push(fieldsOf(part.main));
      dynKeys = [...part.main, ...part.more].map((f) => f.key);
      mount(dyn, k);
    };

    if (def.id === 'email') {
      kids.push(connectCard(def, group, info));
      const part = partitionFields('email', group.fields, null);
      kids.push(h('details', { class: 'fold' }, h('summary', {}, 'Use Resend instead'),
        h('p', { class: 'small muted' }, 'Fill these in to send with Resend. Set the email provider to Resend as well.'),
        fieldsOf([part.mode, ...part.resend].filter(Boolean)), part.ea.length ? h('details', { class: 'fold' }, h('summary', {}, 'emailingagents details'), fieldsOf(part.ea)) : null));
      kids.push(dyn);
    } else {
      if (modeField) kids.push(reg(optionCards(modeField, form.model, { disabled: !editable(), onChange: () => { paintDyn(); } }), modeKey));
      kids.push(dyn);
    }
    if (def.id === 'business') kids.push(playbookEditor(form, status));
    if (def.id === 'leads' && !group.fields.some((f) => f.type === 'readonly')) kids.push(leadsHook());
    paintDyn();
    kids.push(h('form', { class: 'savebar', onsubmit: (e) => { e.preventDefault(); saveStep(def, form, saveBtn, status); } }, saveBtn, status));
    if (!editable()) kids.push(h('p', { class: 'hint' }, 'Saving is switched off. ' + ((settings && settings.reason) || '')));
    const n = notes[def.id];
    if (n) renderNote(status, n);
    if (def.id === 'email') kids.push(testForm({ id: 'te', label: 'Send a test email to', type: 'email', placeholder: 'you@example.com', autocomplete: 'email', button: 'Send test email', url: '/admin/setup/test-email', test: state.dry.email === true, testNote: 'Email is in test mode, so a test would only be recorded. Connect email first.', ok: (r) => testResultText(r, `Sent to ${r.to || 'that address'}. It should arrive in a minute. Check spam too.`), valid: (v) => (/^\S+@\S+\.\S+$/.test(v) ? '' : 'Type your email address first.') }));
    if (def.id === 'calls') kids.push(testForm({ id: 'tc', label: 'Your own phone number', type: 'tel', placeholder: '+91 98765 43210', autocomplete: 'tel', button: 'Send test call', url: '/admin/setup/test-call', test: state.dry.voice === true, testNote: 'Calls are in test mode, so a test call would only be recorded. Connect calls first.', hint: "I'll call this number once.", confirm: (v) => `Call ${v} once now?`, ok: (r) => testResultText(r, 'The call is on its way. Pick up to hear it.'), valid: (v) => (looksLikePhone(v) ? '' : 'Type your own phone number with the country code, like +91 98765 43210.') }));
    mount(panel, kids);
  }

  function renderNote(status, n) {
    mount(status, n.text ? h('div', { class: 'msg ' + (n.kind || 'ok') }, n.text) : null, (n.lines || []).map((l) => h('div', { class: 'live-line' + (l.live ? ' on' : '') }, l.text)));
  }

  // ---------- save ----------
  async function saveStep(def, form, btn, status) {
    const pbDirty = form.pb && form.pb.text !== form.pb.original;
    if (!form.model.isDirty() && !pbDirty) { renderNote(status, { kind: 'info', text: 'Nothing has changed.' }); return; }
    const pending = form.model.pendingConfirms();
    let tokens = [];
    if (pending.length) {
      const ok = await dialog({ title: 'Check before you save', text: 'These changes need your OK.', okLabel: 'Save anyway', danger: true, body: h('ul', {}, pending.map((c) => h('li', {}, c.message))) });
      if (!ok) return;
      tokens = pending.map((c) => c.token);
    }
    btn.disabled = true;
    mount(status, h('span', { class: 'muted' }, 'Saving...'));
    let applied = null;
    try {
      if (form.model.isDirty()) {
        const r = await api('/admin/settings', jsonPut(savePayload(form.model, tokens)));
        applied = r && r.applied;
      }
      if (pbDirty) await api('/admin/playbook', jsonPut({ text: form.pb.text }));
    } catch (e) {
      btn.disabled = !editable();
      const errs = e && e.data && Array.isArray(e.data.errors) ? e.data.errors : null;
      if (errs) {
        const { byKey, other } = mapErrors(errs, new Set(form.model.fields.keys()));
        let first = null;
        for (const [k, m] of Object.entries(byKey)) { const v = form.views.get(k); if (v) { v.setError(m); first = first || v; } }
        mount(status, h('div', { class: 'msg error', role: 'alert' }, 'Some values need fixing. Check the fields marked below, then save again.', other.length ? h('ul', {}, other.map((m) => h('li', {}, m))) : null));
        if (first) first.focus();
      } else mount(status, errBox(e));
      return;
    }
    notes[def.id] = { kind: 'ok', text: 'Saved.', lines: appliedLines(applied, appliedChannelsFor(def.id)) };
    await refreshStep(def.id);
  }

  async function refreshStep(id) {
    try { await loadAll(); } catch (e) { if (e.status !== 401) mount(body, errBox(e)); return; }
    paintProgress(); paintHeads();
    const def = SETUP_STEPS.find((d) => d.id === id);
    if (def && panels[id] && !panels[id].hidden) buildPanel(def);
    refreshStatus();
  }

  // ---------- business: playbook ----------
  function playbookEditor(form, status) {
    const pb = form.pb;
    if (!pb) return h('p', { class: 'small muted' }, "The playbook couldn't load.");
    const ta = h('textarea', { id: 'playbook', class: 'playbook', rows: '14', disabled: !editable(), 'aria-describedby': 'pb-help', oninput: (e) => { pb.text = e.target.value; count.textContent = `${pb.text.length} characters`; } });
    ta.value = pb.text;
    const count = h('span', { class: 'hint inline' }, `${pb.text.length} characters`);
    const srcWord = playbook.source === 'saved' ? 'Saved here' : playbook.source === 'file' ? 'Read from the playbook file on the server' : 'No playbook yet';
    const versions = Array.isArray(playbook.versions) ? playbook.versions : [];
    return h('div', { class: 'field' },
      h('label', { for: 'playbook' }, 'Playbook'),
      ta,
      h('div', { class: 'hint', id: 'pb-help' }, 'What you sell, who for, your tone and proof points. The AI writes from this.'),
      h('div', { class: 'row' }, h('span', { class: 'src' }, srcWord), count),
      playbook.source === 'none' ? h('p', { class: 'small muted' }, "The AI needs a playbook before it can write for you. Paste one above and save.") : null,
      versions.length ? h('details', { class: 'fold' }, h('summary', {}, `Earlier versions (${versions.length})`),
        h('ul', { class: 'history' }, versions.map((v) => h('li', {}, h('div', {}, h('span', { class: 'small muted' }, versionWhen(v.at)), h('div', { class: 'small pre' }, String(v.preview || ''))),
          h('button', { class: 'btn', type: 'button', disabled: !editable(), onclick: async () => {
            if (!(await confirmDialog('Restore this version?', 'It replaces the current playbook. The current one stays in the list, so you can switch back.', 'Restore'))) return;
            try { await api('/admin/playbook/restore', jsonBody({ id: v.id })); notes.business = { kind: 'ok', text: 'Restored.', lines: [] }; await refreshStep('business'); } catch (e) { mount(status, errBox(e)); }
          } }, 'Restore')))))
        : null);
  }

  // ---------- email: connect emailingagents ----------
  function connectCard(def, group, info) {
    const suggestion = (settings && settings.publicUrlSuggestion) || (setup && setup.publicUrl) || location.origin;
    const out = h('div', { 'aria-live': 'polite' });
    const disabled = !editable() || secretsOff();
    const key = h('input', { type: 'password', id: 'ea-key', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', disabled, 'aria-describedby': 'ea-key-h', placeholder: 'Paste your admin key' });
    const brand = h('input', { type: 'text', id: 'ea-brand', autocomplete: 'organization', disabled, 'aria-describedby': 'ea-brand-h' });
    const user = h('input', { type: 'text', id: 'ea-user', autocomplete: 'off', disabled, 'aria-describedby': 'ea-user-h' });
    const url = h('input', { type: 'url', id: 'ea-url', autocomplete: 'off', disabled, 'aria-describedby': 'ea-url-h' });
    url.value = suggestion;
    const btn = h('button', { class: 'btn soft', type: 'submit', disabled }, 'Connect emailingagents');
    const show = () => {
      if (!connectResult) { mount(out); return; }
      if (connectResult.error) { mount(out, h('div', { class: 'msg error', role: 'alert' }, connectResult.error, h('p', {}, 'Check the key and the address, then press Connect again.'))); return; }
      const v = connectView(connectResult.data);
      mount(out, h('div', { class: 'msg ' + (v.ok ? (v.live ? 'ok' : 'info') : 'error'), role: v.ok ? 'status' : 'alert' }, h('b', {}, v.headline), v.next ? h('p', {}, v.next) : null),
        h('ul', { class: 'conn-steps' }, v.steps.map((s) => h('li', { class: s.status }, h('span', { class: 'chip ' + (s.status === 'done' ? 'good' : s.status === 'failed' ? 'danger' : 'outline') }, s.word), h('span', {}, h('b', {}, s.name), s.detail ? h('span', { class: 'muted' }, ' ' + s.detail) : null)))));
    };
    show();
    const live = state.dry.email === false;
    return h('form', { class: 'connect-card', onsubmit: async (e) => {
      e.preventDefault();
      const vals = { adminKey: key.value, brand: brand.value, username: user.value, publicUrl: url.value };
      const p = connectProblem(vals);
      if (p) { connectResult = { error: p }; show(); return; }
      btn.disabled = true; connectResult = null; mount(out, loading('Connecting. This can take a few seconds...'));
      try {
        const r = await api('/admin/settings/email/connect', jsonBody(connectBody(vals)));
        key.value = ''; connectResult = { data: r };
      } catch (err) { key.value = ''; connectResult = { error: (err && err.message) || "Couldn't connect." }; }
      show(); btn.disabled = disabled;
      await loadAll().catch(() => {}); paintProgress(); paintHeads(); refreshStatus();
    } },
    h('div', { class: 'cc-head' }, h('h3', {}, 'Connect emailingagents'), h('span', { class: 'chip accent-soft' }, 'Recommended')),
    h('p', { class: 'muted' }, 'This creates a sending inbox and links replies back to this app, in one go.'),
    live ? h('p', { class: 'small' }, h('b', {}, 'Email is live. '), info.details && (info.details.find((x) => x.label === 'Sending address') || {}).value ? `Sending from ${info.details.find((x) => x.label === 'Sending address').value}.` : '') : h('p', { class: 'small muted' }, 'Email is in test mode: nothing is sent yet.'),
    h('div', { class: 'field' }, h('label', { for: 'ea-key' }, 'emailingagents admin key'), key, h('div', { class: 'hint', id: 'ea-key-h' }, "Used once to set things up. We don't store it.")),
    h('div', { class: 'formgrid' },
      h('div', { class: 'field' }, h('label', { for: 'ea-brand' }, 'Brand name'), brand, h('div', { class: 'hint', id: 'ea-brand-h' }, 'Shown to people who get your email.')),
      h('div', { class: 'field' }, h('label', { for: 'ea-user' }, 'Inbox name (optional)'), user, h('div', { class: 'hint', id: 'ea-user-h' }, "The part before the @. Leave it blank and we'll pick one."))),
    h('div', { class: 'field' }, h('label', { for: 'ea-url' }, 'Public address of this server'), url, h('div', { class: 'hint', id: 'ea-url-h' }, 'Where emailingagents sends replies. It has to be reachable from the internet.')),
    secretsOff() ? h('p', { class: 'hint' }, "Connecting is switched off on this server because it can't save secrets.") : null,
    h('div', { class: 'actions' }, btn), out);
  }

  // ---------- generic test forms (email and calls) ----------
  function testForm(o) {
    const inp = h('input', { type: o.type, id: `${o.id}-to`, placeholder: o.placeholder, autocomplete: o.autocomplete, 'aria-describedby': o.hint ? `${o.id}-h` : null });
    const out = h('div', { 'aria-live': 'polite' });
    const go = h('button', { class: 'btn', type: 'submit', disabled: o.test }, o.button);
    return h('form', { class: 'testbox', onsubmit: async (e) => {
      e.preventDefault();
      mount(out);
      const v = inp.value.trim();
      const bad = o.valid(v);
      if (bad) { out.append(h('div', { class: 'msg error', role: 'alert' }, bad)); return; }
      if (o.confirm && !(await confirmDialog('Send a test call?', o.confirm(v) + " I'll call this number once.", 'Call me'))) return;
      go.disabled = true;
      try { const r = await api(o.url, jsonBody({ to: v })); out.append(h('div', { class: 'msg ok', role: 'status' }, o.ok(r || {}))); }
      catch (err) { if (err.status !== 401) out.append(errBox(err)); }
      go.disabled = o.test;
    } },
    h('label', { for: `${o.id}-to` }, o.label), h('div', { class: 'row' }, inp, go),
    o.hint ? h('div', { class: 'hint', id: `${o.id}-h` }, o.hint) : null,
    o.test ? h('p', { class: 'small muted' }, o.testNote) : null, out);
  }

  // ---------- whatsapp: link a phone ----------
  function linkArea(def, form, info) {
    const modeField = form.model.fields.get(MODE_KEYS.whatsapp);
    const savedKind = whatsappModeKind(modeField && modeField.value);
    const statusBox = h('div', {});
    const qrBox = h('div', { class: 'qrpanel', 'aria-live': 'polite' });
    const showStatus = (s) => {
      const v = waStatusView(s);
      mount(statusBox, h('dl', { class: 'kv' }, h('dt', {}, 'Connection'), h('dd', {}, v.connection), v.limit ? [h('dt', {}, 'Daily limit'), h('dd', {}, v.limit)] : null,
        h('dt', {}, 'Sending'), h('dd', { class: v.paused ? 'warn' : '' }, v.paused ? `Paused. ${v.pausedWhy}` : state.paused ? 'Paused by the pause switch' : 'Allowed')));
    };
    const poller = createQrPoller({
      getStatus: () => api('/admin/whatsapp/status'),
      getQr: () => api('/admin/whatsapp/qr'),
      isHidden: () => document.hidden,
      onUpdate: (u) => {
        if (u.status) showStatus(u.status);
        if (u.kind === 'connected') { mount(qrBox, h('div', { class: 'msg ok', role: 'status' }, 'WhatsApp is linked. Keep the phone online.')); loadSetupOnly().then(() => { paintProgress(); paintHeads(); }); refreshStatus(); }
        else if (u.kind === 'qr') {
          const img = h('img', { alt: 'WhatsApp link code. Scan it with the WhatsApp app.', width: '200', height: '200', src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(u.svg) });
          mount(qrBox, h('div', { class: 'qrrow' }, h('div', { class: 'qrbox' }, img),
            h('ol', { class: 'plain-steps' }, h('li', {}, 'On the phone with this number, open WhatsApp and go to Linked devices.'), h('li', {}, 'Tap Link a device.'), h('li', {}, 'Point the camera at this code. It changes every 20 seconds or so.'))));
        } else if (u.kind === 'logged_out') mount(qrBox, h('div', { class: 'msg error', role: 'alert' }, 'WhatsApp logged this phone out. Press Connect to get a new code.'));
        else if (u.kind === 'connecting') mount(qrBox, h('p', { class: 'muted' }, 'Waiting for WhatsApp to show a code. This can take up to a minute...'));
        else if (u.kind === 'timeout') mount(qrBox, h('div', { class: 'msg info' }, 'Stopped waiting after 10 minutes. Press Connect to try again.'));
        else if (u.kind === 'error') mount(qrBox, errBox(u.error));
        else mount(qrBox, h('p', { class: 'muted' }, 'Not connected yet. Press Connect to get a code.'));
      },
    });
    pollers.add(poller);
    const canLink = editable() && savedKind === 'baileys';
    const connect = h('button', { class: 'btn soft', type: 'button', disabled: !canLink, onclick: async () => {
      connect.disabled = true;
      try { await api('/admin/settings/whatsapp/connect', jsonBody({})); poller.start(); } catch (e) { if (e.status !== 401) mount(qrBox, errBox(e)); }
      connect.disabled = !canLink;
    } }, 'Connect WhatsApp');
    const disconnect = h('button', { class: 'btn quiet danger', type: 'button', disabled: !canLink, onclick: async () => {
      if (!(await confirmDialog('Disconnect this phone?', "This logs the phone out of this app and clears the saved link. Messages stop until you scan a new code.", 'Disconnect', true))) return;
      try { await api('/admin/settings/whatsapp/disconnect', jsonBody({})); poller.stop(); notes.whatsapp = { kind: 'ok', text: 'Disconnected. The saved link is cleared.', lines: [] }; await refreshStep('whatsapp'); } catch (e) { if (e.status !== 401) mount(qrBox, errBox(e)); }
    } }, 'Disconnect');
    api('/admin/whatsapp/status').then(showStatus).catch(() => {});
    if (canLink && info.pairing) poller.start();
    return h('div', { class: 'wa-link' }, statusBox,
      canLink ? null : h('p', { class: 'small muted' }, 'Save the linked phone choice first, then connect.'),
      h('div', { class: 'actions' }, connect, disconnect), qrBox);
  }

  // ---------- lead sources ----------
  function leadsHook() {
    const w = (setup.webhooks || []).find((x) => x.path === '/webhooks/leads');
    if (!w) return null;
    return h('div', {}, copyRow('Address to send leads to', webhookUrl(setup.publicUrl, location.origin, w.path), 'hook-leads'), w.note ? h('p', { class: 'hint' }, w.note) : null);
  }

  function developers() {
    return h('details', { class: 'fold dev' }, h('summary', {}, 'For developers: webhook addresses'),
      h('p', { class: 'small muted' }, 'Paste these into the other service. Keep secrets out of screenshots.'),
      h('ul', { class: 'hooks' }, (setup.webhooks || []).map((w, i) => h('li', {}, h('div', {}, h('b', {}, w.label), w.note ? h('div', { class: 'small muted' }, w.note) : null), copyRow(`Address for ${w.label}`, webhookUrl(setup.publicUrl, location.origin, w.path), `dev-hook-${i}`)))),
      setup.publicUrl ? null : h('p', { class: 'small muted' }, "PUBLIC_URL isn't set on the server, so these use the address you opened this page on."));
  }

  every(30000, async () => { if (!pollers.size || [...pollers].every((p) => !p.running)) { await loadSetupOnly(); if (progressHost) { paintProgress(); paintHeads(); } } });
  onLeave(() => { stopAll(); window.removeEventListener('beforeunload', onUnload); setLeaveGuard(null); });
  try { await loadAll(); } catch (e) { if (e.status !== 401) mount(body, errBox(e)); return; }
  render();
}
