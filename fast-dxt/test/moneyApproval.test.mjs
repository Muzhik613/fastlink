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
