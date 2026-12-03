// fast_fetch runs only from a tab on one of the relay's pageOrigins (default: the URL's own origin).
import test from 'node:test';
import assert from 'node:assert/strict';

const tabs = { 5: { id: 5, url: 'https://www.target.com/cart', status: 'complete' } };
const ran = [];
globalThis.chrome = {
  tabs: { get: async (id) => { if (!tabs[id]) throw new Error('No tab'); return tabs[id]; }, onUpdated: { addListener() {}, removeListener() {} } },
  scripting: { executeScript: async ({ args }) => { ran.push(args[0]); return [{ result: { status: 200, body: 'ok' } }]; } },
  runtime: { getURL: (p) => `chrome-extension://x/${p}`, onMessage: { addListener() {} } },
};
const { fetchInPage } = await import('../src/actions/fetchInPage.js');

test('same origin, no pageOrigins: runs', async () => {
  const r = await fetchInPage({ tabId: 5, url: 'https://www.target.com/x' });
  assert.equal(r.status, 200);
});

test('cross-origin with no pageOrigins: refused, nothing sent', async () => {
  ran.length = 0;
  const r = await fetchInPage({ tabId: 5, url: 'https://carts.target.com/x', method: 'POST', body: '{}' });
  assert.match(r.error, /tab is on https:\/\/www\.target\.com, not https:\/\/carts\.target\.com/);
  assert.equal(ran.length, 0);
});

test('cross-origin with the tab origin in pageOrigins: runs with credentials from the page', async () => {
  ran.length = 0;
  const r = await fetchInPage({ tabId: 5, url: 'https://carts.target.com/x', method: 'POST', body: '{}', pageOrigins: ['https://www.target.com'] });
  assert.equal(r.status, 200);
  assert.deepEqual(ran, ['https://carts.target.com/x']);
});

test('pageOrigins that do not include the tab: refused', async () => {
  ran.length = 0;
  const r = await fetchInPage({ tabId: 5, url: 'https://carts.target.com/x', pageOrigins: ['https://www.example.com'] });
  assert.match(r.error, /not https:\/\/www\.example\.com/);
  assert.equal(ran.length, 0);
});
