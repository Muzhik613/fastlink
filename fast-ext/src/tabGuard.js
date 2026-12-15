// tabGuard.js — a session drives only the tabs that are its own.
//
// fb#49 (Alex's Mac, 12-14): a helper session navigated the user's WhatsApp Web tab to
// ilsos.gov. The relay stamps every call frame with `owner` (the caller's MCP session id). A
// call that DRIVES a tab (navigates, clicks, types, closes …) is refused, with code
// "tab_not_yours", unless that session may drive the tab:
//   • its fast_tab opened it (keep:true too),
//   • it fast_switch'ed to it (an explicit choice of that tab),
//   • a tab it already drives opened it (a popup / new tab from its click; sessionTabs.js), or
//   • the call says claim:true — the session takes the tab on purpose (the user asked for that
//     tab, e.g. "send this in my WhatsApp tab"); later calls need no claim.
// One session holds a tab at a time: the last one to open, switch to or claim it, until another
// session takes it or the holder ends. Reads (snapshot, text, screenshot, wait, list …) are never
// refused. A call without `owner` (no MCP session behind it) is not checked. Holders live in
// chrome.storage.session (dropped when Chrome restarts, with the tab ids).

// The tools that change a tab. Everything else reads.
export const DRIVE_ACTIONS = new Set([
  'fast_nav', 'fast_click', 'fast_click_xy', 'fast_fill', 'fast_type', 'fast_key_press', 'fast_select_option',
  'fast_scroll', 'fast_upload', 'fast_batch', 'fast_close', 'fast_evaluate',
]);   // same list as fastlink-relay/tools.js CLAIM_TOOLS (the schemas that offer `claim`)
const KEY = 'fastlink.tabHolders';

// holders: { [tabId]: owner }
export function createTabGuard({ api = globalThis.chrome, owns = async () => false } = {}) {
  let holders = null;
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
  async function load() {
    if (holders) return holders;
    try { holders = (await api.storage.session.get(KEY))[KEY] || {}; } catch { holders = {}; }
    return holders;
  }
  async function save() { try { await api.storage.session.set({ [KEY]: holders }); } catch { /* memory only */ } }
  const hold = async (owner, tabId) => { if (holders[tabId] !== owner) { holders[tabId] = owner; await save(); } };

  // Before a call runs: null (go ahead) or the error reply that refuses it.
  function check(owner, action, args, tabId) {
    if (!owner || !DRIVE_ACTIONS.has(action) || typeof tabId !== 'number') return Promise.resolve(null);
    return serial(async () => {
      await load();
      if (holders[tabId] === owner) return null;
      if (args?.claim === true) { await hold(owner, tabId); return null; }
      // its own popup: only while no other session has taken that tab
      if (holders[tabId] === undefined && await owns(owner, tabId)) { await hold(owner, tabId); return null; }
      const other = holders[tabId] !== undefined;
      return {
        error: other
          ? `Tab ${tabId} is held by another session (it opened, switched to or claimed it last), so "${action}" was not run. Use your own tab (fast_tab); or, only when the user asked you to use THAT tab, fast_switch to it or repeat the call with claim:true.`
          : `Tab ${tabId} is not this session's: it did not open it (fast_tab) or switch to it (fast_switch), so "${action}" was not run. It may be the user's own tab (their WhatsApp, inbox …). Open your own with fast_tab; or, only when the user asked you to use THAT tab, fast_switch to it or repeat the call with claim:true.`,
        code: 'tab_not_yours',
        tabId,
      };
    });
  }

  // After a call answered: the tab fast_tab opened, or fast_switch chose, is now this session's.
  function ended(owner, action, args, reply) {
    if (!owner || (action !== 'fast_tab' && action !== 'fast_switch')) return Promise.resolve();
    if (!reply || reply.error !== undefined) return Promise.resolve();
    const t = typeof reply.tabId === 'number' ? reply.tabId : typeof reply.result?.tabId === 'number' ? reply.result.tabId
      : typeof args?.tabId === 'number' ? args.tabId : null;
    if (t == null) return Promise.resolve();
    return serial(async () => { await load(); await hold(owner, t); });
  }

  function tabRemoved(tabId) {
    return serial(async () => { await load(); if (holders[tabId] !== undefined) { delete holders[tabId]; await save(); } });
  }
  function sessionEnded(owner) {
    return serial(async () => {
      await load();
      let changed = false;
      for (const [t, o] of Object.entries(holders)) if (o === owner) { delete holders[t]; changed = true; }
      if (changed) await save();
    });
  }
  return { check, ended, tabRemoved, sessionEnded };
}
