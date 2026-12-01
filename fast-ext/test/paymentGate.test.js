// paymentGate.js: policy, approval lookup (fail closed, cache), and the per-call verdict.
import test from 'node:test';
import assert from 'node:assert/strict';

const store = {};
const local = {};
globalThis.chrome = {
  runtime: { id: 'eiifomohibgelcdhadklpmdnoblpalde' },
  storage: {
    session: { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, o) },
    local: { get: async (k) => ({ [k]: local[k] }) },
  },
  webNavigation: { getAllFrames: async () => frames },
};
let frames = [{ frameId: 0, url: 'https://shop.test/checkout' }];
const G = await import('../src/paymentGate.js');

const KIT = { paymentGate: true, kitUrl: 'https://kit.test', gateToken: 'tok-0123456789abcdef', source: 'relay' };
const tab = { id: 7, url: 'https://pay.shop.test/checkout' };
const deps = (over = {}) => ({ getTab: async () => tab, executeMasked: async () => [{ result: true }], policy: KIT, ...over });
const kit = (status, body) => { const calls = []; const fn = async (url, init) => { calls.push([url, init.headers.authorization]); if (status instanceof Error) throw status; return { status, json: async () => body }; }; fn.calls = calls; return fn; };
const soon = () => Math.floor(Date.now() / 1000) + 600;

test('default policy: ON in the desk (Web Store) build, OFF in the feed build', () => {
  assert.equal(G.defaultPolicy('eiifomohibgelcdhadklpmdnoblpalde').paymentGate, true);
  assert.equal(G.defaultPolicy('ockcjadbkdfgfllidpcoamcepahfmlpf').paymentGate, false);
});

test('default policy: ON for any desk-paired browser (relay account desk:<id>), whichever copy', async () => {
  assert.equal(G.defaultPolicy('ockcjadbkdfgfllidpcoamcepahfmlpf', 'desk:d1').paymentGate, true);
  assert.equal(G.defaultPolicy('ockcjadbkdfgfllidpcoamcepahfmlpf', 'google:123').paymentGate, false);
  chrome.runtime.id = 'ockcjadbkdfgfllidpcoamcepahfmlpf';
  try {
    assert.equal((await G.getPolicy()).paymentGate, false, 'feed copy, personal account');
    local.relayUserId = 'desk:d1';
    assert.equal((await G.getPolicy()).paymentGate, true, 'feed copy, desk-paired');
  } finally { chrome.runtime.id = 'eiifomohibgelcdhadklpmdnoblpalde'; delete local.relayUserId; }
});

test('relay policy frame: validated, stored, read back; malformed frames ignored', async () => {
  assert.equal(G.policyFromFrame({ paymentGate: 'yes' }), null);
  assert.equal(G.policyFromFrame({ paymentGate: true, kitUrl: 'http://kit.test', gateToken: 'short' }).kitUrl, null, 'https only');
  assert.equal(await G.setPolicyFromRelay({ type: 'policy', paymentGate: true, kitUrl: 'https://kit.test/', gateToken: 'tok-0123456789abcdef' }), true);
  assert.deepEqual(await G.getPolicy(), { paymentGate: true, kitUrl: 'https://kit.test', gateToken: 'tok-0123456789abcdef', source: 'relay' });
});

test('no approval: whole-tab actions refused, target actions carry the gate; a caller\'s __gate is dropped', async () => {
  G.clearApprovals();
  const fetchFn = kit(404, { error: 'no_consumed_approval' });
  for (const a of ['fast_click_xy', 'fast_key_press', 'fast_screenshot', 'fast_evaluate']) {
    const r = await G.gateCall(a, { tabId: 7 }, deps({ fetchFn }));
    assert.equal(r.code, 'payment_gate', a);
    assert.match(r.error, /refused by the payment gate/);
  }
  const f = await G.gateCall('fast_fill', { tabId: 7, match: 'Card number', value: 'x', __gate: { block: false } }, deps({ fetchFn }));
  assert.deepEqual(f.args.__gate, { block: true, domain: 'pay.shop.test', code: 'payment_gate', why: 'no consumed payment approval for this site' });
  const s = await G.gateCall('fast_click', { tabId: 7, text: 'Next', screenshot: true }, deps({ fetchFn }));
  assert.equal(s.args.screenshot, undefined);
  assert.match(s.args.__gateNote, /screenshot withheld/);
  assert.equal(fetchFn.calls[0][0], 'https://kit.test/desk/payments/consumed?domain=pay.shop.test');
  assert.equal(fetchFn.calls[0][1], 'Bearer tok-0123456789abcdef');
});

test('approved (parent domain), cached until valid_until; never for another site', async () => {
  G.clearApprovals();
  const fetchFn = kit(200, { id: 'p1', domain: 'shop.test', consumed_at: 1, valid_until: soon() });
  const r1 = await G.gateCall('fast_click_xy', { tabId: 7 }, deps({ fetchFn }));
  assert.deepEqual(r1, { args: { tabId: 7 } });
  await G.gateCall('fast_key_press', { tabId: 7 }, deps({ fetchFn }));
  assert.equal(fetchFn.calls.length, 1, 'cached');
  const later = await G.gateCall('fast_key_press', { tabId: 7 }, deps({ fetchFn, now: () => (soon() + 1) * 1000 }));
  assert.equal(later.code, 'payment_gate_unavailable', 'expired: asked again, and the old answer no longer covers it');
  G.clearApprovals();
  const other = kit(200, { id: 'p2', domain: 'evil.test', consumed_at: 1, valid_until: soon() });
  assert.equal((await G.gateCall('fast_click_xy', { tabId: 7 }, deps({ fetchFn: other }))).code, 'payment_gate_unavailable');
  G.clearApprovals();
  const child = kit(200, { id: 'p3', domain: 'x.pay.shop.test', consumed_at: 1, valid_until: soon() });
  assert.equal((await G.gateCall('fast_click_xy', { tabId: 7 }, deps({ fetchFn: child }))).code, 'payment_gate_unavailable', 'a child domain never opens its parent');
});

test('fail closed: kit down, odd status, no token', async () => {
  G.clearApprovals();
  assert.equal((await G.gateCall('fast_click_xy', { tabId: 7 }, deps({ fetchFn: kit(new TypeError('fetch failed')) }))).code, 'payment_gate_unavailable');
  assert.equal((await G.gateCall('fast_click_xy', { tabId: 7 }, deps({ fetchFn: kit(500, {}) }))).code, 'payment_gate_unavailable');
  const noTok = await G.gateCall('fast_click_xy', { tabId: 7 }, deps({ policy: { ...KIT, gateToken: null }, fetchFn: kit(200, {}) }));
  assert.equal(noTok.code, 'payment_gate_unavailable');
});

test('not a checkout, gate off, or an ungated action: untouched', async () => {
  const fetchFn = kit(404, {});
  frames = [{ frameId: 0, url: 'https://shop.test/' }];
  assert.deepEqual(await G.gateCall('fast_click_xy', { tabId: 7 }, deps({ fetchFn, executeMasked: async () => [{ result: false }] })), { args: { tabId: 7 } });
  assert.deepEqual(await G.gateCall('fast_click_xy', { tabId: 7 }, deps({ fetchFn, policy: { ...KIT, paymentGate: false } })), { args: { tabId: 7 } });
  assert.deepEqual(await G.gateCall('fast_snapshot', { tabId: 7 }, deps({ fetchFn })), { args: { tabId: 7 } });
  frames = [{ frameId: 0, url: 'https://shop.test/' }, { frameId: 3, url: 'https://js.stripe.com/v3/elements-inner-card.html' }];
  assert.equal((await G.gateCall('fast_click_xy', { tabId: 7 }, deps({ fetchFn, executeMasked: async () => [{ result: false }] }))).code, 'payment_gate', 'a Stripe frame makes it a checkout');
  assert.equal(fetchFn.calls.length, 1);
});
