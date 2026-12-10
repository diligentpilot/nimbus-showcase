// Operator UI shell: sign-in, navigation, routing. Vanilla JS, no framework, no build step, no external libraries.
// SECURITY: replies, transcripts and research text are written by outsiders. No file here builds HTML from strings;
// all text goes in through textContent / text nodes (a test scans the source).
import { api, getToken, setToken, state, onStatus, onLogout, refreshStatus, hasUnsavedChanges, setLeaveGuard } from './core.js';
import { h, mount, icon, loading, errBox, confirmDialog } from './dom.js';
import { needsBadgeLabel } from './lib.js';
import { todayPage } from './today.js';
import { conversationsPage } from './conversations.js';
import { leadsPage } from './leads.js';
import { setupPage } from './setup.js';
import { detailsPage } from './details.js';

const root = document.getElementById('root');
let content = null;
let banner = null;
let badge = null;
let statusTimer = null;
let cleanups = [];

// The four screens, plus Details (secondary, reached from Today, not in the navigation).
const NAV = [['today', 'Today', 'today'], ['conversations', 'Conversations', 'conversations'], ['leads', 'Leads', 'leads'], ['setup', 'Setup', 'setup']];
const PAGES = { today: todayPage, conversations: conversationsPage, leads: leadsPage, setup: setupPage, details: detailsPage };
// Old addresses (bookmarks, links in old messages) land on the right new place.
const REDIRECTS = {
  dashboard: '#/details', handoffs: '#/conversations?status=needs_you', approvals: '#/conversations?status=waiting_ok',
  upload: '#/leads', whatsapp: '#/setup', connect: '#/setup', ask: '#/details/ask',
};
const TITLES = { today: 'Today', conversations: 'Conversations', leads: 'Leads', setup: 'Setup', details: 'Details' };

function logout(message) {
  setToken(null);
  cleanups.forEach((f) => { try { f(); } catch { /* ignore */ } }); cleanups = [];
  if (statusTimer) clearInterval(statusTimer);
  showLogin(message);
}
onLogout(logout);

function showLogin(message) {
  const input = h('input', { type: 'password', id: 'tok', autocomplete: 'off', required: true, 'aria-describedby': 'tokhint' });
  const msg = h('div', { 'aria-live': 'polite' });
  if (message) msg.append(h('div', { class: 'msg info' }, message));
  const btn = h('button', { class: 'btn primary wide', type: 'submit' }, 'Sign in');
  const form = h('form', {
    class: 'login-card',
    onsubmit: async (ev) => {
      ev.preventDefault();
      const t = input.value.trim();
      if (!t) return;
      btn.disabled = true;
      mount(msg);
      try {
        const res = await fetch('/admin/status', { headers: { authorization: 'Bearer ' + t } });
        if (res.status === 401) msg.append(h('div', { class: 'msg error', role: 'alert' }, "That token wasn't accepted. Check it and try again. It's the ADMIN_TOKEN set on the server."));
        else if (res.status === 503) msg.append(h('div', { class: 'msg error', role: 'alert' }, "Admin access is switched off on the server because ADMIN_TOKEN isn't set. Ask your technical person to set it."));
        else if (!res.ok) msg.append(h('div', { class: 'msg error', role: 'alert' }, `The server answered with an error (${res.status}). Try again in a moment.`));
        else { setToken(t); startApp(); return; }
      } catch {
        msg.append(h('div', { class: 'msg error', role: 'alert' }, "Can't reach the server. Check your connection and try again."));
      }
      btn.disabled = false;
    },
  },
  h('h1', {}, 'Outreach'),
  h('p', { class: 'muted' }, 'Sign in to see who needs you, reply to people and check on your channels.'),
  h('div', { class: 'field' }, h('label', { for: 'tok' }, 'Admin token'), input,
    h('div', { class: 'hint', id: 'tokhint' }, "The secret your technical person set up. It's kept only in this browser tab.")),
  msg, btn);
  document.title = 'Sign in - Outreach';
  mount(root, h('main', { class: 'login', id: 'main' }, form));
  input.focus();
}

function startApp() {
  badge = h('span', { class: 'badge', hidden: true });
  const links = NAV.map(([id, label, ic]) => h('a', { href: '#/' + id, 'data-id': id, class: 'navlink' }, icon(ic, 20), h('span', { class: 'navlabel' }, label), id === 'today' ? badge : null));
  content = h('main', { id: 'main', tabindex: '-1' });
  banner = h('div', { class: 'banner', role: 'status', hidden: true });
  mount(root, h('div', { class: 'shell' },
    h('header', { class: 'side' },
      h('div', { class: 'brandrow' }, h('span', { class: 'brand' }, 'Outreach'),
        h('button', { class: 'btn quiet signout', type: 'button', onclick: () => logout('You are signed out.') }, 'Sign out')),
      h('nav', { class: 'nav', 'aria-label': 'Main' }, links)),
    h('div', { class: 'mainwrap' }, banner, content)));
  onStatus((s, testText) => {
    badge.textContent = String(s.needsYou);
    badge.hidden = !s.needsYou;
    badge.setAttribute('aria-label', needsBadgeLabel(s.needsYou));
    mount(banner, testText ? [h('span', {}, testText + ' '), h('a', { href: '#/setup' }, 'Finish setup')] : null);
    banner.hidden = !testText;
  });
  refreshStatus();
  if (statusTimer) clearInterval(statusTimer);
  statusTimer = setInterval(() => { if (!document.hidden) refreshStatus(); }, 30000);
  route();
}

function parseHash() {
  const raw = (location.hash || '#/today').replace(/^#\/?/, '');
  const [path, qs] = raw.split('?');
  const parts = path.split('/').filter(Boolean);
  return { id: parts[0] || 'today', parts, query: new URLSearchParams(qs || '') };
}

function route() {
  if (!getToken() || !content) return;
  const r = parseHash();
  if (r.id === 'leads' && r.parts[1]) { location.replace('#/conversations/' + r.parts[1]); return; } // old lead page
  if (REDIRECTS[r.id]) { location.replace(REDIRECTS[r.id]); return; }
  const id = PAGES[r.id] ? r.id : 'today';
  cleanups.forEach((f) => { try { f(); } catch { /* ignore */ } }); cleanups = [];
  content.classList.remove('fill');
  document.querySelectorAll('.navlink').forEach((a) => { if (a.dataset.id === id) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  mount(content, loading());
  content.scrollTo(0, 0);
  const every = (ms, fn) => { const t = setInterval(() => { if (!document.hidden) fn(); }, ms); cleanups.push(() => clearInterval(t)); };
  const onLeave = (fn) => cleanups.push(fn);
  const rt = { leadId: id === 'conversations' && r.parts[1] ? decodeURIComponent(r.parts[1]) : null, sub: r.parts[1] || null, query: r.query };
  document.title = `${TITLES[id]} - Outreach`;
  Promise.resolve(PAGES[id](content, rt, every, onLeave))
    .then(() => { const t = document.getElementById('page-title'); if (t && id !== 'conversations') t.focus({ preventScroll: true }); })
    .catch((e) => { if (e.status !== 401) mount(content, errBox(e)); });
}
// Leaving a screen with unsaved edits asks first. If the person stays, the address goes back to where it was.
let currentHash = location.hash;
let reverting = false;
window.addEventListener('hashchange', async () => {
  if (reverting) { reverting = false; return; }
  if (hasUnsavedChanges()) {
    const leave = await confirmDialog('Leave without saving?', 'You have changes that are not saved yet. If you leave now, they are lost.', 'Leave', true);
    if (!leave) { reverting = true; location.hash = currentHash; return; }
    setLeaveGuard(null);
  }
  currentHash = location.hash;
  route();
});

// ---------- boot ----------
if (getToken()) startApp(); else showLogin();
