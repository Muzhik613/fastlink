// fb#45: tabs a session opened close when it ends or idles; user tabs and protected tabs never do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionTabs, IDLE_MS, POPUP_WINDOW_MS } from '../src/sessionTabs.js';

function fakeChrome(tabs) {
  const store = {};
  const all = new Map(tabs.map((t) => [t.id, { windowId: 1, pinned: false, url: 'https://x.test/', ...t }]));
  return {
    all,
    removed: [],
    storage: { session: { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, structuredClone(o)) } },
    tabs: {
      get: async (id) => { const t = all.get(id); if (!t) throw new Error('No tab with id'); return t; },
      remove: async function (id) { all.delete(id); this.removedIds.push(id); },
      removedIds: [],
    },
    windows: { getAll: async () => { const w = new Map(); for (const t of all.values()) { if (!w.has(t.windowId)) w.set(t.windowId, { id: t.windowId, tabs: [] }); w.get(t.windowId).tabs.push(t); } return [...w.values()]; } },
  };
}

function rig(tabs) {
  let t = 1_000_000;
  const api = fakeChrome([{ id: 1 }, ...tabs]);   // tab 1: the user's own tab, always there
  const st = createSessionTabs({ api, now: () => t });
  return { api, st, advance: (ms) => { t += ms; }, closed: () => api.tabs.removedIds };
}
const ok = (tabId) => ({ result: { tabId }, tabId });

test('session end closes the tabs that session opened, and nothing else', async () => {
  const { st, closed } = rig([{ id: 10 }, { id: 11 }, { id: 20 }]);
  st.callStarted('A', 'fast_tab', { url: 'u' }, 1);
  await st.callEnded('A', 'fast_tab', { url: 'u' }, ok(10), 1);
  st.callStarted('A', 'fast_tab', { url: 'u' }, 1);
  await st.callEnded('A', 'fast_tab', { url: 'u' }, ok(11), 1);
  st.callStarted('B', 'fast_tab', { url: 'u' }, 1);
  await st.callEnded('B', 'fast_tab', { url: 'u' }, ok(20), 1);
  assert.deepEqual((await st.sessionEnded('A')).sort(), [10, 11]);
  assert.deepEqual(closed().sort(), [10, 11]);
  assert.deepEqual(Object.keys(await st.owned()), ['20']);
});

test('a tab a session only switched to or navigated is never its own', async () => {
  const { st, closed } = rig([{ id: 5 }]);
  for (const action of ['fast_switch', 'fast_nav', 'fast_click', 'fast_snapshot']) {
    st.callStarted('A', action, { tabId: 5 }, 5);
    await st.callEnded('A', action, { tabId: 5 }, ok(5), 5);
  }
  assert.deepEqual(await st.sessionEnded('A'), []);
  assert.deepEqual(closed(), []);
});

test('keep:true and a failed fast_tab are never tracked', async () => {
  const { st } = rig([{ id: 10 }, { id: 11 }]);
  await st.callEnded('A', 'fast_tab', { url: 'u', keep: true }, ok(10), 1);
  await st.callEnded('A', 'fast_tab', { url: 'u' }, { error: 'boom', tabId: 11 }, 1);
  assert.deepEqual(await st.owned(), {});
});

test('a popup from a tab the session just clicked in is its own; a later user-opened tab is not', async () => {
  const { st, advance, closed } = rig([{ id: 5 }, { id: 30 }, { id: 31 }]);
  st.callStarted('A', 'fast_click', { tabId: 5 }, 5);
  await st.tabOpened(5, 30);                      // opened while the click runs
  await st.callEnded('A', 'fast_click', { tabId: 5 }, ok(5), 5);
  advance(POPUP_WINDOW_MS + 1);
  await st.tabOpened(5, 31);                      // the user's own click in that tab, much later
  assert.deepEqual(await st.sessionEnded('A'), [30]);
  assert.deepEqual(closed(), [30]);
});

test('a tab opened from a tab the session owns is its own too', async () => {
  const { st, advance } = rig([{ id: 10 }, { id: 40 }]);
  await st.callEnded('A', 'fast_tab', { url: 'u' }, ok(10), 1);
  advance(POPUP_WINDOW_MS * 3);
  await st.tabOpened(10, 40);
  assert.deepEqual(Object.keys(await st.owned()).sort(), ['10', '40']);
});

test('idle: closed after 30 min without its own session acting on it; its session\'s calls keep it', async () => {
  const { st, advance, closed } = rig([{ id: 10 }, { id: 11 }]);
  await st.callEnded('A', 'fast_tab', { url: 'u' }, ok(10), 1);
  await st.callEnded('A', 'fast_tab', { url: 'u' }, ok(11), 1);
  advance(IDLE_MS - 60_000);
  await st.callEnded('A', 'fast_snapshot', { tabId: 11 }, ok(11), 11);   // A still uses 11
  await st.callEnded('B', 'fast_snapshot', { tabId: 10 }, ok(10), 10);   // another session's call doesn't count
  advance(120_000);
  assert.deepEqual(await st.reap(), [10]);
  assert.deepEqual(closed(), [10]);
});

test('never closed: pinned, Messages for web, the last tab of the last window', async () => {
  const { st, api, closed } = rig([{ id: 10, pinned: true }, { id: 11, url: 'https://messages.google.com/web/conversations' }]);
  await st.callEnded('A', 'fast_tab', { url: 'u' }, ok(10), 1);
  await st.callEnded('A', 'fast_tab', { url: 'u' }, ok(11), 1);
  assert.deepEqual(await st.sessionEnded('A'), []);
  assert.deepEqual(closed(), []);
  api.all.delete(1); api.all.delete(10); api.all.delete(11);
  api.all.set(12, { id: 12, windowId: 1, pinned: false, url: 'https://x.test/' });
  await st.callEnded('B', 'fast_tab', { url: 'u' }, ok(12), 1);
  assert.deepEqual(await st.sessionEnded('B'), []);
});

test('the user bringing an owned tab to the front makes it his; FastLink\'s own activations don\'t', async () => {
  const { st, advance } = rig([{ id: 10 }, { id: 11 }]);
  st.callStarted('A', 'fast_tab', { url: 'u' }, 1);
  await st.callEnded('A', 'fast_tab', { url: 'u' }, ok(10), 1);
  await st.tabActivated(10);                       // fast_tab itself made it active
  assert.ok((await st.owned())['10']);
  await st.callEnded('A', 'fast_tab', { url: 'u' }, ok(11), 1);
  advance(POPUP_WINDOW_MS + 5_000);
  await st.tabActivated(11);                       // the user clicked it, later
  assert.deepEqual(Object.keys(await st.owned()), ['10']);
});

test('a closed tab is forgotten; state survives a new instance (service-worker restart)', async () => {
  const { st, api } = rig([{ id: 10 }, { id: 11 }]);
  await st.callEnded('A', 'fast_tab', { url: 'u' }, ok(10), 1);
  await st.callEnded('A', 'fast_tab', { url: 'u' }, ok(11), 1);
  await st.tabRemoved(10);
  const again = createSessionTabs({ api });
  assert.deepEqual(Object.keys(await again.owned()), ['11']);
});
