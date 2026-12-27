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

// HO-261220-073542-c6e7: Sectigo's domain-validation page (secure.trust-provider.com/products/EnterDCVCode, as read
// on mac-2): one text field name="dcvCode", an <input type=submit value="Next >">, text "The validation code for
// Order #… has been sent to you…". "dcvcode" holds "cvc", so the field read as a card field and Next as a pay control.
function dcvPage({ fieldName = 'dcvCode', fieldValue = 'abc123XYZ', host = 'secure.trust-provider.com', text } = {}) {
  const body = text ?? 'Domain Control Validation (Part 2)\nThe validation code for Order #2431235859 has been sent to you in the email with reference #29745.\nPlease specify it in the following field and click Next.\n© Copyright 2026. All rights reserved.';
  const doc = { defaultView: null, location: { href: `https://${host}/products/EnterDCVCode?orderNumber=2431235859`, hostname: host }, body: { innerText: body } };
  const win = {}; win.top = win; doc.defaultView = win;
  const mk = (tag, attrs, value = '') => ({
    nodeType: 1, tagName: tag.toUpperCase(), type: attrs.type || 'text', value, ownerDocument: doc,
    getAttribute: (n) => (n in attrs ? attrs[n] : null), labels: [],
    closest(sel) { return /input\[type=submit\]/.test(sel) && this.type === 'submit' ? this : (sel === 'form' ? form : null); },
  });
  const field = mk('input', { type: 'text', name: fieldName }, fieldValue);
  const next = mk('input', { type: 'submit' }, 'Next >');
  const form = { nodeType: 1, tagName: 'FORM', ownerDocument: doc, getAttribute: () => null, querySelectorAll: () => [field] };
  field.form = form; next.form = form;
  doc.querySelectorAll = (sel) => (/input/.test(sel) ? [field] : []);
  return { field, next, form, doc };
}

test('a code field whose name only contains cvc / cvv / csc letters is not a card field; the code words still are', () => {
  for (const name of ['dcvCode', 'dcvcode', 'DCV_CODE', 'discScore', 'macvcEnabled']) {
    assert.equal(CM.fieldKind(el('input', { name })), null, name);
  }
  assert.equal(CM.fieldKind(el('input', { name: 'verificationCode' })), null, 'an email / sign-in code');
  for (const name of ['card_cvv', 'cardCvc', 'CVV2', 'cvc', 'ccCSC', 'creditcardcvv', 'card[cvc]', 'txtCVVNumber', 'cvn', 'encryptedSecurityCode', 'x_card_code', 'cardVerificationValue']) {
    assert.equal(CM.fieldKind(el('input', { name })), 'card', name);
  }
  // request bodies: card keys still masked as before
  assert.equal(CM.redactBody('{"payment":{"cvv":"123","verificationCode":"9"}}', 'https://shop.test/pay'), '{"payment":{"cvv":"[masked card field]","verificationCode":"[masked card field]"}}');
});

test('Sectigo domain-validation "Next >" is not a money action, and its code is not masked; the same form with a CVC field is', () => {
  const s = dcvPage();
  assert.equal(CM.fieldKind(s.field), null);
  assert.equal(CM.isPayControl(s.next), false);
  assert.equal(CM.moneyAction(s.next), null);
  assert.equal(CM.moneyAction(s.form), null, 'Enter in the field');
  assert.equal(CM.moneyVerdict(s.next, { approval: null, why: 'no money approval for this session' }), null);
  assert.equal(CM.isMoneyPage(s.doc), false);
  // a real checkout step keeps its guard: a card field in the form makes its submit a pay control
  const c = dcvPage({ fieldName: 'cardCvc', host: 'shop.test', text: 'Payment details' });
  assert.equal(CM.fieldKind(c.field), 'card');
  assert.ok(CM.moneyAction(c.next), 'Next on a card form');
  assert.equal(CM.moneyVerdict(c.next, { approval: null, why: 'no money approval for this session' }).refuse, true);
});

// ── the store is the payee (job 1819): fal.ai's "Confirm credit purchase" dialog, as the run saw it 12/27 14:57 ──
const FAL_TEXT = 'Credits\nBalance $0.25\n$10\n$25\nConfirm credit purchase\nYou are about to purchase $10.00 in credits. This will be charged to your payment method on file.\nCancel\nPurchase $10.00';
function payPage({ host = 'fal.ai', text = FAL_TEXT, button = 'Purchase $10.00' } = {}) {
  const doc = { location: { href: `https://${host}/`, hostname: host }, body: { innerText: text }, querySelectorAll: () => [] };
  const win = {}; win.top = win; doc.defaultView = win;
  return { nodeType: 1, tagName: 'BUTTON', type: 'button', value: '', innerText: button, ownerDocument: doc, form: null, labels: [],
    getAttribute: () => null, closest(sel) { return sel === 'form' ? null : this; } };
}
const FAL = { card: '75c5d2eb-buy-fal_ai', amount: 10, payee: 'fal - Features & Labels, Inc.', site: 'fal.ai' };
const verdict = (page, approval = FAL) => CM.moneyVerdict(payPage(page), { approval, committed: false });

test('fal.ai: the approved $10 passes though the dialog names no company, and commits', () => {
  const v = verdict();
  assert.equal(v.allow, true, v.why);
  assert.equal(v.commit, true);
  assert.equal(verdict({ host: 'www.fal.ai' }).commit, true, 'a subdomain of the store');
});
test('on the store\'s own site the amount still decides, and the button\'s own amount first', () => {
  assert.match(verdict({ text: 'Confirm credit purchase\nTotal $100.00', button: 'Purchase' }).why, /amount differs/);
  assert.match(verdict({ button: 'Purchase $25.00' }).why, /another amount/, '$10 is listed on the page too');
  assert.match(verdict({ button: 'Purchase $100.00' }).why, /another amount/);
  assert.equal(CM.moneyVerdict(payPage(), { approval: null, why: 'no money approval for this session' }).refuse, true, 'no approval');
});
test('a payee without the site\'s brand must be named on the page; banks, processors and platforms never stand in for one', () => {
  assert.match(verdict({}, { ...FAL, payee: 'Bob Smith' }).why, /payee is not named/);
  assert.match(verdict({}, { ...FAL, payee: 'Falcon Heating' }).why, /payee is not named/, '"fal" is not a word of it');
  const other = { host: 'evil.example', text: FAL_TEXT };
  assert.equal(verdict(other).refuse, true, 'the brand rule holds only on the approved site');
  for (const [payee, site] of [['Chase Plumbing', 'chase.com'], ['PayPal - Bob', 'paypal.com'], ['Stripe', 'checkout.stripe.com'],
    ['The Chesed Fund - KNB', 'thechesedfund.com'], ['eBay seller joe', 'ebay.com']]) {
    assert.equal(CM.payeeIsStore(payee, site), false, site);
    assert.equal(verdict({ host: site, text: 'Payment amount $10.00', button: 'Purchase' }, { ...FAL, payee, site }).refuse, true, site);
  }
  for (const [payee, site] of [['fal', 'fal.ai'], ['Home Depot', 'homedepot.com'], ['Target Corp.', 'www.target.com'], ['Example Ltd', 'shop.example.co.uk'], ['Sync.so (Synchronicity Labs Inc.)', 'sync.so']]) {
    assert.equal(CM.payeeIsStore(payee, site), true, site);
  }
});
test('the store\'s approval on Stripe\'s checkout: the page must name the payee', () => {
  const host = 'checkout.stripe.com';
  assert.equal(verdict({ host, text: 'fal - Features & Labels, Inc.\nTotal due today $10.00', button: 'Pay' }).commit, true);
  assert.equal(verdict({ host, text: 'fal - Features & Labels, Inc.\nTotal due today $10.00', button: 'Pay' }, { ...FAL, payee: 'fal' }).commit, true);
  assert.equal(verdict({ host, text: 'Falcon Heating\nTotal due today $10.00', button: 'Pay' }).refuse, true, 'another merchant');
  assert.equal(verdict({ host, text: 'Falcon Heating\nTotal due today $10.00', button: 'Pay' }, { ...FAL, payee: 'fal' }).refuse, true, 'letters inside a word');
  assert.equal(verdict({ host, text: 'fal - Features & Labels, Inc.\nTotal due today $100.00', button: 'Pay' }).refuse, true, 'another amount');
  assert.equal(CM.isHostedCheckout(host, 'bankofamerica.com'), false, 'a bank approval never reaches Stripe');
  assert.equal(CM.isHostedCheckout('js.stripe.com', 'fal.ai'), false);
  assert.equal(CM.isHostedCheckout('checkout.stripe.com.evil.example', 'fal.ai'), false);
});

// ── subscriptions (job 1819) ──
test('subscribe / upgrade / start trial need an approval at a checkout, and only there', () => {
  const none = (page) => CM.moneyVerdict(payPage(page), { approval: null, why: 'no money approval for this session' });
  const due = 'Hobbyist\nTotal due today $5.00', host = 'sync.so';
  for (const button of ['subscribe · $5.00', 'Upgrade', 'Upgrade to Pro', 'Renew', 'Join', 'Start plan', 'Start my free trial', 'Start 7-day trial', 'Get the Pro plan', 'Become a member', 'Confirm and pay']) {
    assert.equal(none({ host, text: due, button })?.refuse, true, button);
    assert.equal(none({ host: 'checkout.stripe.com', text: 'Acme', button })?.refuse, true, button + ' on Stripe');
  }
  for (const button of ['Subscribe', 'Upgrade', 'Upgrade to Pro $19', 'Start free trial', 'Join']) assert.equal(none({ host, text: 'Pricing\nPro $19 / month', button }), null, button + ' on a price list');
  for (const button of ['Unsubscribe', 'Cancel subscription', 'Manage plan', 'Getting started', 'Plan details', 'Joined']) assert.equal(none({ host, text: due, button }), null, button);
});
test('an approved subscription passes and is spent; another price or payee is refused', () => {
  const ap = { card: 's-1', amount: 5, payee: 'Sync.so (Synchronicity Labs Inc.)', site: 'sync.so' }, host = 'sync.so', due = 'Hobbyist\nTotal due today $5.00';
  assert.equal(verdict({ host, text: due, button: 'subscribe · $5.00' }, ap).commit, true);
  assert.equal(verdict({ host, text: due, button: 'Subscribe' }, ap).commit, true);
  assert.match(verdict({ host, text: 'Total due today $19.00', button: 'Subscribe' }, ap).why, /amount differs/);
  assert.match(verdict({ host, text: due, button: 'subscribe · $19.00' }, ap).why, /another amount/);
  assert.match(verdict({ host, text: due, button: 'Subscribe' }, { ...ap, payee: 'Bob Smith' }).why, /payee is not named/);
  assert.equal(verdict({ host, text: 'It will be charged to your card on file', button: 'Start trial' }, ap).commit, true, 'no price shown: still spent');
});
