// sessionTabs.js — tabs a FastLink session opened are closed when that session is done with them.
//
// fb#45 (Alex's Mac, 12-08): Claude sessions left "a gazillion tabs" open. The relay stamps every
// call frame with `owner` (the caller's MCP session id). A tab is OWNED by a session when:
//   • its fast_tab opened it (unless the call passed keep:true), or
//   • it is a popup / new tab opened from a tab where that session just acted (a click that opened
//     a window), or from a tab the session already owns.
// A tab a session only switched to or navigated is never owned; a tab the user opened never is.
//
// An owned tab is closed:
//   • when its session ends: the relay sends {type:'session_end', owner} (the helper ends its MCP
//     session on exit), or
//   • after IDLE_MS with no call from its own session on that tab (a session that vanished
//     without ending: killed helper, closed claude.ai chat).
// Never closed: a pinned tab, a Messages for web tab, a tab the user has since brought to the
// front himself (adopted = his now), the last tab of the last window (closing it quits Chrome).
// State lives in chrome.storage.session: it survives a service-worker restart and is dropped with
// the tab ids when Chrome restarts.

export const IDLE_MS = 30 * 60_000;
export const POPUP_WINDOW_MS = 10_000;     // a new tab within this long after a session's call on its opener is that session's
export const REAP_ALARM = 'fastlink-session-tabs';
const KEY = 'fastlink.sessionTabs';
const SELF_ACTIVATION_MS = 3_000;           // tab activations FastLink itself causes (our own closes, its fast_tab/fast_switch)

const KEEP_URL = [/^https:\/\/messages\.google\.com\//i];   // Messages for web: never closed

export function protectedUrl(url) {
  return KEEP_URL.some((re) => re.test(String(url || '')));
}

// tabs: { [tabId]: { owner, at } }   at = the owner's last call on that tab
export function createSessionTabs({ api = globalThis.chrome, now = () => Date.now(), idleMs = IDLE_MS, log = () => {} } = {}) {
  let tabs = null;                                   // loaded lazily from storage.session
  const recent = new Map();                          // tabId -> { owner, until } : a session acted there just now
  let quietUntil = 0;                                // activations caused by our own closes are not the user's
  let chain = Promise.resolve();

  async function load() {
    if (tabs) return tabs;
    try { tabs = (await api.storage.session.get(KEY))[KEY] || {}; } catch { tabs = {}; }
    return tabs;
  }
  async function save() { try { await api.storage.session.set({ [KEY]: tabs }); } catch { /* memory only */ } }
  // every change runs in order: a call ending, a popup appearing and a reap never interleave
  const serial = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };

  const actedTab = (reply, args) => {
    const r = reply?.result;
    if (typeof reply?.tabId === 'number') return reply.tabId;
    if (typeof r?.tabId === 'number') return r.tabId;
    return typeof args?.tabId === 'number' ? args.tabId : null;
  };

  // A call is about to run: mark its tab busy for `owner` (popups it opens become that session's).
  function callStarted(owner, action, args, tabId) {
    if (!owner) return;
    const t = typeof args?.tabId === 'number' ? args.tabId : tabId;
    if (typeof t === 'number') recent.set(t, { owner, until: Infinity });
    quietUntil = Math.max(quietUntil, now() + SELF_ACTIVATION_MS);
  }

  // The call answered: fast_tab's new tab becomes the session's; its own tab's clock restarts.
  function callEnded(owner, action, args, reply, startedTab) {
    if (!owner) return Promise.resolve();
    return serial(async () => {
      await load();
      const t = actedTab(reply, args);
      for (const id of [startedTab, typeof args?.tabId === 'number' ? args.tabId : null, t]) {
        if (typeof id === 'number' && recent.get(id)?.owner === owner) recent.set(id, { owner, until: now() + POPUP_WINDOW_MS });
      }
      quietUntil = Math.max(quietUntil, now() + SELF_ACTIVATION_MS);
      const failed = !reply || ('error' in reply && reply.error !== undefined);
      if (action === 'fast_tab' && !failed && typeof t === 'number' && args?.keep !== true) {
        tabs[t] = { owner, at: now() };
        recent.set(t, { owner, until: now() + POPUP_WINDOW_MS });
        log('own', { tabId: t, by: 'fast_tab' });
        await save();
        return;
      }
      if (typeof t === 'number' && tabs[t]?.owner === owner) { tabs[t].at = now(); await save(); }
    });
  }

  // webNavigation.onCreatedNavigationTarget: a tab/window opened FROM sourceTabId.
  function tabOpened(sourceTabId, tabId) {
    return serial(async () => {
      await load();
      const r = recent.get(sourceTabId);
      const owner = (r && r.until >= now()) ? r.owner : tabs[sourceTabId]?.owner;
      if (!owner || tabs[tabId]) return;
      tabs[tabId] = { owner, at: now() };
      recent.set(tabId, { owner, until: now() + POPUP_WINDOW_MS });
      log('own', { tabId, by: 'popup', from: sourceTabId });
      await save();
    });
  }

  // The user brought an owned tab to the front himself: it's his now, never closed by us.
  function tabActivated(tabId) {
    return serial(async () => {
      await load();
      if (!tabs[tabId] || now() < quietUntil) return;
      const r = recent.get(tabId);
      if (r && r.until >= now()) return;            // FastLink activated it (fast_tab / popup / fast_switch)
      delete tabs[tabId];
      log('adopted', { tabId });
      await save();
    });
  }

  function tabRemoved(tabId) {
    recent.delete(tabId);
    return serial(async () => { await load(); if (tabs[tabId]) { delete tabs[tabId]; await save(); } });
  }

  // Close the given owned tabs, skipping every protected one; protected ones are released.
  async function closeOwned(ids, why) {
    const closed = [];
    for (const id of ids) {
      let tab = null;
      try { tab = await api.tabs.get(Number(id)); } catch { /* gone */ }
      delete tabs[id];
      recent.delete(Number(id));
      if (!tab) continue;
      if (tab.pinned || protectedUrl(tab.url || tab.pendingUrl)) { log('kept', { tabId: tab.id, why: tab.pinned ? 'pinned' : 'protected' }); continue; }
      if (await lastTabOfLastWindow(tab)) { log('kept', { tabId: tab.id, why: 'last_tab' }); continue; }
      quietUntil = now() + SELF_ACTIVATION_MS;
      try { await api.tabs.remove(tab.id); closed.push(tab.id); } catch { /* closed meanwhile */ }
    }
    if (closed.length) log('closed', { why, tabIds: closed });
    await save();
    return closed;
  }

  async function lastTabOfLastWindow(tab) {
    try {
      const wins = await api.windows.getAll({ windowTypes: ['normal', 'popup'], populate: true });
      const others = wins.filter((w) => w.id !== tab.windowId);
      const mine = wins.find((w) => w.id === tab.windowId);
      return !others.length && (mine?.tabs?.length ?? 1) <= 1;
    } catch { return true; }
  }

  // The relay says this session ended: close every tab it still owns.
  function sessionEnded(owner) {
    if (!owner) return Promise.resolve([]);
    return serial(async () => {
      await load();
      const ids = Object.keys(tabs).filter((id) => tabs[id].owner === owner);
      return ids.length ? closeOwned(ids, 'session_end') : [];
    });
  }

  // Idle sweep: an owned tab with no call from its own session for idleMs (`idle` overrides: tests).
  function reap(idle = idleMs) {
    return serial(async () => {
      await load();
      const cut = now() - idle;
      const ids = Object.keys(tabs).filter((id) => tabs[id].at <= cut);
      return ids.length ? closeOwned(ids, 'idle') : [];
    });
  }

  const owned = () => serial(async () => ({ ...(await load()) }));

  return { callStarted, callEnded, tabOpened, tabActivated, tabRemoved, sessionEnded, reap, owned };
}
