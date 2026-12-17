import { getActiveTab, missingTabError, reinjectPageScript } from '../util.js';
import { setTargetTab, clearTargetTab, resolveTargetTab } from './targetTab.js';
import { trailOf } from './trail.js';
import { listSheets } from './sheet.js';
import { openGuard, closeGuard } from './leaveGuard.js';

// ── SINGLE SOURCE OF TRUTH for "which tab does the assistant act on?" ──────────────
// Every action/snapshot/overlay must resolve its tab through these, NOT through
// chrome.tabs.query({active:true}). The designated target tab (a concrete
// pinned id) wins whenever one is set & still alive; only when NO target is
// pinned do we fall back to the active tab. This is the core fix for the
// cloud-relay case: the user sits on the claude.ai tab while the assistant drives
// another, so target tab ≠ active tab.

// Resolve the full tab OBJECT the assistant should act on: the call's own `tabId` when
// it names one (null if that tab is gone — never another tab), else the pinned
// target if alive, else the active tab. Returns null if none exists.
export async function getTargetTab(tabId) {
  return (await getActiveTab(tabId)) || null;
}

// Resolve just the tab id the assistant should act on. Returns undefined if none.
export async function getTargetTabId(tabId) {
  return (await getTargetTab(tabId))?.id;
}


export async function handleTabAction(action, args = {}) {
  if (action === 'fast_tab')    return openTab(args);
  if (action === 'fast_nav')    return navigateTab(args);
  if (action === 'fast_list')   return listTabs(args);
  if (action === 'fast_close')  return closeTab(args);
  if (action === 'fast_switch') return switchTab(args);
  return { error: `Unknown tab action: ${action}` };
}

// Bring a tab's OWNING WINDOW to the foreground. `active:true` on tabs.create
// only makes the tab active WITHIN its window — it does NOT focus the window.
// So a default (foreground) fast_tab whose tab lands in a non-focused window is
// still backgrounded as far as captureVisibleTab is concerned (it only grabs the
// active tab of the focused window), which is exactly the reported screenshot
// failure. Focusing the window is what makes the new tab truly foreground &
// screenshottable. Window-focus is INDEPENDENT of the targetTab pin: pinning
// routes actions, focusing decides what's on-screen — we do both, separately.
async function focusTabWindow(tab) {
  if (tab?.windowId !== undefined) await raiseWindow(tab.windowId);
}

// Raise a window: a MINIMIZED one is restored first. `focused:true` alone does not take a window out of the Dock on
// macOS, so its tabs stayed document.visibilityState "hidden" however often they were switched to (HO-261217-042139:
// a WhatsApp Web video upload needs the tab visible; three sends stopped at an empty composer).
// Every chrome.windows / scripting call here is bounded by STEP_MS: on a VM with no RDP session (aliya-sites,
// HO-261217-090540) a window call or a page probe can stay unanswered, and fast_switch then hung past the relay's 30 s.
const STEP_MS = 1000;
export const bounded = (p, ms = STEP_MS) => Promise.race([Promise.resolve(p).catch(() => null), new Promise((r) => setTimeout(() => r(null), ms))]);
export async function raiseWindow(windowId) {
  const w = await bounded(chrome.windows.get(windowId));
  if (w?.state === 'minimized') await bounded(chrome.windows.update(windowId, { state: 'normal' }));
  await bounded(chrome.windows.update(windowId, { focused: true }));
}

// chrome.tabs.create RESOLVES BEFORE the navigation commits: the new tab's `.url`
// is "" and only `.pendingUrl` holds the target. Any action that then resolves the
// pinned target and gates on isInjectableUrl(tab.url) (actions/index.js) sees "" and
// fails with `Restricted URL: ` — note the EMPTY url after the colon, which is the
// signature of this race. Between two separate MCP tool calls the model's round-trip
// hides it; inside fast_batch the steps run back-to-back and it fired EVERY time
// (reproduced on example.com: fast_tab → fast_snapshot = "Restricted URL: ").
// settleLoaded polls chrome.tabs.get rather than listening for onUpdated: a load that
// finished before a listener attached would burn the whole timeout on every fast_tab.
//
// Wait for the tab's page to finish loading (status 'complete' with a committed URL),
// capped at waitMs (default 10000). An ordinary page returns at its load. A redirect
// CHAIN is waited out (live Azure 0a0b5258: fast_tab returned on
// portal.azure.com/auth/login/ with an empty snapshot, one hop before the app): after a
// load, if the page is not the URL asked for or sits on a login/auth/signin/oauth path,
// watch LOAD_HOP_MS for the next navigation and wait for its load; an auth path with no
// navigation yet is watched up to AUTH_HOLD_MS (a real sign-in page stays and returns
// then). Returns { url, redirected:[host+path of each page passed through] } (url null:
// tab gone).
const LOAD_HOP_MS = 300, AUTH_HOLD_MS = 3000;
const AUTH_PATH = /(^|[\/_.-])(login|logon|auth|signin|sign-in|oauth\d*)([\/_.?-]|$)/i;
const pageKey = (u) => { try { const x = new URL(u); return x.host + x.pathname; } catch { return String(u || ''); } };
async function settleLoaded(tabId, waitMs, askedUrl) {
  const cap = typeof waitMs === 'number' ? waitMs : 10000;
  const deadline = Date.now() + cap;
  const passed = [];
  const get = async () => { try { return await chrome.tabs.get(tabId); } catch { return null; } };
  const loaded = async () => {
    for (;;) {
      const t = await get();
      if (!t) return null;
      if (t.status === 'complete' && t.url) return t;
      if (Date.now() >= deadline) return t;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  for (;;) {
    const t = await loaded();
    if (!t) return { url: null, redirected: passed };
    const url = t.url || t.pendingUrl || '';
    if (Date.now() >= deadline || t.status !== 'complete') return { url: url || null, redirected: passed };
    const key = pageKey(url);
    const auth = AUTH_PATH.test((() => { try { return new URL(url).pathname; } catch { return ''; } })());
    const moved = askedUrl && key !== pageKey(askedUrl);
    if (!auth && !moved) return { url, redirected: passed };
    // watch for the next hop: a navigation starting (status leaves complete) or the URL changing
    const holdUntil = Math.min(deadline, Date.now() + (auth ? AUTH_HOLD_MS : LOAD_HOP_MS));
    let hopped = false;
    while (Date.now() < holdUntil) {
      await new Promise((r) => setTimeout(r, 50));
      const n = await get();
      if (!n) return { url: null, redirected: passed };
      if (n.status !== 'complete' || pageKey(n.url || n.pendingUrl) !== key) { hopped = true; break; }
    }
    if (!hopped) return { url, redirected: passed };
    passed.push(key);
  }
}

// A SCOPED call — one carrying its own `tabId`, or `scoped:true` (the per-session helper
// always sends it: PIN-REDESIGN §3, bug #21) — leaves the browser's global target alone
// and focuses no window: the caller learns the new tab from the result's `tabId`, so a
// second session's untargeted calls can't land in it. With a `tabId` the new tab opens in
// that tab's window. Unscoped calls (connectors that rely on the target) pin it and focus it.
async function openTab({ url, background, waitMs, tabId: callTabId, scoped }) {
  if (typeof callTabId === 'number' || scoped === true) {
    let windowId;
    if (typeof callTabId === 'number') { try { windowId = (await chrome.tabs.get(callTabId)).windowId; } catch {} }
    const tab = await chrome.tabs.create({ url, active: !background, ...(windowId !== undefined ? { windowId } : {}) });
    const landed = await settleLoaded(tab.id, waitMs, url);
    return { id: tab.id, tabId: tab.id, url: landed.url || tab.pendingUrl || tab.url, ...(landed.redirected.length ? { redirected: landed.redirected } : {}) };
  }
  // active:true → foreground-within-window (the parameter default); we ALSO
  // focus the owning window below so "foreground" actually holds on-screen.
  const opts = { url, active: !background };
  try {
    const tab = await chrome.tabs.create(opts);
    // A tab the assistant opens is a tab the assistant means to drive — pin it so subsequent
    // actions target it even though the user's focus may be elsewhere. Pinning
    // and focusing are independent: the pin is set regardless of background.
    await setTargetTab(tab.id);
    // Default (foreground): focus the owning window so the tab is truly on-screen
    // and captureVisibleTab/screenshot work without a fast_switch first. When
    // background:true we deliberately leave focus alone (active:false above).
    if (!background) await focusTabWindow(tab);
    const landed = await settleLoaded(tab.id, waitMs, url);
    return { id: tab.id, tabId: tab.id, url: landed.url || tab.pendingUrl || tab.url, ...(landed.redirected.length ? { redirected: landed.redirected } : {}), targetTab: tab.id };
  } catch (e) {
    if (!/no current window/i.test(e?.message || '')) throw e;
    // Cold-started SW with no current window: pick any normal window, else
    // create one.
    const [win] = await chrome.windows.getAll({ windowTypes: ['normal'] });
    if (win) {
      const tab = await chrome.tabs.create({ ...opts, windowId: win.id });
      await setTargetTab(tab.id);
      if (!background) await focusTabWindow(tab);
      const landed = await settleLoaded(tab.id, waitMs, url);
      return { id: tab.id, tabId: tab.id, url: landed.url || tab.pendingUrl || tab.url, ...(landed.redirected.length ? { redirected: landed.redirected } : {}), targetTab: tab.id };
    }
    const created = await chrome.windows.create({ url, focused: !background });
    const tab = created.tabs?.[0];
    if (tab?.id !== undefined) await setTargetTab(tab.id);
    const landed = tab?.id !== undefined ? await settleLoaded(tab.id, waitMs, url) : { url: null, redirected: [] };
    return { id: tab?.id, tabId: tab?.id, url: landed.url || url, ...(landed.redirected.length ? { redirected: landed.redirected } : {}), targetTab: tab?.id };
  }
}

// True if the MAIN-world page.js self-attached window.__fastlink.run in the tab.
// This is the SAME liveness check the per-action bridge uses (its
// {__fastlinkMissing} sentinel fires when window.__fastlink.run is absent) — so
// the post-nav health-check and the per-action self-heal agree on "is the page
// channel live?".
async function probeContentScript(tabId) {
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN',
      func: () => !!(window.__fastlink && window.__fastlink.run && window.__fastlink.masksCards),
    });
    return result === true;
  } catch {
    return false;
  }
}

// Probe the MAIN-world page.js a few times with a short settle between tries.
// The declarative content-script injection re-attaches window.__fastlink on the
// new document, but it RACES fast_nav's return: right after load 'complete' the
// script may not have executed yet, so the first probe misses a script that's
// about to attach (and a snapshot taken then comes back empty / networkIdle
// falsely reports idle against the not-yet-live script). Returns true as soon as
// the channel responds.
async function probeUntilLive(tabId, tries = 3, gapMs = 150) {
  for (let i = 0; i < tries; i++) {
    if (await probeContentScript(tabId)) return true;
    if (i < tries - 1) await new Promise((r) => setTimeout(r, gapMs));
  }
  return false;
}

async function navigateTab({ url, waitMs, tabId: callTabId }) {
  const tab = await getTargetTab(callTabId);
  if (!tab) return { error: typeof callTabId === 'number' ? missingTabError(callTabId) : 'No active tab' };
  // No "Leave site?" prompt for our own navigation (fb#42): answered until the nav settled.
  await openGuard(tab.id, { answerPending: true });
  let landed;
  try {
    await chrome.tabs.update(tab.id, { url });
    // Wait for the navigation to actually finish (and any redirect hop after it) —
    // without this, a subsequent step in fast_batch lands while Chrome is mid-tear-down
    // of the old page, and our content script's window.__fastlink may be missing.
    landed = await settleLoaded(tab.id, waitMs, url);
  } finally { closeGuard(tab.id); }
  const hops = landed.redirected.length ? { redirected: landed.redirected } : {};
  // HEALTH-CHECK the page channel before returning. The pre-injected page.js can
  // be (a) not-yet-attached because the declarative injection races our return,
  // or (b) stale/missing because the extension was reloaded after the tab opened
  // (snapshot empty, networkIdle falsely idle, screenshot readback fails). Probe
  // with a short settle to absorb (a); if it's still not live, re-inject page.js
  // in the same MAIN world as the manifest and re-probe ONCE to fix (b).
  let contentScript = (await probeUntilLive(tab.id)) ? 'fresh' : 'stale';
  if (contentScript === 'stale') {
    if (await reinjectPageScript(tab.id) && await probeContentScript(tab.id)) contentScript = 'reinjected';
  }
  // Still not live (restricted chrome:// URL, crashed renderer, or inject
  // blocked) → surface 'stale' WITH a clear, machine-readable hint so the caller
  // doesn't silently chase empty snapshots; re-navigating is the recovery path.
  if (contentScript === 'stale') {
    return {
      id: tab.id, tabId: tab.id, url: landed.url || url, ...hops, contentScript,
      hint: 'FastLink\'s content script is not live in the navigated tab — snapshot/click/wait may return empty or falsely idle. fast_nav to the same URL to recover. (Restricted chrome:// / extension-gallery URLs cannot be driven.)',
    };
  }
  return { id: tab.id, tabId: tab.id, url: landed.url || url, ...hops, contentScript };
}

// EVERY window, not just the current one. A currentWindow-only list hid every tab in any other
// window, e.g. one fast_tab opened on its no-current-window path, so nothing could see or close
// those tabs and they leaked (the hvm bench rig reached 100+ tabs, 5.3 GB). Not
// windowType:'normal' either: a page's window.open popup is a 'popup' window, and it leaks the
// same way. `active` is per window, so `windowId` says which window each tab is active in.
// The CURRENT window's tabs come FIRST: callers that take "the first active tab" when nothing is
// pinned (fast-dxt/server/batch.js tabUrl) keep meaning the current window, as before.
// Then the page targets that are not tabs (the Google Pay payment sheet): {targetId, kind:'sheet', …}.
const VISIBLE_WAIT_MS = 1500;

async function listTabs(args = {}) {
  const all = await chrome.tabs.query({});
  let cur = new Set();
  try { cur = new Set((await chrome.tabs.query({ currentWindow: true })).map((t) => t.id)); } catch { /* no current window */ }
  const tabs = [...all.filter((t) => cur.has(t.id)), ...all.filter((t) => !cur.has(t.id))];
  const pinnedId = (await resolveTargetTab())?.id;
  // `trail`: the tab's timestamped URL changes (trail.js ring, ≤50) — a watcher
  // polling every few seconds still sees a 2s stop.
  const sheets = await listSheets(Array.isArray(args.sheetHosts) ? args.sheetHosts : null);
  // windowState: 'normal' | 'maximized' | 'fullscreen' | 'minimized' (a minimized window's tabs are all hidden)
  const winState = new Map();
  try { for (const w of await chrome.windows.getAll()) winState.set(w.id, w.state); } catch {}
  const rows = await Promise.all(tabs.map(async t => {
    const trail = await trailOf(t.id);
    return {
      id: t.id, windowId: t.windowId, url: t.url, title: t.title, active: t.active,
      ...(winState.has(t.windowId) ? { windowState: winState.get(t.windowId) } : {}),
      status: t.status,   // 'loading' | 'complete': the relay's batch waits on it after a navigation
      ...(t.id === pinnedId ? { targetTab: true } : {}),
      ...(trail.length ? { trail } : {}),
    };
  }));
  return [...rows, ...sheets];
}

// `match` wins over `tabId`: a per-session client fills tabId with its own tab on
// every call, so an explicit match is what the model actually asked for.
export async function findTab({ tabId, match }) {
  if (match) {
    const m = String(match).toLowerCase();
    const tabs = await chrome.tabs.query({});
    return tabs.find(t => (t.url || '').toLowerCase().includes(m) || (t.title || '').toLowerCase().includes(m));
  }
  if (typeof tabId === 'number') {
    try { return await chrome.tabs.get(tabId); } catch {}
  }
  return null;
}

const CLOSE_WAIT_MS = 5000;
function removeAndWait(tabId) {
  const gone = new Promise((resolve) => {
    const done = () => { clearTimeout(timer); chrome.tabs.onRemoved.removeListener(onRemoved); resolve(); };
    const onRemoved = (id) => { if (id === tabId) done(); };
    const timer = setTimeout(done, CLOSE_WAIT_MS);
    chrome.tabs.onRemoved.addListener(onRemoved);
  });
  return chrome.tabs.remove(tabId).then(() => gone);
}

async function closeTab(args) {
  const target = await findTab(args);
  if (!target) return { error: 'No matching tab to close' };
  // No "Leave site?" prompt for our own close (fb#42): answered until the tab is really gone
  // (tabs.remove can resolve before the page's beforeunload runs).
  await openGuard(target.id, { answerPending: true });
  try { await removeAndWait(target.id); } finally { closeGuard(target.id); }
  return { closed: { id: target.id, url: target.url, title: target.title }, tabId: target.id };
}

async function switchTab(args = {}) {
  // Explicit release: drop the pin so actions resolve the active tab again.
  if (args.clear || args.release || args.unpin) {
    await clearTargetTab();
    return { cleared: true };
  }
  const target = await findTab(args);
  if (!target) return { error: 'No matching tab found. Try fast_list to see available tabs.' };
  // PIN the resolved tabId. This is the core fix: a URL-substring switch
  // resolves to a CONCRETE id and pins it, so it holds even if focus later
  // snaps back to another tab (e.g. the claude.ai chat tab). Pinning happens
  // before the focus change so the pin is set even if focus is rejected.
  await setTargetTab(target.id);
  // focus:false only pins: every read/act routes by the pin (and a screenshot of
  // a pinned background tab goes through CDP), so nothing needs the tab on screen.
  // A script polling a tab (WhatsApp Web) then never raises Chrome. Mirrors
  // fast_tab background:true — the tab is neither activated nor its window focused.
  if (args.focus === false) {
    return { id: target.id, tabId: target.id, url: target.url, title: target.title, targetTab: target.id, focused: false };
  }
  // Bringing the tab to the foreground is best-effort — if the user clicks
  // away, the pin (not focus) is what routes subsequent actions.
  await bounded(chrome.tabs.update(target.id, { active: true }));
  if (target.windowId !== undefined) await raiseWindow(target.windowId);
  const out = { id: target.id, tabId: target.id, url: target.url, title: target.title, targetTab: target.id };
  // Did the page really get focus, and is it really visible? Chrome can raise its own window but cannot take the
  // screen from another app (macOS forbids it), and then key presses do not reach the page (fb#32 mac1: focus:true
  // came back ok, fast_type got no keys). A page whose window is covered (an always-on-top panel counts), on another
  // Space or still minimized stays visibilityState "hidden": uploads and media that need a visible page then stall.
  // Visibility follows the window a moment after it is restored, so it is read again for up to VISIBLE_WAIT_MS.
  const probe = async () => {
    const r = await bounded(chrome.scripting.executeScript({ target: { tabId: target.id, frameIds: [0] }, world: 'ISOLATED', func: () => ({ focus: document.hasFocus(), vis: document.visibilityState }) }));
    return r?.[0]?.result || null;
  };
  let p = await probe();
  for (const t0 = Date.now(); p && p.vis === 'hidden' && Date.now() - t0 < VISIBLE_WAIT_MS;) { await new Promise((r) => setTimeout(r, 150)); p = await probe(); }
  if (p) {
    out.pageFocused = p.focus === true;
    out.visible = p.vis === 'visible';
    let state = null;
    state = (await bounded(chrome.windows.get(target.windowId)))?.state || null;
    if (state) out.windowState = state;
    if (!out.visible) {
      out.note = `the tab is active in its window, but the page is still hidden (visibilityState "hidden"${state ? `, window ${state}` : ''}): the window is covered by another window (an always-on-top panel counts), on another Space, or the screen is locked. Uploads and media that need a visible page will stall until it is uncovered.`;
    } else if (!out.pageFocused) {
      out.note = 'the tab is visible, but Chrome is not the focused app (another app is in front): key presses will not reach it until the user clicks into the Chrome window';
    }
  }
  return out;
}
