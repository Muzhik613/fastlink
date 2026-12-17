// helper.js withMoneyApproval (HO-261216-182846): only the session's env token rides on calls; the model's is dropped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { withMoneyApproval } from '../server/helper.js';

test('the env token replaces any token the model wrote, on the call and every batch step and branch', () => {
  const a = withMoneyApproval({ text: 'Send', moneyApproval: 'model', actions: [
    { name: 'fast_click', args: { id: '7', moneyApproval: 'model' } },
    { name: 'fast_key_press' },
    { ifFound: 'x', then: [{ name: 'fast_click', args: { text: 'Send' } }], else: [{ name: 'fast_type', args: { text: '\n' } }] },
  ] }, 'ENV');
  assert.equal(a.moneyApproval, 'ENV');
  assert.equal(a.actions[0].args.moneyApproval, 'ENV');
  assert.equal(a.actions[1].args.moneyApproval, 'ENV');
  assert.equal(a.actions[2].then[0].args.moneyApproval, 'ENV');
  assert.equal(a.actions[2].else[0].args.moneyApproval, 'ENV');
});
test('no env token: the model\'s is dropped everywhere', () => {
  const a = withMoneyApproval({ moneyApproval: 'model', actions: [{ name: 'fast_click', args: { moneyApproval: 'model' } }] }, undefined);
  assert.equal('moneyApproval' in a, false);
  assert.equal('moneyApproval' in a.actions[0].args, false);
});

// money-approve.js --order (HO-261217-012205): Alex's own "Zelle <who> $<amt>" order mints exactly that payment, once.
test('a direct order from alex mints one token for that payee and amount; anything else is refused', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-'));
  process.env.FASTLINK_MONEY_KEY_FILE = path.join(dir, 'money-key');
  const M = await import('../server/money-approve.js');
  M.initKey();
  const rec = (name, o) => { const f = path.join(dir, name + '.json'); fs.writeFileSync(f, JSON.stringify(o)); return f; };
  const now = Date.now();
  const good = rec('wa-ABC123', { from: 'alex', text: 'Zelle kolbasov $6', ts: now - 60_000 });
  const r = M.mintOrder(good, { now });
  const c = M.check(r.token, now);
  assert.equal(c.payee, 'kolbasov'); assert.equal(c.amount, 6); assert.equal(c.card, 'wa-ABC123'); assert.equal(c.site, 'bankofamerica.com');
  assert.equal(c.signedByThisMachine, true);
  assert.equal((fs.statSync(r.file).mode & 0o777), 0o600);
  const again = M.mintOrder(good, { now });
  assert.equal(again.reused, true); assert.equal(again.token, r.token);
  fs.unlinkSync(r.file);   // used and deleted: the same order never mints again
  assert.throws(() => M.mintOrder(good, { now }), /already approved once/);
  assert.equal(M.check(M.mintOrder(rec('wa-2', { from: 'alex', text: 'zelle Dr. Alex Kolbasov $1,250.50', ts: now }), { now }).token, now).amount, 1250.5);
  assert.throws(() => M.mintOrder(rec('wa-3', { from: 'someone', text: 'Zelle kolbasov $6', ts: now }), { now }), /not from alex/);
  assert.throws(() => M.mintOrder(rec('wa-4', { from: 'alex', text: 'please zelle kolbasov $6 and more', ts: now }), { now }), /not "Zelle/);
  assert.throws(() => M.mintOrder(rec('wa-5', { from: 'alex', text: 'Zelle kolbasov 6', ts: now }), { now }), /not "Zelle/);
  assert.throws(() => M.mintOrder(rec('wa-6', { from: 'alex', text: 'Zelle kolbasov $6', ts: now - 7 * 3600_000 }), { now }), /older/);
  assert.throws(() => M.mintOrder(rec('wa-7', { from: 'alex', text: 'Zelle me $6', ts: now }), { now }), /too short/);
});
