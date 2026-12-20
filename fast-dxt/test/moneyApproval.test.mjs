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

// money-approve.js --card (HO-261219-224252-ykf9): a card mints again with the same nonce until its payment is spent.
test('a card re-mints after an unspent expiry (same nonce); after the payment it is refused; a second spend changes nothing', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-'));
  process.env.FASTLINK_MONEY_KEY_FILE = path.join(dir, 'money-key');
  const M = await import('../server/money-approve.js');
  M.initKey();
  const now = Date.now();
  // tonight's two payments, as inbox-agent mints them (payee = the contact's surname, core.zelle_payee)
  const menachem = { card: 'c-menachem', amount: '2.50', payee: 'Stavnitser', site: 'bankofamerica.com' };
  const t1 = M.mintCard({ ...menachem, now });
  const c1 = M.check(t1, now);
  assert.deepEqual([c1.card, c1.amount, c1.payee, c1.signedByThisMachine], ['c-menachem', 2.5, 'Stavnitser', true]);
  // the run failed late and the token expired unspent: the card mints again, same nonce
  const later = now + 3 * 3600_000;
  assert.equal(M.check(t1, later).expired, true);
  const t2 = M.mintCard({ ...menachem, now: later });
  assert.notEqual(t2, t1);
  assert.equal(M.check(t2, later).nonce, c1.nonce); assert.equal(M.check(t2, later).expired, false);
  // paid: the money guard committed it → spent; no more tokens for that card, and a second spend record is a no-op
  assert.equal(M.recordSpent(t2, later), 'c-menachem');
  assert.equal(M.recordSpent(t2, later + 1000), 'c-menachem');
  const log = fs.readFileSync(path.join(M.approvalsDir(), 'minted.log'), 'utf8');
  assert.equal(log.split('\n').filter((l) => l.startsWith('SPENT c-menachem ')).length, 1);
  assert.throws(() => M.mintCard({ ...menachem, now: later }), /already paid/);
  assert.throws(() => M.mintCard({ ...menachem, now: later + 86400_000 }), /already paid/);
  // other cards are not touched; a token another machine signed is no spend record
  const birman = M.mintCard({ card: '8e59b2b3ec', amount: '9.86', payee: 'Birman', site: 'bankofamerica.com', now });
  assert.notEqual(M.check(birman, now).nonce, c1.nonce);
  assert.throws(() => M.recordSpent(birman.split('.')[0] + '.AAAA', now), /not signed by this machine/);
  assert.match(fs.readFileSync(path.join(M.approvalsDir(), 'minted.log'), 'utf8'), /^8e59b2b3ec \S+ 9\.86 nonce=[0-9a-f]{18}$/m);
});

// helper.js (HO-261219-224252-ykf9): a result where the money guard committed the payment records the order spent
test('the helper records a spend when a result (or a batch step) says the money guard committed', async () => {
  const { moneyCommitted, noteMoneySpent } = await import('../server/helper.js');
  assert.equal(moneyCommitted({ clicked: true, moneyGuard: { allowed: '"Send": the approved payment', commit: true, card: 'wa-1' } }), true);
  assert.equal(moneyCommitted({ steps: [{ result: { ok: 1 } }, { result: { moneyGuard: { commit: true } } }] }), true);
  assert.equal(moneyCommitted({ moneyGuard: { allowed: '"Pay": flow opener', commit: false } }), false);
  assert.equal(moneyCommitted({ text: 'moneyGuard commit true' }), false);
  const seen = [];
  assert.equal(noteMoneySpent({ moneyGuard: { commit: true } }, 'TOK', (t) => { seen.push(t); return 'wa-1'; }), 'wa-1');
  assert.equal(noteMoneySpent({ moneyGuard: { commit: true } }, undefined, (t) => { seen.push(t); return 'x'; }), null);
  assert.equal(noteMoneySpent({ moneyGuard: { commit: false } }, 'TOK', (t) => { seen.push(t); return 'x'; }), null);
  assert.deepEqual(seen, ['TOK']);
});
