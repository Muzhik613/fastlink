// "Leave site?" guard (fb#42). A page with unsaved state (a login form, Teams, Costco, WhatsApp
// Web) asks for a beforeunload prompt, and Chrome shows it when a move FastLink made unloads the
// page: the user then has to click "Leave" for something they never did, and until they do the tab
// hangs (every later call on it answers tab_stuck).
//
// Rule: while FastLink is acting on a tab, a beforeunload dialog on that tab is FastLink's doing
// and is answered "Leave" over CDP (Page.javascriptDialogOpening → Page.handleJavaScriptDialog),
// however the page asks. "Acting" = fast_nav / fast_close until the move settled, and every
// in-page action that can make the page navigate (GUARDED_ACTIONS: a click on a link or app
// button, a key press, fast_evaluate with its in-page waits) for its whole run plus GRACE_MS, for
// a navigation the page starts a moment later (Teams reloaded after a Calendar click, alex-mac
// 12-01 20:20). The user's own navigations and closes outside those windows are never answered.
//
// The debugger is attached only for the window (input.js `transient` session) and detached after
// it, so Chrome's "debugging this browser" bar shows no longer than the action. A tab whose
// session a coordinate / screenshot call holds keeps it. Needs "Advanced control"; without it, or
// with DevTools open on the tab, the move runs unguarded.
import { cdp, releaseTransient } from './input.js';

export const GUARDED_ACTIONS = new Set(['fast_click', 'fast_click_xy', 'fast_key_press', 'fast_type', 'fast_select_option', 'fast_evaluate']);
export const GRACE_MS = 3000;

const windows = new Map();   // tabId -> open guard windows on it (calls overlap)

try {
  chrome.debugger.onEvent.addListener((src, method, params) => {
    if (method !== 'Page.javascriptDialogOpening' || params?.type !== 'beforeunload') return;
    if (!windows.get(src.tabId)) return;
    chrome.debugger.sendCommand({ tabId: src.tabId }, 'Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
  });
} catch { /* node tests */ }

// A CDP call must never hold up the move it guards: each gets CDP_WAIT_MS.
const CDP_WAIT_MS = 2000;
const bounded = (p) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('cdp timeout')), CDP_WAIT_MS))]);

// Open a window on the tab. `answerPending`: a prompt already up on it (an earlier move, or the
// user's own, left unanswered) is answered first; only for a navigate / close, which moves the
// page away anyway.
export async function openGuard(tabId, { answerPending = false } = {}) {
  windows.set(tabId, (windows.get(tabId) || 0) + 1);
  if (answerPending) {
    try { await bounded(cdp(tabId, 'Page.handleJavaScriptDialog', { accept: true }, { transient: true })); } catch { /* none showing */ }
  }
  try { await bounded(cdp(tabId, 'Page.enable', {}, { transient: true })); }
  catch { /* advanced control off, another debugger on the tab, restricted page: unguarded */ }
}

// Close it after graceMs; the last window closing on a tab detaches a transient session.
export function closeGuard(tabId, graceMs = 0) {
  const done = () => {
    const n = (windows.get(tabId) || 1) - 1;
    if (n > 0) { windows.set(tabId, n); return; }
    windows.delete(tabId);
    releaseTransient(tabId).catch(() => {});
  };
  if (graceMs > 0) setTimeout(done, graceMs); else done();
}

// An in-page action that can navigate, guarded for its run + GRACE_MS.
export async function guarded(action, tabId, run) {
  if (!GUARDED_ACTIONS.has(action) || typeof tabId !== 'number') return run();
  await openGuard(tabId);
  try { return await run(); } finally { closeGuard(tabId, GRACE_MS); }
}
