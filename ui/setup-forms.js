// DOM builders for the editable Setup forms. Every outside string goes in through h() (text nodes), never as HTML.
// A secret input is never given a value: it only holds what the person is typing right now.
import { h, mount, icon, toast, confirmDialog } from './dom.js';
import { optionView, sourceLabel } from './setup-lib.js';

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied.'); } catch { toast("Couldn't copy. Select the text and copy it yourself.", 'error'); }
}

/** A read-only value with a Copy button. */
export function copyRow(label, value, id) {
  return h('div', { class: 'field' },
    h('label', { for: id }, label),
    h('div', { class: 'copyrow' },
      h('input', { type: 'text', id, readonly: true, value: String(value ?? ''), 'aria-label': label }),
      h('button', { class: 'btn', type: 'button', 'aria-label': `Copy ${label}`, onclick: () => copyText(String(value ?? '')) }, icon('copy', 15), 'Copy')));
}

const put = (el, ...kids) => { kids.forEach((k) => { if (k) el.append(k); }); };

/**
 * One field, built from what the API says it is. Returns { el, setError, focus }.
 * o: { disabled, secretsDisabled, canGenerate, onGenerate(field) -> Promise, onChange() }
 */
export function fieldView(field, model, o = {}) {
  const id = `f-${field.key}`;
  const errEl = h('div', { class: 'field-err', id: `${id}-err`, role: 'alert', hidden: true });
  const helpId = `${id}-help`;
  const srcText = sourceLabel(field.source);
  const wrap = h('div', { class: 'field', 'data-key': field.key });
  let focusEl = null;
  const changed = () => { errEl.hidden = true; errEl.textContent = ''; if (focusEl) focusEl.removeAttribute('aria-invalid'); o.onChange && o.onChange(field.key); };
  const describedBy = [field.help ? helpId : null, `${id}-err`].filter(Boolean).join(' ');
  const help = field.help ? h('div', { class: 'hint', id: helpId }, field.help) : null;
  const src = srcText && field.type !== 'secret' ? h('span', { class: 'src' }, srcText) : null;
  const common = () => ({ id, 'aria-describedby': describedBy, disabled: !!o.disabled });

  if (field.type === 'readonly') {
    return { el: copyRow(field.label, field.value, id), setError() {}, focus() {} };
  }

  if (field.type === 'bool') {
    const cb = h('input', { type: 'checkbox', ...common(), checked: model.get(field.key) === true, onchange: (e) => { model.set(field.key, e.target.checked); changed(); } });
    focusEl = cb;
    put(wrap, h('label', { class: 'check', for: id }, cb, h('span', {}, field.label)), help, src, errEl);
  } else if (field.type === 'secret') {
    const area = h('div', { class: 'secret-area' });
    let replacing = false;
    const paint = () => {
      const noEdit = o.disabled || o.secretsDisabled;
      const gen = o.canGenerate && !noEdit ? h('button', { class: 'btn', type: 'button', onclick: async () => {
        if (field.isSet && !(await confirmDialog('Generate a new secret?', 'The old one stops working. Anything that still uses it needs the new one.', 'Generate', true))) return;
        try { await o.onGenerate(field); field.isSet = true; field.source = 'saved'; model.undo(field.key); replacing = false; paint(); } catch (e) { errEl.textContent = (e && e.message) || "Couldn't generate a secret."; errEl.hidden = false; }
      } }, field.isSet ? 'Generate a new one' : 'Generate one for me') : null;
      if (model.isCleared(field.key)) {
        mount(area, h('div', { class: 'secret-row' }, h('span', { class: 'chip outline' }, 'Will be removed'), h('span', { class: 'hint inline' }, 'It is removed when you save.'),
          h('button', { class: 'btn quiet', type: 'button', onclick: () => { model.undo(field.key); paint(); changed(); } }, 'Undo')));
        return;
      }
      if (field.isSet && !replacing) {
        mount(area, h('div', { class: 'secret-row' }, h('span', { class: 'chip good' }, icon('check', 12), 'Saved'), srcText ? h('span', { class: 'src' }, srcText) : null,
          h('button', { class: 'btn', type: 'button', disabled: noEdit, 'aria-label': `Replace ${field.label}`, onclick: () => { replacing = true; paint(); if (focusEl) focusEl.focus(); } }, 'Replace'),
          h('button', { class: 'btn quiet danger', type: 'button', disabled: noEdit, 'aria-label': `Clear ${field.label}`, onclick: async () => {
            if (await confirmDialog(`Clear ${field.label}?`, 'This removes the saved value. Whatever uses it stops working until you add a new one.', 'Clear', true)) { model.clearSecret(field.key); paint(); changed(); }
          } }, 'Clear'), gen));
        return;
      }
      const input = h('input', { type: 'password', ...common(), disabled: noEdit, autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: field.placeholder || (field.isSet ? 'Paste the new value' : 'Paste it here'),
        oninput: (e) => { model.set(field.key, e.target.value); changed(); } });
      focusEl = input;
      mount(area, h('div', { class: 'secret-row' }, input,
        field.isSet ? h('button', { class: 'btn quiet', type: 'button', onclick: () => { model.undo(field.key); replacing = false; paint(); changed(); } }, 'Keep the saved one') : null, gen));
    };
    put(wrap, h('label', { for: id }, field.label), area, help, o.secretsDisabled ? h('div', { class: 'hint' }, "Secrets can't be saved from here on this server. Set this one in the server file.") : null, errEl);
    paint();
    return { el: wrap, setError: (m) => { errEl.textContent = m; errEl.hidden = false; }, focus: () => focusEl && focusEl.focus() };
  } else if (field.type === 'select') {
    const opts = (field.options || []).map((x) => optionView(field.key, x));
    const cur = model.get(field.key);
    const sel = h('select', { ...common(), onchange: (e) => { model.set(field.key, e.target.value); changed(); } },
      cur === '' || !opts.some((x) => x.value === cur) ? h('option', { value: '' }, 'Choose one') : null,
      opts.map((x) => h('option', { value: x.value, selected: x.value === cur }, x.label)));
    focusEl = sel;
    put(wrap, h('label', { for: id }, field.label), sel, help, src, errEl);
  } else if (field.type === 'longtext') {
    const ta = h('textarea', { ...common(), rows: '5', placeholder: field.placeholder, oninput: (e) => { model.set(field.key, e.target.value); changed(); } });
    ta.value = model.get(field.key);
    focusEl = ta;
    put(wrap, h('label', { for: id }, field.label), ta, help, src, errEl);
  } else {
    const type = field.type === 'number' ? 'number' : field.type === 'url' ? 'url' : field.type === 'date' ? 'date' : 'text';
    const inp = h('input', { type, ...common(), min: field.min, max: field.max, placeholder: field.placeholder, autocomplete: 'off', oninput: (e) => { model.set(field.key, e.target.value); changed(); } });
    inp.value = model.get(field.key);
    focusEl = inp;
    put(wrap, h('label', { for: id }, field.label), inp, help, src, errEl);
  }
  return { el: wrap, setError: (m) => { errEl.textContent = m; errEl.hidden = false; if (focusEl) focusEl.setAttribute('aria-invalid', 'true'); }, focus: () => focusEl && focusEl.focus() };
}

/** Radio cards for a select field (approval mode, WhatsApp mode, call provider). */
export function optionCards(field, model, o = {}) {
  const name = `opt-${field.key}`;
  const cur = model.get(field.key);
  const err = h('div', { class: 'field-err', role: 'alert', hidden: true });
  const el = h('fieldset', { class: 'field', 'data-key': field.key },
    h('legend', {}, field.label),
    (field.options || []).map((x) => {
      const v = optionView(field.key, x);
      return h('label', { class: 'radio' }, h('input', { type: 'radio', name, value: v.value, checked: v.value === cur, disabled: !!o.disabled, onchange: () => { model.set(field.key, v.value); err.hidden = true; o.onChange && o.onChange(v.value); } }),
        h('span', {}, h('b', {}, v.label), v.desc));
    }),
    field.help ? h('div', { class: 'hint' }, field.help) : null,
    sourceLabel(field.source) ? h('span', { class: 'src' }, sourceLabel(field.source)) : null, err);
  return { el, setError: (m) => { err.textContent = m; err.hidden = false; }, focus: () => { const r = el.querySelector && el.querySelector('input'); r && r.focus(); } };
}
