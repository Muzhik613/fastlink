import { handleTabAction, getTargetTab, getTargetTabId } from './tab.js';
import { showCallDetails, extraActions, moneyGuard } from '../callHooks.js';
import { guarded } from './leaveGuard.js';
import { drawIfHidden, drawnWait } from './drawTab.js';
import { takeScreenshot }  from './screenshot.js';
import { getText }         from './text.js';
import { clickXY, typeText, wheelScroll, focusedFrame } from './input.js';
import { handoffActions } from './handoff.js';
import { updateSelf } from '../reloadSelf.js';
import { fetchInPage } from './fetchInPage.js';
import { uploadFiles } from './upload.js';
import { watchStart, watchStop } from './watch.js';
import { captureStart } from './capture.js';
import '../cardMask.js';
import { sheetAction } from './sheet.js';
import { waitForNetworkIdle, pendingNow } from './waitIdle.js';
import { frameRead, waitTextAnyFrame, snapshotWithFrames, actWithFrames, inNamedFrame, keyPressInFocus, withFrameHitSnapshot, framesAppeared, withSelectorFrameHint, capRead, READ_MAX, READ_MAX_FULL } from './frames.js';
import { isInjectableUrl, missingTabError, wakeTab, explainHostRefused, executeMasked, reinjectPageScript } from '../util.js';
import { gateCall } from '../paymentGate.js';
import { hasSecret, fillSecrets, secretBox } from './secretFill.js';
import { moneyCall, moneySheet } from '../moneyGuard.js';
import { checkExpectedSite } from '../siteGuard.js';
const CM = globalThis.__fastlinkCardMask;   // the one card-masking rule (src/cardMask.js)

const TAB_ACTIONS  = new Set(['fast_tab', 'fast_nav', 'fast_list', 'fast_close', 'fast_switch']);
const PAGE_ACTIONS = new Set([
  'fast_snapshot', 'fast_click', 'fast_fill', 'fast_wait',
  'fast_select_option', 'fast_scroll',
  'fast_key_press',
]);

// Actions that can SUBMIT a form / follow a link / otherwise trigger a top-level
// navigation. When executeScript's ack is lost because the navigation tore down
// the MAIN-world frame before the click handler returned, the navigation ITSELF
// is the evidence the action fired — so for these we treat a frame-removal error
// as SUCCESS (navigated) instead of failing the step (BUG-2 sub-bug). READ
// actions (fast_snapshot, fast_text, …) are deliberately excluded: a frame
// loss there is a real failure and must keep erroring. (Of these,
// fast_click / fast_select_option / fast_key_press flow through runBridge;
// fast_click_xy uses the CDP input path and never hits this code — listed
// here for completeness / future-proofing.)
const NAVIGATING_ACTIONS = new Set([
  'fast_click', 'fast_click_xy', 'fast_key_press', 'fast_select_option',
]);

// executeScript rejection messages that mean the MAIN-world FRAME was torn down
// (a navigation removed it) — as opposed to the TAB being gone/closed/restricted
// (TAB_GONE_RE). Matched case-insensitively against the RAW chrome error string.
const FRAME_REMOVED_RE = /frame with id \d+ was removed|frame was removed|no frame with id|frame.*detached/i;
const TAB_GONE_RE = /no tab with id|cannot access|chrome:\/\/|the tab was closed|tab was discarded/i;

let __evtSeq = 0;

// ── What the model reads ─────────────────────────────────────────────────────
// Only what a caller acts on leaves the extension: no timings or internal bookkeeping
// (logs keep those), no value repeated under a second name, no URL that did not change.
// One pass at the exit, over the result and the per-field / per-step / snapshot parts.
const DEBUG_KEYS = new Set(['timing', 'elapsedMs', 'waitedMs', 'totalMatches', 'valueSet', 'kind', 'via', 'opened', 'panelIds', 'triedOpen', 'tried', 'snapshotFresh', 'targetTab', 'field', 'selectField']);
const SETTLE_HINT_RE = /\s*\|?\s*page was still changing when this snapshot was taken[^|]*/;
function slimItem(it) {
  if (!it || typeof it !== 'object') return it;
  const o = { ...it };
  if (o.innerText && o.innerText === o.text) delete o.innerText;
  if (o.text && (o.text === o.value || o.text === o.label) && o.label) delete o.text;   // a field reads label + value
  if (o.name && (o.name === o.text || o.name === o.label)) delete o.name;
  if (o.ariaLabel && (o.ariaLabel === o.label || o.ariaLabel === o.text)) delete o.ariaLabel;
  return o;
}
function slimSnapshot(sn) {
  if (!sn || typeof sn !== 'object') return sn;
  const o = { ...sn };
  if (Array.isArray(o.items)) o.items = o.items.map(slimItem);
  if (Array.isArray(o.frames)) o.frames = o.frames.map(slimSnapshot);
  if (o.dialog && Array.isArray(o.dialog.items)) o.dialog = { ...o.dialog, items: o.dialog.items.map(slimItem) };
  return o;
}
function slimResult(r, depth = 0) {
  if (!r || typeof r !== 'object' || Array.isArray(r) || depth > 3 || typeof r.dataUrl === 'string') return r;
  const o = {};
  for (const [k, v] of Object.entries(r)) {
    if (DEBUG_KEYS.has(k)) continue;
    if (k === 'willNavigate' && v === false) continue;
    if (k === 'index' && typeof v === 'number' && depth === 0 && r.clicked) continue;
    if (k === 'contentScript' && v === 'fresh') continue;
    o[k] = v;
  }
  if (o.urlChanged === false) { delete o.url; delete o.urlChanged; }
  if (typeof o.hint === 'string') { const h = o.hint.replace(SETTLE_HINT_RE, '').replace(/^\s*\|\s*/, '').trim(); if (h) o.hint = h; else delete o.hint; }
  // a successful click names what it hit in one short string (its label, else text)
  if (o.clicked && typeof o.clicked === 'object') {
    const c = o.clicked;
    const name = String(c.label || c.text || c.ariaLabel || c.innerText || c.tag || '').replace(/\s+/g, ' ').trim();
    o.clicked = name.length > 60 ? name.slice(0, 59) + '…' : name;
  }
  if (o.snapshot) o.snapshot = slimSnapshot(o.snapshot);
  if (Array.isArray(o.items) || Array.isArray(o.frames)) Object.assign(o, slimSnapshot({ items: o.items, frames: o.frames }));
  if (!o.items) delete o.items;
  if (!o.frames) delete o.frames;
  for (const bag of ['fields', 'results']) {
    if (o[bag] && typeof o[bag] === 'object') {
      o[bag] = Array.isArray(o[bag]) ? o[bag].map((x) => slimResult(x, depth + 1)) : Object.fromEntries(Object.entries(o[bag]).map(([k, v]) => [k, slimResult(v, depth + 1)]));
    }
  }
  return o;
}

// ---------------------------------------------------------------------------
// User "Stop" pause gate (SAFETY N2 kill-switch). The popup's Stop button sets
// chrome.storage.session['fastlink.drivingPaused']; while true, EVERY action is
// refused at this last line before the browser acts (instant, every client). Cached in a module var and kept fresh
// via storage.onChanged so the hot path never awaits a storage read.
// ---------------------------------------------------------------------------
const PAUSE_KEY = 'fastlink.drivingPaused';
let drivingPaused = false;
try {
  chrome.storage.session.get(PAUSE_KEY).then((o) => { drivingPaused = !!o?.[PAUSE_KEY]; }).catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes[PAUSE_KEY]) drivingPaused = !!changes[PAUSE_KEY].newValue;
  });
} catch {}
// Fire-and-forget overlay notification on the tab the call DRIVES (not whatever
// tab the user is looking at). Never blocks the action path; swallows errors
// (overlay missing on chrome:// pages, etc.).
function notifyOverlay(tabId, payload) {
  if (typeof tabId !== 'number') return;
  try { chrome.tabs.sendMessage(tabId, { fastlink: 'event', ...payload }, () => void chrome.runtime.lastError); } catch {}
}

// Actions that resolve their own tab: the tab actions (fast_tab opens one,
// fast_switch/fast_close find one, fast_list reads all) and fast_screenshot,
// which defaults to the user's FOREGROUND tab. Every other action acts on one page.
const SELF_TARGETING = new Set([...TAB_ACTIONS, 'fast_screenshot', 'fast_update', 'fast_watch_stop']);
// Tab actions whose result names a different tab by design (the new, switched-to or closed one).
const RAW_ITEMS = new Set(['fast_watch', 'fast_capture', 'fast_watch_stop']);
const NAMES_OWN_TAB = new Set(['fast_tab', 'fast_list', 'fast_close', 'fast_switch', 'fast_update', 'fast_watch_stop']);

export async function dispatchAction(action, rawArgs) {
  let args = rawArgs || {};
  // Hard stop: the user paused driving from the popup. Refuse every action with
  // a clear, assistant-relayable message until they resume. Checked before the
  // action runs so nothing touches the page while paused.
  if (drivingPaused) {
    return await stampTab({ error: 'Paused by the user — driving is stopped. Resume it from the FastLink popup to continue.' }, args.tabId);
  }
  // The page a call acts on is fixed ONCE here: the call's own `tabId`
  // (PIN-REDESIGN §3 — the global target is left alone), else the current target
  // tab. Every step of the call (frames, waits, companion screenshot) then reads
  // args.tabId, so a parallel call that re-pins the target mid-flight can't
  // divert it.
  // A call that names a tab acts on THAT tab or fails: a tabId that is present but not a
  // number (e.g. "1220610012") is refused, never read as "no tab" (which meant the target tab).
  // A page target that is not a tab (the Google Pay sheet): read / click it over the debugger.
  if (args.targetId != null) {
    // the Google Pay sheet pays: with the payment gate on, its clicks need an approval for the driven tab's site
    if (action !== 'fast_snapshot' && action !== 'fast_list') {
      const g = await gateCall('fast_click_xy', { tabId: typeof args.tabId === 'number' ? args.tabId : undefined }, { getTab: (id) => getTargetTab(id), executeMasked, forceCheckout: true });
      if (g.error) return g;
    }
    const m = await moneySheet(action, args, { config: moneyGuard, getTab: (id) => getTargetTab(id), probe: (tabId, a) => injectPageAction('__money_probe', { ...a, tabId }) });
    if (m.error) return m;
    const r = CM.redactDeep(await sheetAction(action, m.args));
    await m.after(r);
    return r && typeof r === 'object' && 'error' in r ? r : { result: r };
  }
  if (args.tabId != null && typeof args.tabId !== 'number') {
    return { error: `tabId must be a number (a tab id from fast_list); got ${JSON.stringify(args.tabId)}. Nothing was run.`, code: 'bad_tab' };
  }
  const askedTab = typeof args.tabId === 'number' ? args.tabId : null;
  if (!SELF_TARGETING.has(action) && typeof args.tabId !== 'number') {
    const id = await getTargetTabId();
    if (typeof id === 'number') args = { ...args, tabId: id };
  }
  // A call may carry the caller's deadline (notAfter): if it only gets here after it (it
  // waited in the tab queue), the caller has given up and may retry, so don't run it.
  if ('notAfter' in args) {
    const { notAfter, ...rest } = args;
    args = rest;
    if (Number.isFinite(notAfter) && Date.now() > notAfter) return await stampTab({ error: 'not run: the caller\'s deadline passed while this call waited', code: 'expired' }, args.tabId);
  }
  // The relay approved this write for one site; refuse if the tab moved off it.
  {
    const guard = await checkExpectedSite(action, args, async (id) => (await chrome.tabs.get(id)).url);
    args = guard.args;
    if (guard.error) return await stampTab(guard.error, args.tabId);
  }
  // The payment gate (paymentGate.js): refuses card / pay actions on an unapproved checkout tab, or hands page.js
  // and fast_type the verdict (__gate) for target-level checks. Any __gate the caller sent is dropped.
  let gateNote = null;
  {
    const g = await gateCall(action, args, { getTab: (id) => getTargetTab(id), executeMasked });
    if (g.error) return await stampTab(g, args.tabId);
    args = g.args;
    if (args.__gateNote) { gateNote = args.__gateNote; delete args.__gateNote; }
  }
  // The money guard (moneyGuard.js, operator build): every money action is judged by the element it activates, and
  // needs this payment's approval. Any __money / moneyApproval the caller sent is consumed here.
  let moneyAfter = async () => {};
  {
    const m = await moneyCall(action, args, {
      config: moneyGuard, getTab: (id) => getTargetTab(id),
      probe: (tabId, a) => injectPageAction('__money_probe', { ...a, tabId }),
    });
    if (m.error) return await stampTab(m, args.tabId);
    args = m.args;
    moneyAfter = m.after;
  }
  const evtId = ++__evtSeq;
  const overlayTab = typeof args.tabId === 'number' ? args.tabId : await getTargetTabId();
  notifyOverlay(overlayTab, { phase: 'start', id: evtId, action, args: showCallDetails ? overlayArgs(action, args) : undefined });
  try {
    // card numbers are masked in every string of every result (cardMask.js redactDeep)
    const tRun = Date.now();
    // fast_fetch returns a site API's raw body to a service: masking 13-19 digit runs would corrupt it (EAN-13 product codes)
    // a 'Leave site?' raised while an action that can navigate runs is FastLink's doing (leaveGuard.js)
    const raw = await guarded(action, args.tabId, () => runOne(action, args));
    // a watch's items are the caller's own fields: never slimmed like snapshot items (which drop `name`/`text`)
    const r = action === 'fast_fetch' ? slimResult(raw) : RAW_ITEMS.has(action) ? CM.redactDeep(raw) : slimResult(CM.redactDeep(raw));
    await moneyAfter(r);
    // debug-only phase timings (page.js `_debug`): add the service worker's whole time — frame
    // routing, dry runs, bridge round trips — so page time and extension time can be told apart
    if (r && typeof r === 'object' && r._debug && typeof r._debug === 'object') r._debug = { ...r._debug, swTotalMs: Date.now() - tRun };
    // Pass error payloads through whole — diagnostics/available/etc. must survive to the LLM.
    if (r && typeof r === 'object' && 'error' in r && r.error !== undefined) {
      notifyOverlay(overlayTab, { phase: 'end', id: evtId, ok: false, error: showCallDetails ? r.error : 'failed' });
      return await stampTab(r, actedTabId(r, args));
    }
    let result = r;
    if (gateNote && typeof result === 'object' && result !== null) result.paymentGate = gateNote;
    if (args?.screenshot && typeof result === 'object' && result !== null) {
      try {
        // Companion screenshot rides the action's result, so it must show the tab
        // the action DROVE (the pinned/driven tab — backgrounded in relay mode),
        // not the user's foreground tab. preferTarget keeps that pin-aware capture;
        // only the standalone fast_screenshot tool defaults to the foreground tab.
        const shot = await takeScreenshot({ format: args.screenshotFormat, preferTarget: true, tabId: args.tabId });
        if (shot?.dataUrl) result.screenshot = shot;
      } catch (e) {
        result.screenshotError = e?.message || String(e);
      }
    }
    notifyOverlay(overlayTab, { phase: 'end', id: evtId, ok: true });
    // Belt and braces: a page action asked for tab N must report tab N. Anything else is an
    // error the caller sees (fast_tab/fast_close/fast_switch name their own tab by design).
    const acted = actedTabId(result, args);
    if (askedTab != null && !NAMES_OWN_TAB.has(action) && acted !== askedTab) {
      return await stampTab({ error: `${action} was asked to act on tab ${askedTab} but reports tab ${acted}. Treat the result as wrong; check that tab with fast_list.`, code: 'wrong_tab', askedTab, actedTab: acted }, acted);
    }
    return await stampTab({ result }, acted);
  } catch (e) {
    const msg = e?.message || String(e);
    notifyOverlay(overlayTab, { phase: 'end', id: evtId, ok: false, error: showCallDetails ? msg : 'failed' });
    return await stampTab({ error: msg }, args.tabId);
  }
}

// The tab a call actually acted on: the one its result names (fast_tab's new tab,
// fast_switch's target, fast_close's closed tab, a screenshot's captured tab),
// else the call's own tab.
function actedTabId(r, args) {
  if (r && typeof r === 'object' && typeof r.tabId === 'number') return r.tabId;
  return args.tabId;
}

// Stamp `tabId` and `origin` of the tab ACTED ON onto every result envelope
// (PIN-REDESIGN §2; SIGNUP-SPEC §5.2). The relay caches the origin per device for
// the per-origin consent gate + audit log; reading it from the same tab the
// action ran against closes the eval-TOCTOU gap. With no known tab (fast_list,
// a released pin) the current target tab is stamped. Best-effort: never let
// origin resolution fail an action — omit it on error (a closed tab has none).
async function stampTab(envelope, tabId) {
  try {
    const tab = typeof tabId === 'number' ? await getTargetTab(tabId) : await getTargetTab();
    const id = typeof tabId === 'number' ? tabId : tab?.id;
    if (typeof id === 'number') envelope.tabId = id;
    if (tab?.url && /^https?:/.test(tab.url)) envelope.origin = new URL(tab.url).origin;
  } catch {}
  return envelope;
}

async function runOne(action, args) {
  if (action === 'fast_tab' || action === 'fast_nav') return withLandedSnapshot(await handleTabAction(action, args), args);
  if (TAB_ACTIONS.has(action))      return handleTabAction(action, args);
  if (action === 'fast_screenshot') return takeScreenshot(args);
  if (action === 'fast_text')       return getText(args);
  if (Object.hasOwn(extraActions, action)) return extraActions[action](args);
  if (Object.hasOwn(handoffActions, action)) return handoffActions[action](args);
  if (action === 'fast_update')     return updateSelf();
  if (action === 'fast_fetch')      return fetchInPage(args);
  if (action === 'fast_upload')     return uploadFiles(args);
  if (action === 'fast_watch')      return watchStart(args);
  if (action === 'fast_capture')    return captureStart(args);
  if (action === 'fast_watch_stop') return watchStop(args);
  if (action === 'fast_scroll' && args?.wheel) return wheelScroll(args);
  if (action === 'fast_click_xy')   return clickXY(args);
  if (action === 'fast_type')       return typeText(args);
  if (action === 'fast_frame_read') return frameRead(args);
  // DOM tools reach visible frames with their own documents (frames.js): the same page.js runs
  // inside them, results come back in top-page space
  if (action === 'fast_snapshot') {
    const a = args || {};
    const ctx = await frameCtx(a.tabId);
    await drawIfHidden(ctx.tabId);
    let r = await snapshotWithFrames(ctx, a);
    // a named frame that is not there, in a tab nobody sees: it may be waiting to be drawn
    if (a.frame && r?.error && await drawIfHidden(ctx.tabId, { force: true })) r = await snapshotWithFrames(ctx, a);
    return capRead(r, a.full ? READ_MAX_FULL : READ_MAX, { full: !!a.full });
  }
  if (action === 'fast_key_press') {
    const ctx = await frameCtx(args.tabId);
    const fid = await focusedFrame(ctx.tabId);
    if (fid === null) return { error: 'fast_key_press: focus is inside a frame FastLink cannot reach, so the key was not sent (nothing done)', code: 'focus_unreachable', hint: 'fast_click the field (it may be in a frame: fast_snapshot lists frames), then fast_type' };
    return keyPressInFocus(ctx, args, fid);
  }
  if (action === 'fast_secret_key') return secretBox.issue(args);
  if (action === 'fast_fill' && hasSecret(args)) { const ctx = await frameCtx(args.tabId); return withAppeared(ctx, await fillSecrets(args, { ctx, act: actWithFrames })); }
  if (FRAME_AWARE.has(action)) { const ctx = await frameCtx(args.tabId); await drawIfHidden(ctx.tabId); return withAppeared(ctx, await actWithFrames(ctx, action, args)); }
  // fast_scroll {frame}: scroll inside one visible frame (its document or a scroller in it)
  if (action === 'fast_scroll' && args?.frame) return inNamedFrame(await frameCtx(args.tabId), 'fast_scroll', args);
  // fast_wait {frame}: a wait scoped to one visible frame (text or selector)
  if (action === 'fast_wait' && args?.frame) { const ctx = await frameCtx(args.tabId); await drawIfHidden(ctx.tabId); return withAppeared(ctx, await inNamedFrame(ctx, 'fast_wait', args)); }
  if (action === 'fast_wait' && args?.text && !args?.selector) {
    // A text wait searches the top document (page.js) AND every rendered
    // sub-frame, cross-origin included (frames.js). With networkIdle/domready
    // the text is still the real signal (SPAs long-poll, so pure idle can time
    // out forever): resolve on it and REPORT the network state.
    const idle = !!(args.networkIdle || args.domready);
    const a = { ...args, timeoutMs: args.timeoutMs || (idle ? 10000 : 5000) };
    const ctx = await frameCtx(a.tabId);
    let r = await drawnWait(ctx.tabId, a.timeoutMs, () => waitTextAnyFrame(a, () => injectPageAction('fast_wait', a), { cancelTop: () => cancelPageWaits(ctx.tabId) }));
    r = await withFrameHitSnapshot(ctx, r, a);   // a hit in a frame carries that frame's items
    if (idle && r && typeof r === 'object' && !r.error) { const pending = await pendingNow(ctx.tabId); r = { ...r, networkIdle: pending === 0, pending }; }
    return withAppeared(ctx, r);
  }
  if (action === 'fast_wait' && (args?.networkIdle || args?.domready)) {
    // selector + networkIdle: the selector is the signal, the network state is reported
    if (args.selector) {
      const r = await injectPageAction('fast_wait', { ...args, timeoutMs: args.timeoutMs || 10000 });
      if (r && typeof r === 'object' && !r.error) { const pending = await pendingNow(args.tabId); return { ...r, networkIdle: pending === 0, pending }; }
      return withSelectorFrameHint(await frameCtx(args.tabId), r, args.selector);
    }
    return waitForNetworkIdle(args);
  }
  if (action === 'fast_wait' && args?.selector) { const ctx = await frameCtx(args.tabId); return withSelectorFrameHint(ctx, await drawnWait(ctx.tabId, args.timeoutMs, () => injectPageAction(action, args)), args.selector); }
  if (PAGE_ACTIONS.has(action))     return injectPageAction(action, args);
  return { error: `Unknown action: ${action}` };
}

// What the in-page overlay may show of a call: never a value the caller types or fills.
// HO-261216-040317: the overlay printed fast_type's text, a password, on the user's screen.
// The overlay names the action and its target (a label, a URL); typed text becomes its length,
// fill values are dropped (field names stay), uploads are names and sizes, batch steps likewise.
export function overlayArgs(action, args) {
  if (!args || typeof args !== 'object') return args;
  const out = { ...args };
  if (action === 'fast_type' && typeof out.text === 'string') out.text = `${out.text.length} characters`;
  if ('value' in out) delete out.value;
  if ('secret' in out) delete out.secret;
  if ('values' in out) delete out.values;
  if (out.fields && typeof out.fields === 'object') out.fields = Object.fromEntries(Object.keys(out.fields).map((k) => [k, '']));
  if (action === 'fast_upload' && Array.isArray(out.files)) out.files = out.files.map((f) => ({ name: f?.name, bytes: Math.floor(String(f?.data || '').length * 3 / 4) }));
  if (Array.isArray(out.actions)) out.actions = out.actions.map(overlayStep);
  return out;
}
// one fast_batch step: {name, args}, or a branch {ifFound, then:[…], else:[…]}
function overlayStep(st) {
  if (!st || typeof st !== 'object') return st;
  const o = { ...st };
  if (o.args) o.args = overlayArgs(o.name, o.args);
  for (const k of ['then', 'else']) if (Array.isArray(o[k])) o[k] = o[k].map(overlayStep);
  return o;
}

const FRAME_AWARE = new Set(['fast_click', 'fast_fill', 'fast_select_option']);
// fast_tab / fast_nav return the page they landed on: the same bounded preview an
// action carries, visible frames' items included, so the first read is not a separate call.
// The snapshot reads the tab the action landed on (r.tabId), not the global target.
async function withLandedSnapshot(r, args) {
  if (r && typeof r === 'object' && !r.error && typeof r.tabId === 'number') await drawIfHidden(r.tabId);
  if (!r || typeof r !== 'object' || r.error || args.noSnapshot === true || args.noSnapshot === 'true') return r;
  const snap = await snapshotWithFrames(await frameCtx(r.tabId), { autoCap: true, ...(args.full ? { full: true } : {}), ...(typeof args.limit === 'number' ? { limit: args.limit } : {}) });
  if (!snap || snap.error) return r;
  return { ...r, ...(snap.url ? { url: snap.url } : {}), snapshot: snap };
}
// One line on an action/wait result when a frame appeared after the last fast_snapshot.
async function withAppeared(ctx, r) {
  if (!r || typeof r !== 'object') return r;
  let line = null;
  try { line = await framesAppeared(ctx); } catch {}
  return line ? { framesAppeared: line, ...r } : r;
}
// The page.js bridge addressed by frame (0 = the top document) on the call's tab
// (`tabId`, else the target tab), bound once so every frame step hits that tab.
async function frameCtx(tabId) {
  const target = await getTargetTab(tabId);
  const id = target?.id ?? tabId;
  return { tabId: id, topUrl: target?.url || '', run: (frameId, action, a, documentId) => injectPageAction(action, { ...a, tabId: id }, frameId, documentId) };
}

// Stop page.js's still-running fast_wait polls in the tab (a sub-frame answered
// first). Best-effort: a tab that navigated has nothing to stop.
async function cancelPageWaits(tabId) {
  if (typeof tabId !== 'number') return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN',
      func: () => (window.__fastlink && window.__fastlink.cancelWaits ? window.__fastlink.cancelWaits() : 0),
    });
  } catch {}
}

// Tiny bridge: page.js is pre-injected as a MAIN-world content script and
// self-attaches window.__fastlink.run. This 1-line ship replaces the old
// ~640-line runPageAction serialization on every call. When page.js isn't
// attached it returns a SENTINEL ({__fastlinkMissing}) rather than a human
// error string, so injectPageAction can distinguish "script gone" (→ reinject
// + retry) from a real page-action error and self-heal silently.
// The result crosses executeScript as a JSON STRING, not an object: Chrome
// marshals returned objects through base::Value dicts, which SORT keys
// alphabetically — the leading `verified` / `truncated` / `url` fields the model
// must read first would land after `snapshot`. A string keeps the page's order.
// Args cross as a JSON string for the same reason: `fields:{…}` must be filled
// (and reported) in the caller's order, not alphabetically.
function pageBridge(action, argsJson) {
  // `masksCards`: page.js from before card masking (a tab opened before the update) counts
  // as missing, so it is re-injected or refused, never run.
  if (!window.__fastlink || !window.__fastlink.run || !window.__fastlink.masksCards) {
    // which part is missing: page.js itself, or (page.js there) the card mask in this world
    return { __fastlinkMissing: true, attached: !!(window.__fastlink && window.__fastlink.run), mask: !!globalThis.__fastlinkCardMask };
  }
  let args = {}; try { args = JSON.parse(argsJson) || {}; } catch {}
  // Prototype.js (1.6+) adds Array/String/… .prototype.toJSON, which turns every array in the result into a JSON
  // string ("items":"[{…}]"). Set the page's own toJSONs aside while the result is serialized (Date's native one stays).
  const stringify = (r) => {
    const held = [];
    for (const P of [Array.prototype, String.prototype, Number.prototype, Boolean.prototype, Object.prototype]) {
      if (Object.prototype.hasOwnProperty.call(P, 'toJSON')) { held.push([P, Object.getOwnPropertyDescriptor(P, 'toJSON')]); try { delete P.toJSON; } catch {} }
    }
    try { return JSON.stringify(r); } finally { for (const [P, d] of held) { try { Object.defineProperty(P, 'toJSON', d); } catch {} } }
  };
  return Promise.resolve(window.__fastlink.run(action, args)).then((r) => (r === undefined ? null : stringify(r)));
}


// Run the page bridge in the target tab's MAIN world. Returns the bridge's
// value, OR a {__injectError} sentinel when executeScript itself throws (tab
// closed / navigated to a restricted URL mid-flight).
// Wall-clock deadline on the in-page script: a stuck page action must not
// outlive the relay's 30s call timeout, or the NEXT call on the tab's queue waits
// behind it. A deadline, not a retry — the caller gets a structured "page busy".
const BRIDGE_DEADLINE_MS = 20000;
const BRIDGE_DEADLINE_MAX_MS = 28000;   // under the relay's 30s call limit
// `documentId`: run in that exact document or not at all (a secret's checked page, secretFill.js).
async function runBridge(tabId, action, args, frameId = 0, documentId = null) {
  const t0 = Date.now();
  // fast_wait answers at its own timeoutMs; the bridge backstop sits just past it
  // (room for the post-match snapshot), never at a 20s floor — a floor turned a
  // hung 10s wait into a silent 20s one (live Azure: 10000 → 19.8s, 15000 → 19.9s).
  const deadlineMs = action === 'fast_wait'
    ? Math.min(BRIDGE_DEADLINE_MAX_MS, (Number(args?.timeoutMs) || 5000) + 2500)
    : BRIDGE_DEADLINE_MS;
  try {
    const exec = chrome.scripting.executeScript({
      target: { tabId, ...(documentId ? { documentIds: [documentId] } : { frameIds: [frameId] }) }, world: 'MAIN', func: pageBridge, args: [action, JSON.stringify(args || {})],
    });
    const raced = await Promise.race([exec, new Promise((r) => setTimeout(() => r({ __deadline: true }), deadlineMs))]);
    if (raced && raced.__deadline) {
      exec.catch(() => {});
      return { error: 'page busy', phase: action, elapsedMs: Date.now() - t0, hint: `${action} did not return within ${Math.round(deadlineMs / 1000)}s — the page is re-rendering or frozen; fast_wait for text of the settled view, then retry` };
    }
    const [{ result }] = raced;
    return typeof result === 'string' ? JSON.parse(result) : result;
  } catch (e) {
    // Keep the raw chrome message ALONGSIDE the human-readable wrapper so the
    // caller can classify the failure (frame-teardown-on-navigation vs the tab
    // genuinely being gone) without re-matching against our own wrapper text.
    const raw = e?.message || String(e);
    let url = '';
    try { url = (await chrome.tabs.get(tabId)).url; } catch {}
    const refused = explainHostRefused(raw, url);
    return { __injectError: refused ? `${action}: ${refused}` : `${action}: could not inject into target tab ${tabId} (${raw}). The tab may have been closed or navigated to a restricted URL.`, __injectRaw: raw };
  }
}


// What the page last did, for when the bridge comes back empty. Tiny and its own call:
// it must survive the frame that just died (a fresh frame answers with nothing recorded).
async function probePageState(tabId, frameId = 0) {
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] }, world: 'MAIN',
      func: () => ({ url: location.href, lastDispatch: (window.__fastlink || {}).lastDispatch || null, lastError: (window.__fastlink || {}).lastError || null }),
    });
    return result || {};
  } catch (e) {
    return { gone: true, why: e?.message || String(e) };
  }
}

async function injectPageAction(action, args, frameId = 0, documentId = null) {
  // Resolve the tab to act on through the single source of truth (the call's own
  // tabId, else the pinned target if set & alive, else the active tab) and inject
  // by explicit id, so snapshots/clicks/fills land on the tab the assistant is driving
  // even when the user's focus has snapped back to another tab.
  const target = await wakeTab(await getTargetTab(args?.tabId));
  if (!target?.id) return { error: typeof args?.tabId === 'number' ? missingTabError(args.tabId) : 'No tab to act on (no pinned target and no active tab).' };
  if (!isInjectableUrl(target.url)) return { error: `Restricted URL: ${target.url}` };

  const beforeUrl = target.url;
  let result = await runBridge(target.id, action, args, frameId, documentId);

  // HEALTH-CHECK / AUTO-REINJECT. After an extension reload the MAIN-world
  // page.js is gone from already-open tabs (window.__fastlink undefined) while
  // the relay control channel stays UP — so fast_status reads "connected"
  // and the tab looks healthy, but page actions would silently no-op (empty
  // snapshot, indexing:true, no error). The bridge reports that as
  // {__fastlinkMissing}; re-inject page.js and retry ONCE so the tab self-heals.
  if (result && result.__fastlinkMissing) {
    const ok = await reinjectPageScript(target.id, frameId);
    if (ok) result = await runBridge(target.id, action, args, frameId, documentId);
    // Still not attached (restricted URL, crashed renderer, inject blocked) →
    // return a DISTINCT, machine-readable error instead of a silent empty
    // result, so the assistant/the relay can tell the user to reload the tab.
    if (ok && result && result.__fastlinkMissing && result.attached && !result.mask) {
      return {
        error: 'card_mask_not_loaded',
        hint: 'FastLink\'s card mask would not load in this page (or frame), and FastLink never reads fields without it, so nothing was done. Reload the tab and retry; if it persists, send fast_feedback with the page URL.',
      };
    }
    if (!ok || (result && result.__fastlinkMissing)) {
      return {
        error: 'content_script_not_live',
        hint: 'Reload the target tab to resume — FastLink\'s content script is not running in it (the extension was reloaded after this tab opened) and could not be re-injected.',
      };
    }
  }

  // executeScript itself failed (tab closed / restricted mid-flight).
  if (result && result.__injectError) {
    const raw = String(result.__injectRaw || result.__injectError);
    // BUG-2 sub-bug: a NAVIGATING action (e.g. a Submit click / link-follow)
    // makes the page navigate, which removes the MAIN-world frame BEFORE the
    // injected handler's ack returns — so executeScript rejects with "Frame with
    // ID 0 was removed." even though the action fired and the page navigated
    // correctly. For navigating actions, a frame-teardown is PROOF the action
    // worked, not a failure: report SUCCESS (navigated:true) so the step is
    // ok and a fast_batch continues (the server-side settle re-binds the next
    // step on the new page). Guard rails: only when the TAB itself isn't gone
    // (TAB_GONE_RE still errors), and only for NAVIGATING_ACTIONS — a frame loss
    // during a READ action stays an error so we never mask a real failure.
    if (NAVIGATING_ACTIONS.has(action) && FRAME_REMOVED_RE.test(raw) && !TAB_GONE_RE.test(raw)) {
      return { ok: true, navigated: true, note: 'action triggered navigation; old frame torn down before ack' };
    }
    return { error: result.__injectError };
  }

  // null/undefined from the injected script: the page context never answered — it threw,
  // or (live stopwatch.net) the click navigated and took the frame down mid-answer. Never
  // hand back a bare "no value": ask the page what it last did and say whether the action
  // had already dispatched, so the model knows whether the page moved.
  if (result == null) {
    const probe = await probePageState(target.id, frameId);
    const dispatched = probe.lastDispatch && Date.now() - probe.lastDispatch.at < 30000 ? probe.lastDispatch : null;
    const movedTo = probe.url && probe.url !== beforeUrl ? probe.url : null;
    if (movedTo || probe.gone) {
      // the frame was replaced: for an action that can navigate this is what success looks like
      const note = `the page navigated${movedTo ? ` to ${movedTo}` : ''} before ${action} could answer${dispatched ? `; the ${dispatched.action} on "${dispatched.target}" HAD already been dispatched` : ''}`;
      return NAVIGATING_ACTIONS.has(action)
        ? { ok: true, navigated: true, ...(movedTo ? { url: movedTo } : {}), ...(dispatched ? { clicked: dispatched.target } : {}), note }
        : { error: `${action}: ${note}`, navigated: true, dispatched: !!dispatched };
    }
    const why = probe.lastError && Date.now() - probe.lastError.at < 30000 ? probe.lastError.message : null;
    return {
      error: `${action}: the page context did not return a result${why ? ` — it threw: ${why}` : ' (no exception recorded — the frame was replaced or the script was cut off)'}`,
      dispatched: !!dispatched,
      ...(dispatched ? { note: `the ${dispatched.action} on "${dispatched.target}" HAD already been dispatched — the page may have changed; read it before retrying` } : {}),
    };
  }
  return result;
}
