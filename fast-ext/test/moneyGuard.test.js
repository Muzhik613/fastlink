// moneyGuard.js (HO-261216-182846): a money approval minted by fast-dxt/server/money-approve.js verifies here, and
// only for its card's scope; a forged, expired, other-site or spent one does not.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const store = {};
globalThis.chrome = { storage: { local: { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, o) } } };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-'));
process.env.FASTLINK_MONEY_KEY_FILE = path.join(dir, 'money-key');
const { mint, mintCard, initKey } = await import('../../fast-dxt/server/money-approve.js');
const MG = await import('../src/moneyGuard.js');
initKey();
const KEY = fs.readFileSync(process.env.FASTLINK_MONEY_KEY_FILE, 'utf8').trim();
const tok = (o = {}) => mint({ card: '3b05697fec', amount: '2,625', payee: 'Lyuda', site: 'bankofamerica.com', minutes: 30, ...o });

test('a minted token verifies, scoped to its card', async () => {
  const v = await MG.verifyToken(tok(), KEY);
  assert.deepEqual({ ...v.approval, exp: 0, nonce: 0 }, { card: '3b05697fec', amount: 2625, payee: 'Lyuda', site: 'bankofamerica.com', exp: 0, nonce: 0 });
});
test('forged, wrong key, expired, malformed and missing tokens are refused', async () => {
  const t = tok();
  const [b, s] = t.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(b, 'base64url')), amount: 99999 })).toString('base64url') + '.' + s;
  assert.match((await MG.verifyToken(forged, KEY)).why, /signature/);
  assert.match((await MG.verifyToken(t, 'a'.repeat(64))).why, /signature/);
  assert.match((await MG.verifyToken(t, KEY, { now: Date.now() + 31 * 60_000 })).why, /expired/);
  assert.match((await MG.verifyToken('x.y.z', KEY)).why, /malformed/);
  assert.match((await MG.verifyToken(undefined, KEY)).why, /no money approval/);
  assert.match((await MG.verifyToken(t, null)).why, /no money-approval key/);
});
test('only on its site; committed for COMMIT_GRACE_MS (10 min), then spent', async () => {
  const t = tok();
  assert.match((await MG.moneyStateFor(t, 'https://chase.com/x', { keyHex: KEY })).why, /is for bankofamerica\.com/);
  const s0 = await MG.moneyStateFor(t, 'https://secure.bankofamerica.com/wire', { keyHex: KEY });
  assert.equal(s0.committed, false); assert.equal(s0.approval.payee, 'Lyuda');
  await MG.markCommitted(s0.approval);
  assert.equal((await MG.moneyStateFor(t, 'https://secure.bankofamerica.com/', { keyHex: KEY })).committed, true);
  assert.equal(MG.useState(store['fastlink.moneyApprovals'][s0.approval.nonce], Date.now() + MG.COMMIT_GRACE_MS + 1), 'spent');
  store['fastlink.moneyApprovals'][s0.approval.nonce].commitAt -= MG.COMMIT_GRACE_MS + 1;
  assert.match((await MG.moneyStateFor(t, 'https://secure.bankofamerica.com/', { keyHex: KEY })).why, /already used/);
});
// HO-261219-224252-ykf9: a card's re-mint carries the same nonce, so a browser that committed the card's payment
// refuses the new token as spent even if the ledger never heard of it; an unspent card's new token works.
test('a re-minted token of a committed card is refused by the browser; of an unspent one it passes', async () => {
  const card = { card: 're-1', amount: '2.50', payee: 'Stavnitser', site: 'bankofamerica.com', minutes: 30 };
  const first = mintCard(card);
  const s1 = await MG.moneyStateFor(first, 'https://secure.bankofamerica.com/', { keyHex: KEY });
  const again = mintCard(card);                                  // expired unspent → minted again, same nonce
  assert.equal((await MG.moneyStateFor(again, 'https://secure.bankofamerica.com/', { keyHex: KEY })).approval.nonce, s1.approval.nonce);
  await MG.markCommitted(s1.approval);                           // the Pay click on the review page
  store['fastlink.moneyApprovals'][s1.approval.nonce].commitAt -= MG.COMMIT_GRACE_MS + 1;
  const third = mintCard(card);                                  // the ledger did not hear of it (no SPENT line)
  assert.match((await MG.moneyStateFor(third, 'https://secure.bankofamerica.com/', { keyHex: KEY })).why, /already used/);
});
// HO-261219-233613-va7x: the grace after Pay holds only in the tab whose click committed it
test('committed in one tab: its follow-ups pass there, any other tab is refused', async () => {
  const t = mintCard({ card: 'tab-1', amount: '9.86', payee: 'Birman', site: 'bankofamerica.com', minutes: 30 });
  const u = 'https://secure.bankofamerica.com/';
  const s0 = await MG.moneyStateFor(t, u, { keyHex: KEY, tabId: 11 });
  assert.equal(s0.committed, false);
  await MG.markCommitted(s0.approval, { tabId: 11 });
  assert.equal((await MG.moneyStateFor(t, u, { keyHex: KEY, tabId: 11 })).committed, true);
  const other = await MG.moneyStateFor(t, u, { keyHex: KEY, tabId: 12 });
  assert.equal(other.approval, null); assert.match(other.why, /another tab/);
  assert.match((await MG.moneyStateFor(t, u, { keyHex: KEY })).why, /another tab/);
});
test('the mint refuses a bad request', () => {
  assert.throws(() => tok({ amount: '-5' }), /amount/);
  assert.throws(() => tok({ amount: '12.345' }), /amount/);
  assert.throws(() => tok({ payee: ' ' }), /payee/);
  assert.throws(() => tok({ site: 'not a site' }), /site/);
  assert.throws(() => tok({ minutes: 99999 }), /minutes/);
});
test('moneyCall: off without config; the token and any caller __money are consumed', async () => {
  const off = await MG.moneyCall('fast_click', { text: 'x', moneyApproval: 't', __money: { approval: {} } }, { config: null });
  assert.deepEqual(off.args, { text: 'x' });
  const on = await MG.moneyCall('fast_click', { text: 'x', moneyApproval: 'bogus', __money: { approval: { forged: 1 } } }, { config: { keyHex: KEY }, getTab: async () => ({ id: 1, url: 'https://bankofamerica.com/' }) });
  assert.equal(on.args.moneyApproval, undefined);
  assert.equal(on.args.__money.approval, null);
  assert.match(on.args.__money.why, /malformed/);
});

// job 1819: a store's approval also covers its Stripe checkout, once that tab's top page names the payee and the amount
test('a store\'s approval on checkout.stripe.com passes only when the top page shows the payee and the amount', async () => {
  const t = mint({ card: 'fal-1', amount: '10', payee: 'fal - Features & Labels, Inc.', site: 'fal.ai', minutes: 30 });
  const run = async (shows, action = 'fast_click', token = t, url = 'https://checkout.stripe.com/c/pay/cs_1') => {
    const asked = [];
    const r = await MG.moneyCall(action, { id: '1', moneyApproval: token }, { config: { keyHex: KEY }, getTab: async () => ({ id: 7, url }),
      probe: async (id, a) => { asked.push(a); if (shows instanceof Error) throw shows; return shows; } });
    return { ap: r.args.__money.approval, why: r.args.__money.why, asked };
  };
  const ok = await run({ payee: true, amount: true });
  assert.equal(ok.ap.site, 'fal.ai'); assert.equal(ok.asked[0].shows, true);
  assert.match((await run({ payee: false, amount: true })).why, /does not show that payee/);
  assert.match((await run({ payee: true, amount: false })).why, /does not show that amount/);
  assert.equal((await run(undefined)).ap, null, 'no answer');
  assert.equal((await run(new Error('gone'))).ap, null, 'the page could not be read');
  const own = await run(undefined, 'fast_click', t, 'https://fal.ai/dashboard');
  assert.equal(own.ap.payee, 'fal - Features & Labels, Inc.'); assert.equal(own.asked.length, 0, 'the store itself: page.js judges');
  assert.match((await run({ payee: true, amount: true }, 'fast_click', tok())).why, /is for bankofamerica\.com/, 'a bank approval never does');
  const sheet = (shows) => MG.moneySheet('fast_click', { moneyApproval: t }, { config: { keyHex: KEY }, getTab: async () => ({ id: 7, url: 'https://checkout.stripe.com/x' }), probe: async () => shows });
  assert.equal((await sheet({ payee: false, amount: true })).code, 'money_guard');
  assert.equal((await sheet({ payee: true, amount: true })).error, undefined);
});
