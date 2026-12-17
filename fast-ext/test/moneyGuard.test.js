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
const { mint, initKey } = await import('../../fast-dxt/server/money-approve.js');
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
test('only on its site; committed for 2 minutes, then spent', async () => {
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
