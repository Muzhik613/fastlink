import { getInjectableTab, executeMasked } from '../util.js';
import { frameTree, frameTargets } from './frames.js';
import '../cardMask.js';

const CDP_VERSION = '1.3';

// Persistent CDP attachment. PREVIOUSLY every debugger-input action attached the
// debugger and detached in finally — which made the yellow "FastLink is
// debugging this browser" banner APPEAR during a click and DISAPPEAR after.
// That banner shifts the page viewport down ~35px, so a coordinate computed
// from a screenshot (banner absent) lands ~35px too high when the click attaches
// (banner present). Keeping the debugger attached across calls means the banner
// state never changes between screenshot and click → coordinates stay accurate.
// We attach once per tab and leave it; it auto-cleans on tab close / detach.
const attached = new Set(); // tabIds we currently hold a debugger session on
// Tabs whose session a coordinate / screenshot call relies on: they stay attached. A session
// the "Leave site?" guard opened only for one action (transient) is detached again after it.
const persistent = new Set();

async function ensureAttached(tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, CDP_VERSION);
  } catch (e) {
    if (!/already attached/i.test(e?.message || '')) throw e;
    // `attached` lives in the service worker, the session lives in the browser.
    // A respawned worker starts with an empty set while OUR session from the
    // previous worker is still on the tab, so attach() throws "Another debugger
    // is already attached". Before this, that error was swallowed and every CDP
    // call on the tab failed until the tab closed. detach() only
    // succeeds on a session this extension owns, so it cleanly tells ours apart
    // from DevTools or another extension.
    try { await chrome.debugger.detach({ tabId }); }
    catch {
      const err = new Error('another debugger (DevTools open on this tab, or another extension) is attached to this tab; close it and retry');
      err.code = 'debugger_busy';
      throw err;
    }
    await chrome.debugger.attach({ tabId }, CDP_VERSION);
  }
  attached.add(tabId);
  // A fresh session starts with every domain off: whoever kept one on (fast_capture's
  // Network) turns it on again here.
  for (const fn of attachHooks) { try { await fn(tabId); } catch { /* non-fatal */ } }
}

const attachHooks = [];
// fn(tabId) runs after every new attach, before the command that needed it.
export function onDebuggerAttach(fn) { attachHooks.push(fn); }

// Drop our bookkeeping if Chrome detaches us (tab closed, devtools opened, etc.)
try {
  chrome.debugger.onDetach.addListener((source) => {
    if (source && source.tabId != null) { attached.delete(source.tabId); persistent.delete(source.tabId); }
  });
} catch {}

// `debugger` MUST stay a REQUIRED manifest permission (MV3 rejects it as
// optional), so "Advanced control" is now a SOFT runtime toggle: the
// chrome.storage.local `advancedControl` flag (default ON when unset — the
// permission is granted, so the capability is available unless the user
// explicitly turns it off in the popup/options). Every CDP path — coordinate
// input (click_xy/type) and background-tab /
// GPU-fallback capture — funnels through cdp(), so this single guard makes the
// whole debugger surface degrade gracefully when the flag is OFF: a clear,
// actionable error instead of acting. DOM actions (snapshot, selector
// click/fill) use chrome.scripting and never reach here, and the capture tools'
// chrome.tabs.captureVisibleTab fallback is NOT gated (it's not CDP).
const ADVANCED_CONTROL_KEY = 'advancedControl';
async function ensureAdvancedControl() {
  let on = true; // default ON when the flag is unset
  try {
    const o = await chrome.storage.local.get(ADVANCED_CONTROL_KEY);
    if (o && o[ADVANCED_CONTROL_KEY] === false) on = false;
  } catch {}
  if (!on) {
    const e = new Error(
      'Advanced control is OFF — enable it in the FastLink popup/options to use coordinate ' +
      'clicks/typing and background-tab screenshots. DOM-based clicking and form-filling work without it.'
    );
    e.code = 'advanced_control_off';
    throw e;
  }
}

// Send a CDP command on the persistent session (attach lazily, do NOT detach).
// Exported so other actions (screenshots) share ONE debugger session —
// critical: a separate attach/detach per call toggles the "debugging Chrome"
// banner, which shifts the viewport ~35-50px and makes coordinate clicks miss.
// `transient`: the caller (leaveGuard.js) needs the session only for one action; it does not
// make the session persistent, so releaseTransient() can detach it afterwards.
export async function cdp(tabId, method, params, { transient = false } = {}) {
  await ensureAdvancedControl();
  await ensureAttached(tabId);
  if (!transient) persistent.add(tabId);
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params || {});
  } catch (e) {
    // Our bookkeeping said attached, but the session is gone (detached without an
    // onDetach reaching this worker). Re-attach once and resend.
    if (!/not attached/i.test(e?.message || '')) throw e;
    attached.delete(tabId);
    await ensureAttached(tabId);
    return chrome.debugger.sendCommand({ tabId }, method, params || {});
  }
}

// Is a debugger session open on the tab now (so one more command shows no new bar)?
export const hasSession = (tabId) => attached.has(tabId);

// Detach a session only transient callers used (no coordinate / screenshot call relies on it),
// so Chrome's "debugging this browser" bar shows no longer than the action that needed it.
export async function releaseTransient(tabId) {
  if (persistent.has(tabId) || !attached.has(tabId)) return;
  attached.delete(tabId);
  try { await chrome.debugger.detach({ tabId }); } catch { /* already gone */ }
}

// Click at a TOP-LEVEL viewport pixel via the CDP Input domain.
// Unlike a scripted .click(), this goes through Chrome's input pipeline, which
// LWC/React honor and that can focus an iframe input without DOM reach-in.
export async function clickXY({ x, y, button, clickCount, tabId: callTabId }) {
  // Guard the coords: missing/NaN x|y would dispatch a mouse event at
  // (undefined, undefined) — CDP coerces it to (0,0) and "clicks" the top-left
  // corner, a SILENT no-op for the intended target (and it would never focus the
  // input the read-coords→click→fast_type playbook depends on). Fail loudly.
  if (typeof x !== 'number' || typeof y !== 'number' || Number.isNaN(x) || Number.isNaN(y)) {
    return { error: 'fast_click_xy: x and y must be numbers (viewport CSS pixels)' };
  }
  const got = await getInjectableTab(callTabId);
  if (got.error) return got;
  const tabId = got.tab.id;
  const btn = button || 'left';
  // CDP `buttons` is a bitmask (left=1, right=2, middle=4) and must agree with
  // the named button, or right/middle clicks misfire.
  const mask = btn === 'right' ? 2 : btn === 'middle' ? 4 : 1;
  const count = Math.max(1, clickCount || 1);
  // Move the pointer there first: hover state follows it,
  // and fast_type's force check reads that hover state to confirm focus landed
  // on what was clicked.
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
  // Escalating clickCount (1,2,…) is how CDP signals double/triple-click.
  for (let i = 1; i <= count; i++) {
    const base = { x, y, button: btn, clickCount: i, buttons: mask };
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, buttons: 0 });
  }
  LAST_CLICK.set(tabId, { x, y });
  const out = { clickedAt: { x, y }, button: btn, clickCount: count };
  // WHERE FOCUS LANDED. A coordinate click is how a caller focuses a field it
  // cannot name, and the fast_type that follows REFUSES when nothing editable
  // has focus — so a click that reports only its own coordinates leaves the
  // caller with no way to see the refusal coming (live: the first click on a
  // combobox right after a consent overlay closed left focus on the page's
  // main-content wrapper, and the next fast_type was refused). Same probe, same
  // vocabulary as fast_type's guard. Best-effort: a navigating click tears the
  // frame down mid-probe, and that is simply no focus report.
  try {
    let f = await settleClicked(tabId, await probeFocus(tabId));
    // The click left focus off the field it hit (fb#43, Amazon's customization dialog: focus
    // stayed on the dialog's Close button while the field sat in a same-origin iframe): move
    // it there, as a real mousedown on a field does.
    if (btn === 'left' && (!f.editable || f.underPointer === false) && (await focusAtPointIn(tabId, x, y))?.focused) f = await settleClicked(tabId, await probeFocus(tabId));
    out.focused = { tag: f.tag, editable: !!f.editable };
    if (f.type) out.focused.type = f.type;
    if (f.label) out.focused.label = f.label;
    if (f.frames.length) out.focused.frames = f.frames;
    if (f.editable) out.focused.value = f.value;
    if (f.underPointer === false) {
      out.hint = `focus is on ${describeFocus(f)}, which is NOT the element that was clicked — the click did not move focus, so a fast_type now would go into that other field. Click the field's own box before typing.`;
    }
    if (!f.editable) {
      out.hint = `${describeFocus(f)} holds focus, not an editable field — a fast_type now would be refused. Click the field's own box, or read its rect and click that center, before typing.`;
    }
  } catch {}
  return out;
}

// tabId → the last coordinate click's point. fast_type {force} asks whether the field that is there
// now holds focus: true / false, or null when hover decides (no text field there and focus in the top
// document, or the point could not be followed). Hover alone is wrong in cross-origin frames: a frame
// can miss it (Primer card fields, 12-29) or keep it after the pointer went to the next frame. So with
// focus inside a frame the point always decides: no field there counts only when it is drawn over the
// focused one (`over`: a placeholder on top of a hosted field).
const LAST_CLICK = new Map();
async function focusedAtLastClick(tabId, frameId) {
  const p = LAST_CLICK.get(tabId);
  if (!p) return null;
  const at = await focusAtPointIn(tabId, p.x, p.y, true);
  if (!at) return null;
  if (at.field) return at.focused && at.frameId === (frameId || 0);
  return frameId ? at.over === true && at.frameId === frameId : null;
}
// probeFocus's report with underPointer settled for the last coordinate click.
async function settleClicked(tabId, f) {
  if (!f.editable || (f.underPointer === true && !f.frameId)) return f;
  const at = await focusedAtLastClick(tabId, f.frameId);
  return at === null ? f : { ...f, underPointer: at };
}

// Runs in ONE frame (chrome.scripting, ISOLATED world): gives the text field at (x, y) —
// frame-local CSS px — focus, as a real mousedown on it does (through open shadow roots; a
// <label> gives its control). { iframe:true } when the point is on an iframe: the caller
// goes one frame down. `look`: only say whether that field has focus, move nothing. No field there:
// `over` = the focused field is the only one drawn in the clicked element, or in this whole sub-frame.
// Self-contained (chrome.scripting serializes it).
function focusAtPoint(x, y, look) {
  const deep = (root, get) => { let el = get(root); for (let d = 0; d < 20 && el && el.shadowRoot; d++) { const inner = get(el.shadowRoot); if (!inner || inner === el) break; el = inner; } return el; };
  const el = deep(document, (r) => r.elementFromPoint(x, y));
  if (!el) return { field: false };
  if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') return { iframe: true };
  let f = el.closest && el.closest('input,textarea,[contenteditable]:not([contenteditable=false])');
  const lab = el.closest && el.closest('label');
  if (!f && lab && lab.control) f = lab.control;
  if (!f || f.disabled || f.readOnly || (f.tagName === 'INPUT' && /^(checkbox|radio|button|submit|reset|file|image|range|color|hidden)$/i.test(f.type || ''))) {
    const a = deep(document, (r) => r.activeElement);
    // fields a person can see: Primer's hosted page also holds 2px autofill inputs for the other card fields
    const drawn = (root) => { const out = [], walk = (r) => { for (const e of r.querySelectorAll('*')) {
      if (e.matches('input:not([type=hidden]),textarea,select,[contenteditable]:not([contenteditable=false])')) { const b = e.getBoundingClientRect(); if (b.width >= 10 && b.height >= 8) out.push(e); }
      if (e.shadowRoot) walk(e.shadowRoot); } }; walk(root); return out; };
    const only = (root) => { const d = drawn(root); return d.length === 1 && d[0] === a; };
    return { field: false, over: !!a && a !== document.body && (only(el) || (window !== window.top && only(document))) };
  }
  const active = () => deep(document, (r) => r.activeElement);
  if (active() === f) return { field: true, focused: true };
  if (look) return { field: true, focused: false };
  try { f.focus({ preventScroll: true }); } catch {}
  const on = active() === f;
  // a window without focus moves activeElement but fires no focus events: send them
  if (on && !document.hasFocus()) {
    try { f.dispatchEvent(new FocusEvent('focus', { relatedTarget: null })); f.dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true })); } catch {}
  }
  return { field: true, focused: on };
}
// focusAtPoint from the top document down the frames under (x, y) (top-page CSS px), one
// frame per level. Null when no field could be reached there.
async function focusAtPointIn(tabId, x, y, look = false) {
  let frameId = 0, lx = x, ly = y, targets = null;
  for (let depth = 0; depth < 4; depth++) {
    let v = null;
    try { [{ result: v }] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, world: 'ISOLATED', func: focusAtPoint, args: [lx, ly, look] }); } catch { return null; }
    if (!v || !v.iframe) return v && { ...v, frameId };
    if (!targets) targets = (await frameTargets({ tabId })).targets;
    const under = targets.filter((t) => t.parent === frameId && x >= t.box.x && x < t.box.x + t.box.w && y >= t.box.y && y < t.box.y + t.box.h);
    if (under.length !== 1) return null;
    frameId = under[0].frameId; lx = x - under[0].ox; ly = y - under[0].oy;
  }
  return null;
}

// Runs in ONE frame (chrome.scripting, ISOLATED world) and describes that
// frame's focused element. Self-contained (no closures) — chrome.scripting serializes it.
//
// The extension holds <all_urls>, so a CROSS-ORIGIN iframe is injectable like
// any other frame: its field can be read, verified and selected from inside
// that frame. The page's own same-origin policy stops the TOP document from
// reaching in; it does not stop the extension. What IS unreachable is a frame
// the extension may not inject into at all (another extension's page, the web
// store) — followFocus names that case.
//
// A frame whose focus sits on an <iframe> reports that iframe's URL, which
// followFocus matches to the frame's child in webNavigation's frame tree, so
// the chain top → child → … → the real field is followed one injection per level, with no guessing from document.hasFocus() (false
// whenever the Chrome window is in the background, the normal state while an
// agent drives it).
function inspectFocusInFrame() {
  const NON_TEXT = ['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color', 'hidden'];
  const trim = (s, n) => (typeof s === 'string' && s.length > n ? s.slice(0, n) + '…' : (s || ''));
  let el = document.activeElement;
  // an open shadow root keeps its own focused element — follow it down
  for (let depth = 0; depth < 20 && el && el.shadowRoot && el.shadowRoot.activeElement; depth++) el = el.shadowRoot.activeElement;
  const tag = el ? (el.tagName || '').toLowerCase() : 'none';
  if (tag === 'iframe' || tag === 'frame') {
    // A frame with no URL of its own (no src, about:blank, srcdoc, javascript:) is how rich-text
    // editors build their editing area (CKEditor 4: "Rich Text Editor, editor1"): `blank` lets
    // the caller match it to its about:blank / about:srcdoc child frame.
    const raw = (el.getAttribute && el.getAttribute('src')) || '';
    const blank = el.hasAttribute && el.hasAttribute('srcdoc') ? 'about:srcdoc' : (!raw.trim() || /^(about:blank|javascript:)/i.test(raw.trim()) ? 'about:blank' : '');
    let src = blank, host = '';
    if (!blank) { try { const u = new URL(raw, location.href); src = u.href; host = u.host; } catch {} }
    return { tag: 'iframe', src, blank: !!blank, label: host || (el.getAttribute && el.getAttribute('title')) || '' };
  }
  // The whole document is the field: a contenteditable <body> or designMode (CKEditor 4,
  // TinyMCE, Wix Classic Editor text boxes). That body IS an editable, readable field.
  const docEditable = el === document.body && (document.designMode === 'on' || (document.body && document.body.isContentEditable));
  if (docEditable) {
    const value = el.textContent || '';
    let label = '';
    try { label = (window.frameElement && (window.frameElement.getAttribute('title') || window.frameElement.getAttribute('aria-label'))) || document.title || ''; } catch {}
    return { tag: 'body', type: 'contenteditable', editable: true, readable: true, underPointer: true,
      label: trim(label, 80), value: trim(value, 300), valueLen: value.length };
  }
  if (!el || el === document.body || el === document.documentElement) {
    return {
      tag: el === document.documentElement ? 'html' : el ? 'body' : 'none',
      type: '', editable: false, readable: true,
      reason: 'the document itself has focus — no field is focused',
      label: '', value: '', valueLen: 0,
    };
  }
  const editable =
    (tag === 'input' && !NON_TEXT.includes((el.type || 'text').toLowerCase())) ||
    tag === 'textarea' ||
    el.isContentEditable === true;
  let label = '';
  try {
    label = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('name') ||
      el.getAttribute('placeholder') || el.id)) || '';
  } catch {}
  let value = '';
  if (tag === 'input' || tag === 'textarea') value = el.value == null ? '' : String(el.value);
  else if (el.isContentEditable) value = el.textContent || '';
  const out = {
    tag, type: el.type || '', editable, readable: editable,
    label: trim(label, 80), value: trim(value, 300), valueLen: value.length,
  };
  // Is the focused field the thing under the mouse pointer? After a coordinate
  // click it must be: the pointer is over the field itself, over a <label> for
  // it, or over a wrapper that holds no other field. When a click lands on
  // something that does not take focus (a dropdown button, a styled div), focus
  // STAYS on the previous field and this says false. Only a positive mismatch is
  // reported; anything this cannot work out leaves it undefined.
  if (editable) {
    try {
      if (el.matches(':hover')) out.underPointer = true;
      else {
        const hovered = document.querySelectorAll(':hover');
        const deepest = hovered[hovered.length - 1];
        const lab = deepest && deepest.closest ? deepest.closest('label') : null;
        const FIELDS = 'input:not([type=hidden]),textarea,select,[contenteditable]:not([contenteditable=false])';
        out.underPointer = !!deepest && ((lab && lab.control === el)
          || (deepest.contains(el) && deepest.querySelectorAll(FIELDS).length === 1));
      }
    } catch {}
  }
  if (!editable) out.reason = `focus is on a <${tag}>, which holds no editable value`;
  else {
    // a card / password field (cardMask.js): the value never leaves the page, so it cannot be read back
    const CM = globalThis.__fastlinkCardMask;
    const kind = CM ? CM.fieldKind(el) : 'unknown';
    if (kind) {
      out.kind = kind;   // the payment gate reads it (typeText)
      out.value = CM ? CM.maskValue(el, value) : '';
      out.readable = false;
      out.reason = kind === 'password' ? 'password field: value not readable' : kind === 'card' ? 'card field: value masked, not readable' : 'unreadable: the card mask did not load in this frame';
    }
  }
  return out;
}

// Follow focus from the top frame down to the element that really has it, ONE
// frame at a time: `runIn(frameId)` injects inspectFocusInFrame into exactly
// that frame and resolves its report, or null when the frame cannot be
// injected; `childrenOf(frameId)` lists that frame's child frames [{id, url}]
// (webNavigation, asked only when focus is inside a frame). Cost = the depth
// of the focus chain, never the page's frame count (probing every frame took
// ~7s per fast_type on a 1,000-frame page).
// Returns one descriptor: { tag, type, editable, readable, reason?, label,
// value, valueLen, frames, frameId, reachable? } — `frames` is the host of
// every iframe crossed on the way down, `frameId` the frame the field lives in.
const NO_FIELD = new Set(['body', 'html', 'none']);
async function followFocus(runIn, childrenOf) {
  const frames = [];
  const unreachable = (via) => ({
    tag: 'iframe', type: '', editable: false, readable: false, reachable: false,
    reason: `unreadable: focus is inside a frame (${via.label || 'iframe'}) the extension cannot inject into`,
    label: via.label || '', value: '', valueLen: 0, frames, frameId: via.frameId,
  });
  let frameId = 0, via = null;
  let d = await runIn(0);
  for (let depth = 0; depth < 20; depth++) {
    if (!d) {
      if (via) return unreachable(via);
      return { tag: 'none', type: '', editable: false, readable: false, reachable: false, reason: 'unreadable: the page could not be inspected', label: '', value: '', valueLen: 0, frames };
    }
    if (d.tag !== 'iframe') {
      const { src, ...rest } = d;
      return { ...rest, frames, frameId };
    }
    frames.push(d.label || 'iframe');
    via = { label: d.label, frameId };
    // the focused <iframe> → its frame: same URL, else same origin; several
    // same-URL siblings → the one whose document holds a focused element
    const kids = (await childrenOf(frameId)) || [];
    const origin = (u) => { try { return new URL(u).origin; } catch { return ''; } };
    let cands = kids.filter((k) => k.url === d.src);
    // a URL-less frame (about:blank / about:srcdoc / javascript:) → its blank child frames
    if (!cands.length && d.blank) cands = kids.filter((k) => /^(about:(blank|srcdoc)|javascript:)/i.test(k.url || 'about:blank'));
    if (!cands.length) cands = kids.filter((k) => origin(k.url) && origin(k.url) !== 'null' && origin(k.url) === origin(d.src));
    // a frame that redirected away from its src (fb#44, BigCommerce hosted
    // fields: same-origin src → payments.bigcommerce.com) → any child whose
    // document holds a focused field
    const anyKid = !cands.length;
    if (anyKid) cands = kids;
    if (!cands.length) return unreachable(via);
    let next = null, nextId = cands[0].id;
    for (const c of cands) {
      const r = await runIn(c.id);
      if (!r) continue;
      if (anyKid && NO_FIELD.has(r.tag)) continue;
      if (!next) { next = r; nextId = c.id; }
      if (!NO_FIELD.has(r.tag)) { next = r; nextId = c.id; break; }
      if (cands.length === 1) break;
    }
    d = next;
    frameId = nextId;
  }
  return via ? unreachable(via) : { tag: 'none', type: '', editable: false, readable: false, reachable: false, reason: 'unreadable: the page could not be inspected', label: '', value: '', valueLen: 0, frames };
}

async function probeFocus(tabId) {
  let tree = null;
  return followFocus(
    async (frameId) => {
      try {
        const [r] = await executeMasked({ target: { tabId, frameIds: [frameId] }, world: 'ISOLATED', func: inspectFocusInFrame });
        return (r && r.result) || null;
      } catch { return null; }
    },
    async (frameId) => { if (!tree) tree = await frameTree(tabId); return tree.get(frameId) || []; },
  );
}

// The frame that holds the focused element: 0 for the top document (focus in a frame the top
// document writes and reads itself ends there too), or the frame's id. null when focus sits in a
// frame the extension cannot inject into. fast_key_press sends its keys there (fb#49).
export async function focusedFrame(tabId) {
  let f;
  try { f = await probeFocus(tabId); } catch { return 0; }
  if (f && f.reachable === false && f.tag === 'iframe') return null;
  return (f && typeof f.frameId === 'number') ? f.frameId : 0;
}

// How a refusal names what had focus.
function describeFocus(d) {
  if (!d || d.tag === 'none') return 'nothing';
  if (d.tag === 'body' || d.tag === 'html') return 'the document itself';
  if (d.tag === 'iframe') return `an uninspectable <iframe>${d.label ? ` (${d.label})` : ''}`;
  return `<${d.tag}>${d.label ? ` (${d.label})` : ''}`;
}

// Empty the focused field for clear:true, inside the frame that holds it: select
// ITS contents (input/textarea .select(), a contenteditable's children) and delete
// them with execCommand, which edits like a person (beforeinput/input, so React and
// other controlled inputs update their state). Key-based select-all + Delete
// replaced: key events do not reach a tab whose window is not focused, so the
// clear silently did nothing and the text was appended (fb#31 eden-edge,
// PointClickCare: clear:true added a third copy); and Ctrl/Cmd+A with the document
// focused selected the whole PAGE (Azure portal blade). Returns the field's length
// after, or null when the frame could not be reached.
function clearFocusedInFrame() {
  let el = document.activeElement;
  for (let d = 0; d < 20 && el && el.shadowRoot && el.shadowRoot.activeElement; d++) el = el.shadowRoot.activeElement;
  if (!el) return null;
  const isField = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
  if (isField) el.select();
  else if (el.isContentEditable || el === document.body) { const s = getSelection(); s.selectAllChildren(el); }
  else return null;
  const read = () => (isField ? String(el.value || '').length : (el.textContent || '').length);
  // Delete even when the field reads empty: a browser-autofilled password reads ""
  // to page scripts until the first real input, then shows up in front of what was typed.
  if (!document.execCommand('delete') && read()) {
    // execCommand refused (some editors disable it): set the value as fast_fill does
    if (isField) {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, '');
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    } else el.textContent = '';
  }
  return read();
}

async function clearFocused(tabId, frameId) {
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId || 0] }, world: 'ISOLATED', func: clearFocusedInFrame });
    return r ? r.result : null;
  } catch { return null; }
}

// Type `text` as real key presses: per character a trusted keyDown carrying the
// character, then its keyUp — so the page sees keydown → beforeinput → input → keyup,
// as from a keyboard. Input.insertText (the old path) fired input events but no key
// events, and a login page's risk script that records keystrokes on the field read a
// value nobody typed (fb#30 PayPal: a freshly set password, put in without key events,
// was refused with "Some of your info isn't correct"). A line break goes in with
// insertText: an Enter key in a one-line field would SUBMIT the form.
//
// A windowed Chrome drops CDP key events for a page whose window is not the focused
// one — on macOS whenever another app is in front, which Chrome cannot change itself
// (svm-ytx 11-11: 0 of 7 keys; mac1 fb#32: after fast_switch focus:true) — while
// insertText still lands. So the first character goes in as a key press and the
// field's length is checked (readable for a password too). If it did not grow:
//   • a PASSWORD field is refused ({ refused:true }), nothing typed: a sign-in must
//     never get a password nobody typed (fb#32: the insertText write revealed the
//     autofilled saved password in front of it — 13 typed, 26 in the field);
//   • any other field gets the text with insertText and the result says so.
// Returns { keys: boolean, refused?: true }.
async function typeKeys(tabId, text, lenBefore, isPassword) {
  const chars = Array.from(text);
  let i = 0;
  if (chars.length && chars[0] !== '\n' && chars[0] !== '\r' && typeof lenBefore === 'number') {
    await keyPress(tabId, chars[0]);
    let after = null;
    try { after = await probeFocus(tabId); } catch {}
    if (after && after.editable && after.valueLen === lenBefore) {
      if (isPassword) return { keys: false, refused: true };
      await cdp(tabId, 'Input.insertText', { text });
      return { keys: false };
    }
    i = 1;
  }
  for (; i < chars.length; i++) await keyPress(tabId, chars[i]);
  return { keys: true };
}

// ---- split one-time-code boxes -------------------------------------------------
// fedex.com guest verification (boss 11-29): 6 × <input type=tel maxlength=1 id=pin1..6>,
// each moving focus to the next on input. Typed as one stream, the first key auto-advanced
// focus, the "did the key land" check then read the NEXT (empty) box, decided keys do not
// reach the page and insertText-ed the whole code into box 2: 3,3,3,7,7,_ for 343756.
// Here each character gets its own box: focus it, one real key press, read that box back;
// a key that did not land (a window not in front) → that box and the rest get an editing
// insert (execCommand insertText: beforeinput/input like typing), never a key again (a
// queued key landing late would double up). The group is read back at the end.

// Isolated world, the focused field's frame: is the focused <input> one box of a group of
// 4-10 one-character boxes (maxlength 1, or narrow with no maxlength) with no other inputs
// beside them? Keeps the boxes for otpBoxInFrame. → {count, index, password} or null.
export function otpGroupInFrame() {
  let a = document.activeElement;
  for (let d = 0; d < 20 && a && a.shadowRoot && a.shadowRoot.activeElement; d++) a = a.shadowRoot.activeElement;
  if (!a || a.tagName !== 'INPUT') return null;
  const box = (el) => {
    const t = (el.getAttribute('type') || 'text').toLowerCase();
    if (!/^(text|tel|number|password)$/.test(t) || el.disabled || el.readOnly) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && (el.maxLength === 1 || (el.maxLength < 0 && r.width <= 64));
  };
  if (!box(a)) return null;
  for (let p = a.parentElement, d = 0; p && d < 6; p = p.parentElement, d++) {
    const all = [...p.querySelectorAll('input')].filter((el) => el.type !== 'hidden' && el.getBoundingClientRect().width > 0);
    if (all.length > 10) return null;
    if (all.length < 4) continue;
    if (!all.every(box)) return null;
    globalThis.__fastlinkOtp = all;
    return { count: all.length, index: all.indexOf(a), password: all.some((el) => el.type === 'password') };
  }
  return null;
}

// One step on the kept boxes: 'focus' box i (its content selected, so a key replaces it),
// 'insert' ch into box i, 'value' of box i, 'values' of all, 'clear' all (then box 0 focused).
export function otpBoxInFrame(i, op, ch) {
  const els = globalThis.__fastlinkOtp || [];
  const el = els[i];
  if (op === 'values') return els.map((e) => (e.isConnected ? String(e.value || '') : null));
  if (op === 'clear') {
    for (const e of els) { if (!e.value) continue; e.focus(); e.select(); document.execCommand('delete'); if (e.value) { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, ''); e.dispatchEvent(new Event('input', { bubbles: true })); } }
    els[0]?.focus();
    return els.every((e) => !e.value);
  }
  if (!el || !el.isConnected) return null;
  if (op === 'value') return String(el.value || '');
  el.focus();
  if (el.value) el.select();
  if (op === 'insert') {
    if (!document.execCommand('insertText', false, ch) || el.value !== ch) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ch);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
    }
    return String(el.value || '');
  }
  return document.activeElement === el;
}

// → a fast_type result, or null when the focused field is not one box of such a group.
async function typeOtp(tabId, frameId, text, clear) {
  const run = async (func, args = []) => {
    try { const [r] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId || 0] }, world: 'ISOLATED', func, args }); return r ? r.result : null; } catch { return null; }
  };
  const g = await run(otpGroupInFrame);
  if (!g) return null;
  const chars = Array.from(text);
  const start = clear ? 0 : g.index;
  if (start + chars.length > g.count) {
    return {
      error: `fast_type: the focused field is box ${g.index + 1} of ${g.count} one-character code boxes, and ${chars.length} characters do not fit from box ${start + 1}, so nothing was typed`,
      code: 'code_longer_than_boxes',
      hint: `focus the first box and type the code there, or fast_type {text, clear:true} to refill all ${g.count} boxes from the first`,
    };
  }
  if (clear) await run(otpBoxInFrame, [0, 'clear']);
  let keys = true, pressed = 0;
  for (let i = 0; i < chars.length; i++) {
    const idx = start + i, ch = chars[i];
    if (await run(otpBoxInFrame, [idx, 'focus']) === null) break;
    let v = null;
    if (keys) {
      await keyPress(tabId, ch);
      v = await run(otpBoxInFrame, [idx, 'value']);
      if (v === ch) { pressed++; continue; }
      if (v === '') keys = false;   // the key did not reach the page: no more keys
    }
    await run(otpBoxInFrame, [idx, 'insert', ch]);
  }
  const values = (await run(otpBoxInFrame, [0, 'values'])) || [];
  const got = values.slice(start, start + chars.length).join('');
  const shown = g.password ? values.map((v) => (v ? '•' : '')) : values;
  const out = {
    typed: chars.length, codeBoxes: { boxes: g.count, from: start + 1, values: shown },
    ...(pressed === chars.length ? {} : { keyPresses: pressed > 0 ? 'partial' : false, note: `${chars.length - pressed} of ${chars.length} characters went in without key events (editing inserts): the key presses did not reach the page` }),
  };
  if (got === text) return { verified: true, ...out };
  return { verified: false, reason: `the code boxes read ${JSON.stringify(values.join(','))} after typing, not the code sent: the page moved or dropped characters; do not submit it`, code: 'code_boxes_mismatch', ...out };
}

async function keyPress(tabId, ch) {
  if (ch === '\n' || ch === '\r') { await cdp(tabId, 'Input.insertText', { text: '\n' }); return; }
  // Letters, digits and space carry their real key codes; any other character has no
  // code of its own here (its char code would read as another key: "!" = 33 = PageUp).
  const k = /^[A-Za-z0-9]$/.test(ch) ? keyInfo(ch) : ch === ' ' ? NAMED_KEYS.Space : { keyCode: 0, code: '' };
  const base = { key: ch, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode };
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...base, text: ch, unmodifiedText: ch });
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

// Typing into the currently-focused element as key presses (typeKeys).
// React accepts it because it arrives as real input events (unlike setting .value).
//   args.text   : string to insert (required)
//   args.clear  : when true, select-all + Delete first so the value is REPLACED,
//                 not appended (default false → append at the caret).
//   args.force  : (alias allowIframe) the field was JUST focused by a coordinate
//                 click (fast_click_xy). Two consequences: (1) the focused field
//                 must be the element under the pointer, else nothing is typed —
//                 a click on something that takes no focus leaves focus on the
//                 PREVIOUS field, and typing there is how a vision fill turned
//                 "fastlink-bench-vm" into "fastlink-bench-vmany validany valid";
//                 (2) where focus sits in a frame the extension cannot inject
//                 into, it types anyway, unverified. Every other frame —
//                 cross-origin iframes included — is probed directly.
// Before inserting we verify an EDITABLE element is actually focused — a bare
// insertText goes to document.activeElement, so with nothing useful focused the
// text vanishes or lands in the wrong field (live: a URL appended into a Name
// field, "FastLink relayhttps://…").
//
// EVERY return says whether the value was READ BACK: `verified:true` with the
// live value, or `verified:false` with a machine-readable `reason` plus
// `typedInto`. A forced write into an uninspectable frame is exactly the case
// nothing can confirm, so it must never come back looking like a success.
export async function typeText({ text, clear, force, allowIframe, tabId: callTabId, __gate } = {}) {
  if (typeof text !== 'string') return { error: 'fast_type: text is required (string)' };
  const got = await getInjectableTab(callTabId);
  if (got.error) return got;
  const tabId = got.tab.id;
  const forced = force === true || allowIframe === true;

  let el;
  try { el = await probeFocus(tabId); } catch (e) {
    return { error: `fast_type: could not inspect focus — ${(e && e.message) || e}` };
  }
  const where = (d) => ({
    tag: d.tag, type: d.type, label: d.label, value: d.value,
    ...(d.frames.length ? { frames: d.frames } : {}),
  });
  const uninspectable = el.reachable === false;
  // The payment gate (paymentGate.js): on an unapproved checkout, never type into a card field, a payment frame, or
  // a field FastLink cannot inspect.
  if (__gate && __gate.block === true) {
    const payFrame = (el.frames || []).some((h) => globalThis.__fastlinkCardMask.isPaymentUrl('https://' + h));
    if (el.kind === 'card' || el.kind === 'unknown' || payFrame || uninspectable) {
      return {
        error: `fast_type refused by the payment gate: the focused field is ${uninspectable ? 'in a frame FastLink cannot inspect' : 'a card field'} on ${__gate.domain || 'this checkout'} — ${__gate.why || 'no consumed payment approval'}. Nothing was typed.`,
        code: __gate.code || 'payment_gate', domain: __gate.domain || null, focused: where(el),
        hint: `a card payment needs the owner's approval first; once the kit has a consumed approval for ${__gate.domain || 'this site'}, card fields are allowed for 10 minutes.`,
      };
    }
  }

  // Refuse when nothing editable is focused (catches the "typed into the wrong
  // field" class of bug). force only lifts this where the probe could not look.
  if (!el.editable && !(forced && uninspectable)) {
    return {
      error: `fast_type: no editable element focused — ${describeFocus(el)} has focus; click/focus the field first, nothing was typed`,
      code: 'no_editable_focus', focused: where(el),
      ...(uninspectable ? { hint: 'the focused frame cannot be inspected — if a coordinate click just focused a field inside it, fast_type {text, force:true} types there unverified' } : {}),
    };
  }

  // A coordinate-focused write must land in what was clicked (see args.force).
  if (forced && el.editable && !((await focusedAtLastClick(tabId, el.frameId)) ?? el.underPointer !== false)) {
    return {
      error: `fast_type: the click did not focus its target — focus is still on ${describeFocus(el)}${el.value ? ` (holding ${JSON.stringify(el.value)})` : ''}, which is not under the pointer, so nothing was typed`,
      code: 'focus_not_on_clicked_target',
      reason: 'focus not on the clicked element: nothing typed',
      focused: where(el),
      hint: 'the clicked element does not take text focus — if it is a dropdown/combobox, open it and pick an option (fast_select_option, or click the option) instead of typing; otherwise click the text box itself',
    };
  }

  // clear:true is a SELECT-ALL, and a select-all only means "this field" when a
  // field has focus. Where focus could not be inspected, Ctrl/Cmd+A may select
  // the whole PAGE and the Delete that follows can hit anything (the Azure
  // create-VM blade turned entirely blue while the name field stayed empty,
  // back when cross-origin frames were not probed). So clear is REFUSED there.
  if (clear && !el.editable) {
    return {
      error: `fast_type: clear:true needs an editable field focused, but ${describeFocus(el)} has focus — a select-all there can select the WHOLE PAGE, not a field, so nothing was typed`,
      code: 'clear_without_editable_focus',
      focused: where(el),
      hint: 'triple-click the field first (fast_click_xy {x, y, clickCount:3}) — that selects only that field\'s own contents — then fast_type {text, force:true} with no clear',
    };
  }

  // A split one-time-code group (one box per character, the page moves focus on): filled
  // box by box, never as one stream into whatever box has focus by then.
  if (el.editable && el.tag === 'input' && /^[A-Za-z0-9]{2,10}$/.test(text)) {
    const otp = await typeOtp(tabId, el.frameId, text, !!clear);
    if (otp) return otp.error ? otp : { ...otp, cleared: !!clear, forced: forced || undefined };
  }

  if (clear) {
    const left = await clearFocused(tabId, el.frameId);
    if (left) {
      return {
        error: `fast_type: clear:true could not empty the field (${left} characters left), so nothing was typed`,
        code: 'clear_failed', focused: where(el),
        hint: 'the page keeps its own value for this field: fast_fill it with value:"" (by label, or match:"password" for a password field), then fast_type without clear',
      };
    }
  }
  const lenBefore = el.editable ? (clear ? 0 : el.valueLen) : undefined;
  const isPassword = el.type === 'password';
  const { keys, refused } = await typeKeys(tabId, text, lenBefore, isPassword);
  if (refused) {
    // a key that was only queued could still land: leave the field empty either way
    await clearFocused(tabId, el.frameId);
    return {
      error: 'fast_type: key presses do not reach this page — its Chrome window is not the focused window (on a Mac: another app is in front, the screen is locked, or Chrome is on another Space), and a password is never put in without real key presses, so nothing was typed (the field was emptied)',
      code: 'password_needs_key_presses', keyPresses: false, focused: where(el),
      hint: 'ask the user to click into the Chrome window (or unlock the screen), then fast_click the password field and fast_type {text, clear:true} again — or hand the sign-in to the user with fast_handoff',
    };
  }

  // Read the (post-insert) focused element back, in whatever frame it lives.
  // Best-effort — fall back to the pre-insert probe.
  let after = el;
  try { after = await probeFocus(tabId); } catch {}
  const tail = {
    typed: text.length, cleared: !!clear, forced: forced || undefined, typedInto: where(after),
    ...(keys ? {} : { keyPresses: false, note: 'key presses do not reach this tab (it is not in front, or its window is not focused): the text went in without key events. Where a page needs real typing (a sign-in refused as wrong), bring it to front (fast_switch {tabId, focus:true}) and fast_type again with clear:true' }),
  };
  // More characters than were there plus what was typed: the field held a value the
  // page could not see before typing — a browser-autofilled password reads "" to
  // scripts until the first real input, then the typed text lands AFTER it (fb#31
  // PointClickCare on eden-edge: 15 typed, 30 in the field). Never a value to submit.
  if (typeof lenBefore === 'number' && after.editable && typeof after.valueLen === 'number' && after.valueLen > lenBefore + text.length) {
    return {
      verified: false,
      reason: `the field holds ${after.valueLen} characters after typing ${text.length} into ${lenBefore}: it already had a value the page could not read (a browser-autofilled password does this), so it now holds that value AND the typed text. Do not submit it; fast_type the same text again with clear:true`,
      code: 'field_longer_than_typed',
      ...tail,
    };
  }
  if (!after.readable) {
    return { verified: false, reason: after.reason || 'unreadable: value not readable', ...tail };
  }
  const live = String(after.value == null ? '' : after.value);
  const holds = clear ? live === text : live.includes(text);
  if (holds) return { verified: true, ...tail };
  if (after.valueLen > live.replace(/…$/, '').length) {
    return { verified: false, reason: `unreadable: the field holds ${after.valueLen} characters, more than the 300-character read-back window, so the value could not be confirmed`, ...tail };
  }
  return {
    verified: false,
    reason: `the field reads ${JSON.stringify(live)} after typing, not the text sent — the page reformatted, rejected or redirected it; do not report the text as entered`,
    ...tail,
  };
}

// Map a key name to the fields CDP's dispatchKeyEvent needs. Covers common
// named keys, letters, and digits — enough for shortcuts (Ctrl+A, Cmd+C) and
// navigation keys. Unknown multi-char names pass through as-is.
const NAMED_KEYS = {
  Enter: { keyCode: 13, code: 'Enter', key: 'Enter' },
  Tab: { keyCode: 9, code: 'Tab', key: 'Tab' },
  Escape: { keyCode: 27, code: 'Escape', key: 'Escape' },
  Backspace: { keyCode: 8, code: 'Backspace', key: 'Backspace' },
  Delete: { keyCode: 46, code: 'Delete', key: 'Delete' },
  ArrowUp: { keyCode: 38, code: 'ArrowUp', key: 'ArrowUp' },
  ArrowDown: { keyCode: 40, code: 'ArrowDown', key: 'ArrowDown' },
  ArrowLeft: { keyCode: 37, code: 'ArrowLeft', key: 'ArrowLeft' },
  ArrowRight: { keyCode: 39, code: 'ArrowRight', key: 'ArrowRight' },
  Home: { keyCode: 36, code: 'Home', key: 'Home' },
  End: { keyCode: 35, code: 'End', key: 'End' },
  PageUp: { keyCode: 33, code: 'PageUp', key: 'PageUp' },
  PageDown: { keyCode: 34, code: 'PageDown', key: 'PageDown' },
  Space: { keyCode: 32, code: 'Space', key: ' ' },
};
function keyInfo(k) {
  if (NAMED_KEYS[k]) return NAMED_KEYS[k];
  const s = String(k);
  if (s.length === 1) {
    const up = s.toUpperCase();
    const cc = up.charCodeAt(0);
    if (up >= 'A' && up <= 'Z') return { keyCode: cc, code: `Key${up}`, key: s };
    if (up >= '0' && up <= '9') return { keyCode: cc, code: `Digit${up}`, key: s };
    return { keyCode: cc, code: '', key: s };
  }
  return { keyCode: 0, code: s, key: s };
}

// fast_scroll {wheel:true}: a real mouse-wheel scroll (CDP Input mouseWheel) at the centre of
// `selector` (else of the viewport). Pages that load more on wheel/scroll events (Messages for
// web loading older bubbles) see it as a person's scroll. `pixels` (default -800 = up) per step,
// `steps` (1-20, default 3).
export async function wheelScroll({ tabId: callTabId, selector, pixels, steps } = {}) {
  const got = await getInjectableTab(callTabId);
  if (got.error) return got;
  const tabId = got.tab.id;
  const dy = typeof pixels === 'number' && pixels !== 0 ? pixels : -800;
  const n = Math.min(20, Math.max(1, Number.isInteger(steps) ? steps : 3));
  const [{ result: at }] = await chrome.scripting.executeScript({
    target: { tabId }, world: 'ISOLATED', args: [selector || null],
    func: (sel) => {
      const el = sel ? document.querySelector(sel) : null;
      if (sel && !el) return { error: `selector "${sel}" not found` };
      const r = el ? el.getBoundingClientRect() : { left: 0, top: 0, width: innerWidth, height: innerHeight };
      const s = el || document.scrollingElement;
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), before: s ? s.scrollTop : 0 };
    },
  });
  if (at?.error) return at;
  // A hidden tab may never ack real input (no frames): each step is time-boxed, and a wheel that
  // did not land falls back to a page wheel event + scrollBy, reported as mode:'page'.
  const boxed = (p) => Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), 2500))]);
  let real = await boxed(cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y, button: 'none', buttons: 0 }));
  for (let i = 0; i < n && real; i++) {
    real = await boxed(cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x, y: at.y, deltaX: 0, deltaY: dy }));
    await new Promise((r) => setTimeout(r, 120));
  }
  if (!real) {
    await chrome.scripting.executeScript({
      target: { tabId }, world: 'ISOLATED', args: [selector || null, dy, n],
      func: (sel, d, k) => {
        const el = (sel && document.querySelector(sel)) || document.scrollingElement;
        for (let i = 0; i < k; i++) {
          el.dispatchEvent(new WheelEvent('wheel', { deltaY: d, deltaMode: 0, bubbles: true, cancelable: true, composed: true }));
          el.scrollBy(0, d);
        }
      },
    });
  }
  const [{ result: after }] = await chrome.scripting.executeScript({
    target: { tabId }, world: 'ISOLATED', args: [selector || null],
    func: (sel) => { const s = (sel && document.querySelector(sel)) || document.scrollingElement; return s ? s.scrollTop : 0; },
  });
  return { wheel: true, mode: real ? 'input' : 'page', steps: n, deltaY: dy, at: { x: at.x, y: at.y }, scrollTopBefore: at.before, scrollTopAfter: after, tabId };
}
