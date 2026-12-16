// cardMask.js: the one masking rule for card fields, passwords and card numbers.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import '../src/cardMask.js';

const CM = globalThis.__fastlinkCardMask;
const PAN = '4242424242424242';

// A minimal element: tag, attributes, value; `doc` = { href, top } (top: is the top document).
function el(tag, attrs = {}, { value = '', doc = { href: 'https://shop.test/checkout', top: true }, kids = [] } = {}) {
  const win = {}; win.top = doc.top ? win : {};
  const node = {
    nodeType: 1, tagName: tag.toUpperCase(), type: attrs.type || (tag === 'input' ? 'text' : undefined), value,
    getAttribute: (n) => (n in attrs ? attrs[n] : null),
    ownerDocument: { defaultView: win, location: { href: doc.href } },
    querySelectorAll: () => kids,
  };
  return node;
}

test('card fields by autocomplete are masked; cc-name and ordinary fields are not', () => {
  for (const ac of ['cc-number', 'cc-csc', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'billing cc-number', 'section-pay cc-csc']) {
    assert.equal(CM.fieldKind(el('input', { autocomplete: ac })), 'card', ac);
  }
  assert.equal(CM.fieldKind(el('select', { autocomplete: 'cc-exp-month' })), 'card');
  assert.equal(CM.fieldKind(el('input', { autocomplete: 'cc-name' })), null);
  assert.equal(CM.fieldKind(el('input', { autocomplete: 'email', name: 'email' })), null);
  assert.equal(CM.fieldKind(el('input', { type: 'checkbox', autocomplete: 'cc-number' })), null, 'a checkbox holds no card text');
});

test('passwords, and card fields named by name / id / Stripe field name / aria-label / placeholder', () => {
  assert.equal(CM.fieldKind(el('input', { type: 'password' })), 'password');
  assert.equal(CM.fieldKind(el('input', { name: 'card[number]' })), 'card');
  assert.equal(CM.fieldKind(el('input', { id: 'cc-num' })), 'card');
  assert.equal(CM.fieldKind(el('input', { name: 'card_cvv' })), 'card');
  assert.equal(CM.fieldKind(el('input', { 'data-elements-stable-field-name': 'cardCvc' })), 'card');
  assert.equal(CM.fieldKind(el('input', { 'aria-label': 'Security code' })), 'card');
  assert.equal(CM.fieldKind(el('input', { placeholder: 'MM / YY' })), 'card');
  assert.equal(CM.fieldKind(el('input', { name: 'company', id: 'panel-2', 'aria-label': 'Order number' })), null);
});

test('every field inside a payment provider FRAME is a card field; the provider site as the tab is not', () => {
  const frame = { href: 'https://js.stripe.com/v3/elements-inner-card.html', top: false };
  assert.equal(CM.fieldKind(el('input', { 'aria-label': 'Number' }, { doc: frame })), 'card');
  for (const href of ['https://assets.braintreegateway.com/web/hosted-fields', 'https://checkoutshopper-live.adyen.com/x', 'https://checkout.pci.shopifyinc.com/build/card', 'https://js.checkout.com/frames', 'https://web.squarecdn.com/x']) {
    assert.equal(CM.fieldKind(el('input', {}, { doc: { href, top: false } })), 'card', href);
  }
  assert.equal(CM.fieldKind(el('input', { 'aria-label': 'Email' }, { doc: { href: 'https://www.paypal.com/signin', top: true } })), null);
  assert.equal(CM.fieldKind(el('input', {}, { doc: { href: 'https://notstripe.com.evil.test/', top: false } })), null);
});

test('maskValue: the mask when filled, empty stays empty, other fields untouched', () => {
  assert.equal(CM.maskValue(el('input', { autocomplete: 'cc-csc' }), '737'), '[masked card field]');
  assert.equal(CM.maskValue(el('input', { autocomplete: 'cc-csc' }), ''), '');
  assert.equal(CM.maskValue(el('input', { type: 'password' }), 'hunter2'), '[masked password]');
  assert.equal(CM.maskValue(el('input', { name: 'email' }), 'a@b.test'), 'a@b.test');
  const widget = el('div', { role: 'group' }, { kids: [el('input', { autocomplete: 'cc-number' })] });
  assert.equal(CM.holdsCardField(widget), true);
});

test('Luhn-valid 13-19 digit runs are redacted in text; other numbers stay', () => {
  assert.equal(CM.redactText(`card ${PAN} on file`), 'card [masked card number] on file');
  assert.equal(CM.redactText('4242 4242 4242 4242 / 3782-822463-10005'), '[masked card number] / [masked card number]');
  assert.equal(CM.redactText('order 1234567890123, phone 555 123 4567'), 'order 1234567890123, phone 555 123 4567');
  assert.equal(CM.redactText('last 4: 4242'), 'last 4: 4242');
});

test('redactDeep masks every string, keys and images untouched', () => {
  const img = 'data:image/png;base64,' + PAN;
  const out = CM.redactDeep({ a: [PAN, { b: `x${PAN}` }], n: 5, shot: { dataUrl: img, note: PAN } });
  assert.deepEqual(out, { a: ['[masked card number]', { b: 'x[masked card number]' }], n: 5, shot: { dataUrl: img, note: '[masked card number]' } });
});

test('request bodies: card keys masked in JSON and form bodies, a payment provider request whole', () => {
  const json = CM.redactBody(JSON.stringify({ email: 'a@b.test', card: { number: PAN, cvc: '737', exp_month: 3, exp_year: 2029 }, amount: 1200 }), 'https://shop.test/api/pay');
  const j = JSON.parse(json);
  assert.deepEqual(j, { email: 'a@b.test', card: { number: '[masked card field]', cvc: '[masked card field]', exp_month: '[masked card field]', exp_year: '[masked card field]' }, amount: 1200 });
  const form = CM.redactBody(`email=a%40b.test&card%5Bnumber%5D=${PAN}&card%5Bcvc%5D=737&qty=2`, 'https://shop.test/api/pay');
  assert.equal(form, 'email=a%40b.test&card%5Bnumber%5D=%5Bmasked%20card%20field%5D&card%5Bcvc%5D=%5Bmasked%20card%20field%5D&qty=2');
  assert.equal(CM.redactBody('anything', 'https://api.stripe.com/v1/tokens'), '[masked: payment provider request]');
  assert.equal(CM.redactBody(`{"note":"${PAN}"}`, 'https://shop.test/x'), '{"note":"[masked card number]"}');
});

test('the mask cannot be replaced, and its source installs the same rule elsewhere (the Google Pay sheet)', () => {
  assert.throws(() => { 'use strict'; globalThis.__fastlinkCardMask = {}; });
  assert.equal(globalThis.__fastlinkCardMask, CM);
  assert.ok(Object.isFrozen(CM));
  const ctx = vm.createContext({});
  vm.runInContext(CM.source, ctx);
  assert.equal(vm.runInContext(`__fastlinkCardMask.redactText('${PAN}')`, ctx), '[masked card number]');
});

test('a password shown as text, a new password and a one-time code are secrets too (HO-261216-040317)', () => {
  for (const ac of ['current-password', 'new-password', 'one-time-code', 'section-login current-password']) {
    const f = el('input', { autocomplete: ac }, { value: 'Hunter2' });
    assert.equal(CM.fieldKind(f), 'password', ac);
    assert.equal(CM.maskValue(f, 'Hunter2'), '[masked password]', ac);
  }
  assert.equal(CM.fieldKind(el('input', { autocomplete: 'username' })), null);
  assert.equal(CM.maskValue(el('input', { autocomplete: 'one-time-code' }), ''), '', 'an empty field stays empty');
});
