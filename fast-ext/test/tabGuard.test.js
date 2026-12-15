// fb#49: a session drives only its own tabs (opened, switched to, its popups, or claimed).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTabGuard, DRIVE_ACTIONS } from '../src/tabGuard.js';

const fakeApi = () => { const m = {}; return { storage: { session: { get: async (k) => ({ [k]: m[k] }), set: async (o) => Object.assign(m, o) } } }; };

test('a session may not drive a tab it did not open or switch to; reads are never refused', async () => {
  const g = createTabGuard({ api: fakeApi() });
  const r = await g.check('A', 'fast_nav', { url: 'https://ilsos.gov' }, 41);
  assert.equal(r.code, 'tab_not_yours');
  assert.match(r.error, /Tab 41 is not this session's.*claim:true/);
  for (const read of ['fast_snapshot', 'fast_text', 'fast_screenshot', 'fast_wait', 'fast_list', 'fast_watch']) assert.equal(await g.check('A', read, {}, 41), null, read);
  assert.equal(await g.check(null, 'fast_nav', {}, 41), null, 'no session, no check');
  assert.equal(await g.check('A', 'fast_nav', {}, null), null, 'no tab to guard');
});

test('fast_tab and fast_switch grant the tab to that session only', async () => {
  const g = createTabGuard({ api: fakeApi() });
  await g.ended('A', 'fast_tab', { url: 'x' }, { result: { tabId: 7 }, tabId: 7 });
  await g.ended('A', 'fast_switch', { match: 'inbox' }, { result: { switched: true }, tabId: 9 });
  await g.ended('A', 'fast_tab', {}, { error: 'failed' });
  assert.equal(await g.check('A', 'fast_click', {}, 7), null);
  assert.equal(await g.check('A', 'fast_fill', {}, 9), null);
  assert.equal((await g.check('B', 'fast_click', {}, 7)).code, 'tab_not_yours', 'another session may not');
});

test('claim:true takes the tab for the session; later calls need no claim', async () => {
  const g = createTabGuard({ api: fakeApi() });
  assert.equal(await g.check('A', 'fast_type', { claim: true }, 5), null);
  assert.equal(await g.check('A', 'fast_key_press', {}, 5), null);
  assert.equal((await g.check('B', 'fast_key_press', {}, 5)).code, 'tab_not_yours');
});

test('a popup the session owns (sessionTabs) counts; grants go with the session and the tab', async () => {
  const g = createTabGuard({ api: fakeApi(), owns: async (o, t) => o === 'A' && t === 12 });
  assert.equal(await g.check('A', 'fast_click', {}, 12), null);
  await g.ended('A', 'fast_tab', {}, { tabId: 3 });
  await g.sessionEnded('A');
  assert.equal((await g.check('A', 'fast_click', {}, 3)).code, 'tab_not_yours');
  await g.check('C', 'fast_click', { claim: true }, 4);
  await g.tabRemoved(4);
  assert.equal((await g.check('C', 'fast_click', {}, 4)).code, 'tab_not_yours');
});

test('the guarded tools match the relay schemas that offer claim', async () => {
  const { TOOLS } = await import('../../fastlink-relay/tools.js');
  const { EVALUATE_TOOL } = await import('../../fastlink-relay/tools.js');
  const offered = [...TOOLS, EVALUATE_TOOL].filter((t) => t.inputSchema?.properties?.claim).map((t) => t.name).sort();
  assert.deepEqual(offered, [...DRIVE_ACTIONS].sort());
});

test('one holder: a switch or claim by another session takes the tab; the first is then refused', async () => {
  const g = createTabGuard({ api: fakeApi() });
  await g.ended('A', 'fast_switch', {}, { tabId: 20 });
  for (const step of ['fast_click', 'fast_type', 'fast_upload', 'fast_click', 'fast_key_press']) assert.equal(await g.check('A', step, {}, 20), null, `A ${step}: one switch covers every step`);
  await g.ended('B', 'fast_switch', {}, { tabId: 20 });
  assert.equal(await g.check('B', 'fast_click', {}, 20), null);
  const r = await g.check('A', 'fast_click', {}, 20);
  assert.equal(r.code, 'tab_not_yours');
  assert.match(r.error, /held by another session/);
  assert.equal(await g.check('A', 'fast_click', { claim: true }, 20), null, 'claim takes it back');
  assert.equal((await g.check('B', 'fast_type', {}, 20)).code, 'tab_not_yours');
  await g.sessionEnded('A');
  assert.equal((await g.check('B', 'fast_type', {}, 20)).code, 'tab_not_yours', 'a freed tab is no one\'s');
});
