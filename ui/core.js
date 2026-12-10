// Shared client state and the one fetch wrapper. No framework, no storage except the tab's own session token.
import { testModeText } from './lib.js';

const TOKEN_KEY = 'gtm_admin_token';
let token = null;
try { token = sessionStorage.getItem(TOKEN_KEY); } catch { /* storage blocked */ }

export const state = { tz: 'Asia/Kolkata', dry: {}, paused: false, needsYou: 0, aiConfigured: false };
const statusListeners = [];
let logoutHandler = () => {};

export const getToken = () => token;
export function setToken(t) {
  token = t;
  try { if (t) sessionStorage.setItem(TOKEN_KEY, t); else sessionStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
}
export const onStatus = (fn) => { statusListeners.push(fn); };
export const onLogout = (fn) => { logoutHandler = fn; };

export class ApiError extends Error {
  constructor(msg, status, data) { super(msg); this.status = status; this.data = data || null; }
}

export async function api(path, opts = {}) {
  let res;
  try {
    res = await fetch(path, { method: opts.method || 'GET', headers: { authorization: 'Bearer ' + token, ...(opts.headers || {}) }, body: opts.body });
  } catch {
    throw new ApiError("Can't reach the server. Check your connection and try again.", 0);
  }
  if (res.status === 401) { logoutHandler('Your session ended or the token changed. Sign in again.'); throw new ApiError('Signed out', 401); }
  let data = null;
  try { data = await res.json(); } catch { /* not json */ }
  if (!res.ok) throw new ApiError((data && (data.error || data.message)) || `Something went wrong (error ${res.status}). Try again.`, res.status, data);
  return data;
}
export const jsonBody = (o) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(o) });
export const jsonPut = (o) => ({ method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(o) });

// A screen with unsaved edits registers a function here; the shell asks it before leaving the screen.
let leaveGuard = null;
export const setLeaveGuard = (fn) => { leaveGuard = fn; };
export const hasUnsavedChanges = () => { try { return !!(leaveGuard && leaveGuard()); } catch { return false; } };

/** Reload the small status block (test mode flags, pause, the Today badge count) and tell the shell. */
export async function refreshStatus() {
  try {
    const s = await api('/admin/status');
    if (s.timezone) state.tz = s.timezone;
    state.dry = s.dryRun || {};
    state.paused = !!s.paused;
    state.needsYou = Number(s.needsYou) || 0;
    state.aiConfigured = !!s.aiConfigured;
    statusListeners.forEach((f) => f(state, testModeText(state.dry)));
    return s;
  } catch { return null; }
}
