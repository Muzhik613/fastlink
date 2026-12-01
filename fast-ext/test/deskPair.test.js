// Desk pairing (docs/DESK-PAIRING.md §3): token nonce parse, the policy pairToken claim (once per nonce),
// and the relay page hand-off (relay origin only).
import test from 'node:test';
import assert from 'node:assert/strict';

const noop = () => {};
const local = {};
let managed = {};
globalThis.chrome = {
  runtime: { getManifest: () => ({ version: 'test' }) },
  storage: {
    session: { async get() { return {}; }, async set() {} },
    local: {
      async get(k) { const ks = Array.isArray(k) ? k : [k]; return Object.fromEntries(ks.filter((x) => x in local).map((x) => [x, local[x]])); },
      async set(o) { Object.assign(local, o); },
      async remove() {},
    },
    managed: { async get(k) { return k in managed ? { [k]: managed[k] } : {}; } },
    onChanged: { addListener: noop },
  },
};

const fetches = [];
let answer = { status: 200, body: { deviceToken: 'dev-tok', userId: 'desk:d1', wssUrl: 'wss://relay.ytx.app/ext', name: 'assistant' } };
globalThis.fetch = async (url, init) => { fetches.push([url, JSON.parse(init.body)]); return { ok: answer.status < 300, status: answer.status, json: async () => answer.body }; };

const { deskTokenNonce } = await import('../src/relayClient.js');
const D = await import('../src/deskPair.js');

const b64u = (s) => Buffer.from(s).toString('base64url');
const token = (payload) => `${b64u(JSON.stringify(payload))}.${b64u('sig')}`;
const reset = () => { for (const k of Object.keys(local)) delete local[k]; fetches.length = 0; };

test('token nonce: read from the unverified payload; junk → null', () => {
  assert.equal(deskTokenNonce(token({ deskId: 'd1', exp: 1, nonce: 'n-AAAAAAAAAAAAAAAAAAAAAA', name: 'café' })), 'n-AAAAAAAAAAAAAAAAAAAAAA');
  assert.equal(deskTokenNonce(token({ deskId: 'd1' })), null);
  assert.equal(deskTokenNonce('!!!.x'), null);
  assert.equal(deskTokenNonce(''), null);
  assert.equal(deskTokenNonce(undefined), null);
});

test('policy pairToken: claimed, stored as the pairing, relay brought up live', async () => {
  reset();
  managed = { pairToken: token({ deskId: 'd1', nonce: 'nonce-1' }) };
  let live = 0;
  const r = await D.pairFromManagedPolicy(async () => { live++; });
  assert.deepEqual(r, { ok: true, name: 'assistant' });
  assert.deepEqual(fetches, [['https://relay.ytx.app/pair/desk/claim', { t: managed.pairToken }]]);
  assert.equal(live, 1);
  assert.equal(local.deskPairTried, 'nonce-1');
  assert.equal(local.deviceToken, 'dev-tok');
  assert.equal(local.relayUserId, 'desk:d1');
  assert.equal(local.relayWssUrl, 'wss://relay.ytx.app/ext');
  assert.equal(local.relayEnabled, true);
  assert.equal(local.deskPairError, null);
});

test('policy pairToken: a nonce already tried is skipped (no retry loop), a fresh one is claimed', async () => {
  reset();
  local.deskPairTried = 'nonce-1';
  managed = { pairToken: token({ deskId: 'd1', nonce: 'nonce-1' }) };
  assert.deepEqual(await D.pairFromManagedPolicy(async () => assert.fail('no live start')), { skipped: 'tried' });
  assert.equal(fetches.length, 0);
  managed = {};
  assert.deepEqual(await D.pairFromManagedPolicy(noop), { skipped: 'no_token' });
});

test('policy pairToken: a failed claim is recorded as tried + deskPairError, never retried', async () => {
  reset();
  answer = { status: 409, body: { error: 'used' } };
  managed = { pairToken: token({ deskId: 'd1', nonce: 'nonce-2' }) };
  const r = await D.pairFromManagedPolicy(async () => assert.fail('no live start'));
  assert.equal(r.ok, false);
  assert.match(r.error, /already used/);
  assert.equal(local.deskPairTried, 'nonce-2');
  assert.match(local.deskPairError.message, /already used/);
  assert.equal(typeof local.deskPairError.at, 'number');
  assert.equal(local.deviceToken, undefined);
  assert.deepEqual(await D.pairFromManagedPolicy(noop), { skipped: 'tried' });
  assert.equal(fetches.length, 1);
  answer = { status: 410, body: {} };
  managed = { pairToken: token({ deskId: 'd1', nonce: 'nonce-3' }) };
  assert.match((await D.pairFromManagedPolicy(noop)).error, /expired/);
  answer = { status: 401, body: {} };
  managed = { pairToken: token({ deskId: 'd1', nonce: 'nonce-4' }) };
  assert.match((await D.pairFromManagedPolicy(noop)).error, /bad signature/);
});

test('page hand-off: only the relay /pair/desk page is answered', async () => {
  reset();
  answer = { status: 200, body: { deviceToken: 'dev-tok-2', userId: 'desk:d2', wssUrl: 'wss://relay.ytx.app/ext', name: 'front' } };
  const t = token({ deskId: 'd2', nonce: 'nonce-5' });
  const msg = { type: 'fastlink:desk-pair', t };
  const page = { origin: 'https://relay.ytx.app', url: `https://relay.ytx.app/pair/desk?t=${t}` };
  for (const sender of [
    { origin: 'https://evil.test', url: 'https://relay.ytx.app/pair/desk' },
    { origin: 'https://relay.ytx.app', url: 'https://relay.ytx.app/pair/new' },
    { origin: 'https://relay.ytx.app', url: 'https://relay.ytx.app/pair/deskX' },
    { origin: 'https://relay.ytx.app.evil.test', url: 'https://relay.ytx.app.evil.test/pair/desk' },
    { url: 'https://relay.ytx.app/pair/desk' },
    undefined,
  ]) assert.equal(D.deskPairFromPage(msg, sender, noop), null, JSON.stringify(sender));
  assert.deepEqual(await D.deskPairFromPage({ type: 'other' }, page, noop), { ok: false, error: 'Unsupported message.' });
  assert.equal(fetches.length, 0);
  let live = 0;
  assert.deepEqual(await D.deskPairFromPage(msg, page, async () => { live++; }), { ok: true, name: 'front' });
  assert.equal(live, 1);
  assert.equal(local.relayUserId, 'desk:d2');
  answer = { status: 409, body: {} };
  const bad = await D.deskPairFromPage(msg, page, noop);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /already used/);
});

test('managedPairToken: none when the browser has no policy', async () => {
  managed = {};
  assert.equal(await D.managedPairToken(), null);
  const was = chrome.storage.managed;
  delete chrome.storage.managed;
  try { assert.equal(await D.managedPairToken(), null); } finally { chrome.storage.managed = was; }
});
