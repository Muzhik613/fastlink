// "Leave site?" guard (fb#42). A page with unsaved state (a login form, Teams, Costco, WhatsApp
// Web) asks for a beforeunload prompt, and Chrome shows it when FastLink navigates or closes that
// tab: the user then has to click "Leave" for a move they never made, and until they do the tab
// hangs (every later call on it answers tab_stuck).
//
// Chrome's own dialog route: while FastLink is navigating / closing a tab, a beforeunload dialog on
// that tab is answered "Leave" over CDP (Page.javascriptDialogOpening → Page.handleJavaScriptDialog).
// It holds however the page asks (0.4.53 patched the page's JS instead and missed WhatsApp Web:
// alex-mac 12-01 19:36). The user's own navigations and closes are never answered: only a tab in
// `leaving`, and only from just before our chrome.tabs.update / remove until it settled.
// Needs the debugger (the shared persistent session in input.js, "Advanced control"); without it
// (turned off, DevTools open on the tab) the move runs unguarded, as before 0.4.53.
import { cdp } from './input.js';

const leaving = new Set();   // tabIds FastLink is navigating or closing right now

try {
  chrome.debugger.onEvent.addListener((src, method, params) => {
    if (method !== 'Page.javascriptDialogOpening' || params?.type !== 'beforeunload') return;
    if (!leaving.has(src.tabId)) return;
    chrome.debugger.sendCommand({ tabId: src.tabId }, 'Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
  });
} catch { /* node tests */ }

// Right before chrome.tabs.update({url}) / chrome.tabs.remove on a tab FastLink is driving.
// A CDP call must never hold up the move it guards: each gets CDP_WAIT_MS.
const CDP_WAIT_MS = 2000;
const bounded = (p) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('cdp timeout')), CDP_WAIT_MS))]);

export async function quietLeave(tabId) {
  leaving.add(tabId);
  // A prompt already up on this tab (an earlier move, or the user's own, left unanswered) holds the
  // tab, and FastLink is about to move it away anyway: answer it "Leave" first.
  try { await bounded(cdp(tabId, 'Page.handleJavaScriptDialog', { accept: true })); } catch { /* none showing */ }
  try { await bounded(cdp(tabId, 'Page.enable')); }
  catch { /* advanced control off, another debugger on the tab, restricted page: unguarded */ }
}

// After the navigation settled, or the tab closed.
export function endQuietLeave(tabId) { leaving.delete(tabId); }
