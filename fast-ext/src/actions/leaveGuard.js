// "Leave site?" guard (fb#42). A page with unsaved form state (a login form, Teams, Costco's
// account page) asks for a beforeunload prompt, and Chrome shows it when FastLink navigates or
// closes that tab: the user then has to click "Leave" for a move they never made. Right before a
// FastLink-initiated navigate / close, this makes every frame's beforeunload unable to ask:
// handlers still RUN (a page saving a draft keeps doing so), but none can cancel the unload.
// The user's own navigations and closes are never touched: the patch goes in only just before our
// own move, and comes out again if the document survives it (a same-document URL change).
// No debugger: attaching one shows Chrome's "is debugging this browser" banner on the user's Chrome.

// Runs in the page's MAIN world, every frame. Idempotent; window.__fastlinkLeave holds the undo.
function neuter() {
  if (window.__fastlinkLeave) return;
  const P = BeforeUnloadEvent.prototype;
  const own = (k) => Object.getOwnPropertyDescriptor(P, k);
  const saved = { preventDefault: own('preventDefault'), returnValue: own('returnValue') };
  // e.preventDefault() and e.returnValue = '…' are the two script ways to ask for the prompt.
  Object.defineProperty(P, 'preventDefault', { configurable: true, writable: true, value() {} });
  Object.defineProperty(P, 'returnValue', { configurable: true, get() { return ''; }, set() {} });
  // The third: `onbeforeunload = () => 'unsaved'` (or <body onbeforeunload>). Its return value is
  // applied natively, so wrap the handler to drop it; also catch one assigned from now on.
  // A [Global] interface keeps its attributes on the window object itself; find wherever it is.
  let owner = window, d = null;
  for (let o = window; o && !d; o = Object.getPrototypeOf(o)) { d = Object.getOwnPropertyDescriptor(o, 'onbeforeunload'); owner = o; }
  let raw = null;   // the page's own handler, as the page sees it
  const drop = (h) => (typeof h === 'function' ? function (e) { try { h.call(this, e); } catch {} } : h);
  const hooked = !!(d && d.get && d.set && d.configurable !== false);
  if (hooked) {
    raw = d.get.call(window);
    d.set.call(window, drop(raw));
    Object.defineProperty(window, 'onbeforeunload', { configurable: true, enumerable: true, get() { return raw; }, set(h) { raw = h; d.set.call(window, drop(h)); } });
  }
  window.__fastlinkLeave = () => {
    for (const [k, v] of Object.entries(saved)) { if (v) Object.defineProperty(P, k, v); else delete P[k]; }
    if (hooked) {
      if (owner === window) Object.defineProperty(window, 'onbeforeunload', d); else delete window.onbeforeunload;
      d.set.call(window, raw);
    }
    delete window.__fastlinkLeave;
  };
}

function restore() { try { window.__fastlinkLeave && window.__fastlinkLeave(); } catch {} }

const run = async (tabId, func) => {
  try { await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: 'MAIN', func }); }
  catch { /* chrome:// / restricted / discarded tab: nothing there can prompt anyway */ }
};

// Call right before chrome.tabs.update({url}) / chrome.tabs.remove on a tab FastLink is driving.
export const quietLeave = (tabId) => run(tabId, neuter);
// Call after the navigation settled: a same-document move (#hash) kept the page, so undo there.
export const endQuietLeave = (tabId) => run(tabId, restore);
