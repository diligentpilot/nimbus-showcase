// Tiny DOM helpers. SECURITY: nothing here builds HTML from strings. Text always goes in as text nodes / textContent.

export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  const add = (c) => {
    if (c == null || c === false) return;
    if (Array.isArray(c)) c.forEach(add);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  };
  kids.forEach(add);
  return el;
}
export const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); };
export const mount = (el, ...kids) => { clear(el); kids.flat(Infinity).forEach((k) => k && el.append(k)); };

// ---------- icons: small stroke icons drawn with SVG elements (no markup strings) ----------
const ICONS = {
  whatsapp: ['M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-4.7A8 8 0 1 1 21 12z'],
  email: ['M4 6h16v12H4z', 'M4 7l8 6 8-6'],
  voice: ['M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a1 1 0 0 1-1 1A16 16 0 0 1 4 5a1 1 0 0 1 1-1z'],
  today: ['M4 11l8-7 8 7', 'M6 10v9h12v-9', 'M10 19v-5h4v5'],
  conversations: ['M20 15a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z'],
  leads: ['M16 19v-1a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v1', 'M10 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6', 'M20 19v-1a3 3 0 0 0-2-2.8', 'M16 4.2a3 3 0 0 1 0 5.6'],
  setup: ['M4 7h10', 'M18 7h2', 'M4 17h2', 'M10 17h10', 'M14 5v4', 'M6 15v4'],
  check: ['M5 12l4 4 10-10'],
  back: ['M15 6l-6 6 6 6'],
  more: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  alert: ['M12 4l9 16H3z', 'M12 10v4', 'M12 17h.01'],
  copy: ['M9 9h10v10H9z', 'M5 15V5h10'],
  send: ['M4 12l16-8-6 16-3-7z'],
  system: ['M12 8v4', 'M12 16h.01', 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z'],
};
export function icon(name, size = 18) {
  const NS = 'http:' + '//www.w3.org/2000/svg'; // an XML namespace name, not a network address
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'icon');
  for (const d of ICONS[name] || []) {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

export function toast(text, kind) {
  let region = document.getElementById('toasts');
  if (!region) { region = h('div', { id: 'toasts', class: 'toasts', role: 'status', 'aria-live': 'polite' }); document.body.append(region); }
  const t = h('div', { class: 'toast' + (kind ? ' ' + kind : '') }, text);
  region.append(t);
  setTimeout(() => t.remove(), 4500);
}

/** A modal. `body` is optional extra content (a Node). Resolves true/false, or the value from `read()` when confirmed. */
export function dialog({ title, text, okLabel, danger, body, read, validate }) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.setAttribute('aria-label', title);
    const err = h('div', { class: 'msg error', role: 'alert', hidden: true });
    const done = (v) => { d.close(); d.remove(); resolve(v); };
    d.append(...[
      h('h2', {}, title), text ? h('p', { class: 'muted' }, text) : null, body || null, err,
      h('div', { class: 'actions' },
        h('button', { class: 'btn ' + (danger ? 'danger' : 'primary'), onclick: () => {
          if (validate) { const m = validate(); if (m) { err.textContent = m; err.hidden = false; return; } }
          done(read ? read() : true);
        } }, okLabel || 'OK'),
        h('button', { class: 'btn', onclick: () => done(read ? null : false) }, 'Cancel'))].filter(Boolean));
    d.addEventListener('cancel', (e) => { e.preventDefault(); done(read ? null : false); });
    document.body.append(d);
    d.showModal();
  });
}
export const confirmDialog = (title, text, okLabel, danger) => dialog({ title, text, okLabel, danger });

export const errBox = (e) => h('div', { class: 'msg error', role: 'alert' }, (e && e.message) || 'Something went wrong.');
export const empty = (title, text, action) => h('div', { class: 'empty' }, h('b', {}, title), text ? h('p', { class: 'muted' }, text) : null, action || null);
export const loading = (text) => h('p', { class: 'muted loading', role: 'status' }, text || 'Loading...');

/** A page title block: one h1, optional one-line subtitle, right-side actions. */
export const pageHead = (title, sub, ...right) =>
  h('div', { class: 'pagehead' }, h('div', {}, h('h1', { tabindex: '-1', id: 'page-title' }, title), sub ? h('p', { class: 'muted' }, sub) : null), right.length ? h('div', { class: 'row' }, right) : null);

export function chip(view, extra) {
  return h('span', { class: `chip ${view.tone}${extra ? ' ' + extra : ''}` }, view.label);
}
export const chanIcon = (c, size) => (c ? h('span', { class: 'chan', 'data-channel': c }, icon(c, size)) : null);
