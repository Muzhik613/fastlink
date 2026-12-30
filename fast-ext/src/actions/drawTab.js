// A tab nobody sees is never drawn: in an inactive tab or a minimized window requestAnimationFrame does
// not fire, and a component that waits for one frame before it mounts never does (12-29, GlassesUSA:
// @primer-io/primer-js mounts its card iframes after one requestAnimationFrame, so no read found them
// until a fast_screenshot had drawn the tab). A CDP capture draws the tab where it is: nothing is
// activated or raised, and the picture is thrown away.
//
// Drawing also runs what a page does when something comes on screen, so mail and chat sites (cardMask
// MESSAGING_HOSTS) are never drawn here: an open chat could mark messages as read. A capture needs the debugger, whose bar
// shows in the user's Chrome, so it is not done on every read:
//   • once per document, at the first landing / read / action on it while it is hidden;
//   • again when the page has changed since, if it is built of web components or the session is open anyway;
//   • always when the caller names a frame that is not there (`force`).
import '../cardMask.js';
import { hasSession, cdp } from './input.js';
import { openGuard, closeGuard } from './leaveGuard.js';

const CM = globalThis.__fastlinkCardMask;
export const DRAW = { rounds: 3, afterMs: 80, loadMs: 350, capMs: 2000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bounded = (p, ms) => Promise.race([Promise.resolve(p).catch(() => null), sleep(ms).then(() => null)]);

// Runs in the top document (ISOLATED world). `set`: remember this state as drawn.
function drawState(set) {
  let n = 0, frames = 0, shadow = false;
  const t0 = Date.now(), roots = [document];
  walk: for (let r = 0; r < roots.length; r++) {
    for (const el of roots[r].querySelectorAll('*')) {
      if ((++n & 1023) === 0 && Date.now() - t0 > 30) break walk;
      if (el.tagName === 'IFRAME') frames++;
      if (el.shadowRoot) { shadow = true; roots.push(el.shadowRoot); }
    }
  }
  const sig = `${n}:${frames}:${location.href}`, was = globalThis.__fastlinkDrawn;
  if (set) globalThis.__fastlinkDrawn = sig;
  return { hidden: document.visibilityState === 'hidden', loading: document.readyState === 'loading', host: location.hostname, sig, frames, shadow, drawn: was !== undefined, changed: was !== sig };
}
async function state(tabId, set = false) {
  const r = await bounded(chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: 'ISOLATED', func: drawState, args: [set] }), DRAW.capMs);
  return r?.[0]?.result || null;
}

// Has the top document run an animation frame since this was armed?
function rafProbe(arm) {
  if (arm) { const t = globalThis.__fastlinkFrame = { ran: false }; requestAnimationFrame(() => { t.ran = true; }); }
  return !!globalThis.__fastlinkFrame && globalThis.__fastlinkFrame.ran;
}
async function frameRan(tabId, arm = false) {
  const r = await bounded(chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: 'ISOLATED', func: rafProbe, args: [arm] }), DRAW.capMs);
  return r?.[0]?.result === true;
}

// Does this read / action need the tab drawn first? Pure.
export function needsDraw(s, { force = false, session = false } = {}) {
  if (!s || !s.hidden || CM.isMessagingHost(s.host)) return false;
  return force || !s.drawn || (s.changed && (s.shadow || session));
}

// → true when the tab was drawn. Best effort: a tab that cannot be captured is read as it is.
export async function drawIfHidden(tabId, { force = false } = {}) {
  if (typeof tabId !== 'number') return false;
  let s = await state(tabId);
  if (!needsDraw(s, { force, session: hasSession(tabId) })) return false;
  const frames0 = s.frames;
  let drew = false;
  await openGuard(tabId);   // the shared, counted session: released with the last action that uses it
  try {
    // one frame can lead to the next (mount → measure → mount): drawn again while the page still changes
    for (let i = 0; i < DRAW.rounds; i++) {
      // A picture is no proof: one can come back without the page having run a frame. So the page is asked.
      await frameRan(tabId, true);
      let ran = false;
      for (const fromSurface of [true, false]) {
        await bounded(cdp(tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: 1, captureBeyondViewport: false, fromSurface }, { transient: true }), DRAW.capMs);
        await sleep(DRAW.afterMs);
        if ((ran = await frameRan(tabId))) break;
      }
      if (!ran) break;
      drew = true;
      const now = await state(tabId);
      if (!now || now.sig === s.sig) break;
      s = now;
    }
  } finally { closeGuard(tabId); }
  if (drew && s.frames > frames0) await sleep(DRAW.loadMs);   // the new frames load
  await state(tabId, true);   // also after a failed capture: not tried again on every read
  return drew;
}

// A wait in a tab nobody sees: drawn before it and once more half way, for a part that arrives meanwhile.
export async function drawnWait(tabId, timeoutMs, wait) {
  await drawIfHidden(tabId);
  const t = setTimeout(() => { drawIfHidden(tabId).catch(() => {}); }, (timeoutMs || 5000) / 2);
  try { return await wait(); } finally { clearTimeout(t); }
}
