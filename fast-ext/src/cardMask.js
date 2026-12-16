// cardMask.js — the ONE masking rule for payment data. Card data never leaves FastLink:
// every read path (fast_snapshot, fast_text, fast_frame_read, action-result snapshots,
// fill/type read-backs, fast_watch / fast_capture events, the Google Pay sheet) masks
// with the functions here, and nothing else decides what is a card field.
//
//   • a CARD FIELD (autocomplete cc-number / cc-csc / cc-exp / cc-exp-month / cc-exp-year,
//     a name/id/label that says card number / CVC / card expiry, or any field inside a
//     known payment-provider FRAME: Stripe, Braintree, Adyen, Checkout.com, Shopify,
//     Square, …) and a PASSWORD field (type=password, or autocomplete current-password /
//     new-password / one-time-code) report only that they are filled: their value is
//     "[masked card field]" / "[masked password]" ('' when empty), never the text.
//     The cardholder name (cc-name) is not masked.
//   • a CARD NUMBER in any text (13-19 digits, spaces or dashes allowed, Luhn-valid) is
//     replaced by "[masked card number]" in every string of every result.
//   • a captured request/response body: card keys (card[number], cvc, exp_month, …) are
//     masked, and a request to a payment provider's host is masked whole.
//
// A classic script with no imports or exports, so the same file runs as a MAIN-world
// content script before page.js, is injected into frames' isolated worlds before the
// field readers, is prepended to the Google Pay sheet's evaluate, and is imported by the
// service worker and node tests. It defines globalThis.__fastlinkCardMask (frozen; a page
// cannot replace it once defined). `source` is this installer as text, for a page FastLink
// reaches only by evaluating an expression (the Google Pay sheet over the debugger).
(function installCardMask() {
  if (globalThis.__fastlinkCardMask) return;

  const CARD_MASK = '[masked card field]';
  const PASSWORD_MASK = '[masked password]';
  const NUMBER_MASK = '[masked card number]';
  const REQUEST_MASK = '[masked: payment provider request]';

  // Hosts whose frames are card fields (hostname equal to, or a subdomain of, one of these).
  const PAYMENT_HOSTS = [
    'stripe.com', 'stripe.network',                                  // Stripe Elements / Checkout
    'braintreegateway.com', 'braintree-api.com', 'braintreepayments.com',
    'adyen.com', 'adyenpayments.com',                                // Adyen checkoutshopper
    'checkout.com', 'cko.com',                                       // Checkout.com Frames
    'shopifyinc.com', 'shopifycs.com',                               // Shopify card fields (checkout.pci.shopifyinc.com)
    'squarecdn.com', 'squareup.com', 'squareupsandbox.com',          // Square Web Payments
    'authorize.net',                                                 // Accept.js / Accept Hosted
    'recurly.com', 'chargebee.com', 'spreedly.com',
    'cybersource.com', 'worldpay.com', 'bluesnap.com', 'mollie.com', 'razorpay.com',
    'paypal.com', 'paypalobjects.com',                               // PayPal card fields
    'pay.google.com', 'payments.google.com',                         // Google Pay sheet
    'globalpay.com', 'heartlandportico.com', 'convergepay.com', 'moneris.com',
    'payeezy.com', 'firstdata.com', 'safecharge.com', 'nuvei.com', 'mercadopago.com',
    'bambora.com', 'paysafe.com', 'paddle.com',
  ];
  const hostOf = (url) => { try { return new URL(String(url)).hostname.toLowerCase(); } catch { return ''; } };
  const isPaymentUrl = (url) => {
    const h = hostOf(url);
    return !!h && PAYMENT_HOSTS.some((d) => h === d || h.endsWith('.' + d));
  };

  // ── card fields ─────────────────────────────────────────────────────────────
  const CC_AUTOCOMPLETE = new Set(['cc-number', 'cc-csc', 'cc-exp', 'cc-exp-month', 'cc-exp-year']);
  const SECRET_AUTOCOMPLETE = new Set(['current-password', 'new-password', 'one-time-code']);
  // name / id / data attributes, lower-cased with everything but letters and digits removed
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const NAME_TOKENS = [
    'cardnumber', 'cardnum', 'ccnumber', 'ccnum', 'creditcardnumber', 'creditcard', 'cardno',
    'cvc', 'cvv', 'cvn', 'csc', 'securitycode', 'cardcode', 'cardverification', 'verificationcode',
    'cardexp', 'ccexp', 'expmonth', 'expyear', 'expirymonth', 'expiryyear', 'expirationmonth',
    'expirationyear', 'expirationdate', 'expirydate', 'cardexpiry', 'cardexpiration',
  ];
  // body keys end with a token (payment_method_data[card][number] → …cardnumber)
  const KEY_TOKENS = [...NAME_TOKENS.filter((t) => t !== 'creditcard'), 'cvc2', 'cvv2', 'pan'];
  const nameSaysCard = (s) => { const n = norm(s); return !!n && NAME_TOKENS.some((t) => n.includes(t)); };
  const keySaysCard = (s) => { const n = norm(s); return !!n && KEY_TOKENS.some((t) => n.endsWith(t)); };
  // what a person reads: aria-label, placeholder
  const LABEL_RE = /\b(card\s*number|credit\s*card|debit\s*card|cvc2?|cvv2?|cvn|csc|security\s*code|card\s*code|card\s*verification|expir\w*\s*\(?\s*mm|mm\s*\/\s*yy)/i;

  const tagOf = (el) => String((el && el.tagName) || '').toUpperCase();
  const isValueField = (el) => {
    const t = tagOf(el);
    if (t === 'INPUT') return !/^(hidden|button|submit|reset|image|checkbox|radio|file)$/i.test(el.type || '');
    if (t === 'SELECT' || t === 'TEXTAREA') return true;
    const ce = el.getAttribute && el.getAttribute('contenteditable');
    if (ce != null && String(ce).toLowerCase() !== 'false') return true;
    const role = String((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
    return /^(textbox|combobox|searchbox|spinbutton)$/.test(role);
  };
  const attr = (el, n) => { try { return el.getAttribute(n); } catch { return null; } };
  // A payment provider's FRAME is all card fields; its own site opened as the tab (a PayPal
  // or Stripe login) is not.
  const inPaymentFrame = (el) => {
    try {
      const doc = el.ownerDocument, w = doc && doc.defaultView;
      return !!w && w !== w.top && isPaymentUrl(doc.location.href);
    } catch { return false; }
  };

  // 'password' | 'card' | null
  function fieldKind(el) {
    if (!el || el.nodeType !== 1) return null;
    if (tagOf(el) === 'INPUT' && String(el.type || '').toLowerCase() === 'password') return 'password';
    if (!isValueField(el)) return null;
    const ac = String(attr(el, 'autocomplete') || '').toLowerCase().split(/\s+/);
    // a password shown as text (a "show password" eye) or a one-time code is still a secret (HO-261216-040317)
    if (ac.some((t) => SECRET_AUTOCOMPLETE.has(t))) return 'password';
    if (ac.some((t) => CC_AUTOCOMPLETE.has(t))) return 'card';
    if (inPaymentFrame(el)) return 'card';
    for (const n of ['name', 'id', 'data-elements-stable-field-name', 'data-fieldtype', 'data-card-field', 'x-autocompletetype']) {
      if (nameSaysCard(attr(el, n))) return 'card';
    }
    if (LABEL_RE.test(String(attr(el, 'aria-label') || '')) || LABEL_RE.test(String(attr(el, 'placeholder') || ''))) return 'card';
    return null;
  }
  // A control that pays or submits a card: its text / label / value says so, or it submits a form holding a card
  // field. Used by the payment gate (paymentGate.js / page.js), never by masking.
  const PAY_RE = /\b(pay(\s+now)?|place\s+(your\s+)?order|complete\s+(your\s+)?(order|purchase|payment)|purchase|buy\s+now|submit\s+(order|payment)|confirm\s+(and\s+pay|payment|purchase|order)|donate|checkout\s+now)\b/i;
  function isPayControl(el) {
    if (!el || el.nodeType !== 1) return false;
    const t = tagOf(el), type = String(el.type || attr(el, 'type') || '').toLowerCase();
    const role = String(attr(el, 'role') || '').toLowerCase();
    const control = t === 'BUTTON' || t === 'A' || role === 'button' || role === 'link' || (t === 'INPUT' && /^(submit|button|image)$/.test(type));
    if (!control) return false;
    const words = [attr(el, 'aria-label'), t === 'INPUT' ? el.value : (el.innerText || el.textContent), attr(el, 'title')].map((x) => String(x || '').trim()).join(' ');
    if (PAY_RE.test(words)) return true;
    const submits = (t === 'BUTTON' && (type === '' || type === 'submit')) || (t === 'INPUT' && /^(submit|image)$/.test(type));
    const form = submits && el.form;
    if (form) { try { for (const f of form.querySelectorAll('input,select,textarea')) if (fieldKind(f) === 'card') return true; } catch {} }
    return false;
  }
  // Does this document hold a card field, or is it a payment provider's frame?
  function docIsCheckout(doc) {
    try {
      const w = doc.defaultView;
      if (w && w !== w.top && isPaymentUrl(doc.location.href)) return true;
      for (const f of doc.querySelectorAll('input,select,textarea')) if (fieldKind(f) === 'card') return true;
    } catch {}
    return false;
  }

  const maskFor = (kind) => (kind === 'password' ? PASSWORD_MASK : CARD_MASK);
  // `value` as it may leave FastLink: the mask (or '' when empty) for a card/password field.
  function maskValue(el, value) {
    const kind = fieldKind(el);
    if (!kind) return value;
    return value == null || String(value) === '' ? value : maskFor(kind);
  }
  // Does `el`'s subtree hold a card/password field? (a widget whose shown text is its input)
  function holdsCardField(el) {
    if (!el || el.nodeType !== 1) return false;
    if (fieldKind(el)) return true;
    try { for (const f of el.querySelectorAll('input,select,textarea')) if (fieldKind(f)) return true; } catch {}
    return false;
  }

  // ── card numbers in text ────────────────────────────────────────────────────
  const CARD_RE = /(?<![\d])(?:\d[ -]?){12,18}\d(?![\d])/g;
  const luhn = (digits) => {
    let sum = 0, dbl = false;
    for (let i = digits.length - 1; i >= 0; i--) {
      let d = digits.charCodeAt(i) - 48;
      if (dbl) { d *= 2; if (d > 9) d -= 9; }
      sum += d; dbl = !dbl;
    }
    return sum % 10 === 0;
  };
  function redactText(s) {
    if (typeof s !== 'string' || s.length < 13) return s;
    return s.replace(CARD_RE, (m) => {
      const digits = m.replace(/[ -]/g, '');
      return digits.length >= 13 && digits.length <= 19 && luhn(digits) ? NUMBER_MASK : m;
    });
  }
  // Every string in a result (object keys stay; an image's dataUrl is not text).
  function redactDeep(v, depth = 0) {
    if (typeof v === 'string') return redactText(v);
    if (!v || typeof v !== 'object' || depth > 40) return v;
    if (Array.isArray(v)) return v.map((x) => redactDeep(x, depth + 1));
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = (k === 'dataUrl' && typeof x === 'string') ? x : redactDeep(x, depth + 1);
    return o;
  }

  // ── captured request / response bodies ─────────────────────────────────────
  // A JSON body is walked with each value's key path ({"card":{"number":…}} → card.number);
  // anything else is read as form fields (card%5Bnumber%5D=…), then card numbers anywhere.
  const FORM_KEY_RE = /(^|[&?])([^=&?]{1,120})=([^&]*)/g;
  const decode = (s) => { try { return decodeURIComponent(String(s).replace(/\+/g, ' ')); } catch { return String(s); } };
  function maskKeys(v, path, depth) {
    if (depth > 40) return v;
    if (Array.isArray(v)) return v.map((x) => maskKeys(x, path, depth + 1));
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[k] = maskKeys(x, path + '.' + k, depth + 1);
      return o;
    }
    return v != null && v !== '' && keySaysCard(path) ? CARD_MASK : v;
  }
  function redactBody(body, url) {
    if (typeof body !== 'string' || !body) return body;
    if (url && isPaymentUrl(url)) return REQUEST_MASK;
    let out = null;
    if (/^\s*[[{]/.test(body)) { try { out = JSON.stringify(maskKeys(JSON.parse(body), '', 0)); } catch { out = null; } }
    if (out == null) out = body.replace(FORM_KEY_RE, (m, lead, key, val) => (val && keySaysCard(decode(key)) ? `${lead}${key}=${encodeURIComponent(CARD_MASK)}` : m));
    return redactText(out);
  }

  const api = Object.freeze({
    CARD_MASK, PASSWORD_MASK, NUMBER_MASK, REQUEST_MASK, PAYMENT_HOSTS: Object.freeze(PAYMENT_HOSTS.slice()),
    isPaymentUrl, inPaymentFrame, fieldKind, maskValue, holdsCardField, redactText, redactDeep, redactBody, luhn,
    isPayControl, docIsCheckout,
    source: `(${installCardMask.toString()})();`,
  });
  try {
    Object.defineProperty(globalThis, '__fastlinkCardMask', { value: api, writable: false, configurable: false, enumerable: false });
  } catch {}
  // Refused without an earlier copy there (a page's own scripts can patch defineProperty before
  // a re-injection runs this): a plain property, so the mask still loads (fb#43).
  if (!globalThis.__fastlinkCardMask) { try { globalThis.__fastlinkCardMask = api; } catch {} }
})();
