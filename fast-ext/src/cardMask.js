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
// It also holds the money-action rule the operator build's money guard uses (moneyAction / moneyVerdict, see
// moneyGuard.js): what is a send / pay / wire / transfer control, judged by the element.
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
    'primer.io',                                                     // Primer hosted inputs (sdk.primer.io, GlassesUSA)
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
  // Long tokens may sit anywhere in the name (encryptedSecurityCode, x_card_code).
  const NAME_TOKENS = [
    'cardnumber', 'cardnum', 'ccnumber', 'ccnum', 'creditcardnumber', 'creditcard', 'cardno',
    'securitycode', 'cardcode', 'cardverification',
    'cardexp', 'ccexp', 'expmonth', 'expyear', 'expirymonth', 'expiryyear', 'expirationmonth',
    'expirationyear', 'expirationdate', 'expirydate', 'cardexpiry', 'cardexpiration',
  ];
  // The 3-letter codes only as a WORD of the name (card_cvv, cardCvc, CVV2, ccCSC, creditcardcvv), never inside
  // another word: Sectigo's domain-validation field "dcvCode" read as a CVC, so its "Next >" counted as a pay
  // control (HO-261220-073542-c6e7). Plain "verificationCode" is a sign-in / email code, not a card's.
  const SHORT_WORD_RE = /^(?:cc|card|credit|creditcard)?(?:cvc|cvv|cvn|csc)\d*$/;
  const nameWords = (s) => String(s || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  // body keys end with a token (payment_method_data[card][number] → …cardnumber)
  const KEY_TOKENS = [...NAME_TOKENS.filter((t) => t !== 'creditcard'), 'cvc', 'cvv', 'cvn', 'csc', 'verificationcode', 'cvc2', 'cvv2', 'pan'];
  const nameSaysCard = (s) => {
    const n = norm(s);
    return !!n && (NAME_TOKENS.some((t) => n.includes(t)) || nameWords(s).some((w) => SHORT_WORD_RE.test(w)));
  };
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
    // a field FastLink filled from a secretRef stays masked whatever the page turns it into (page.js fillSecret)
    if (attr(el, 'data-fastlink-secret') != null) return 'password';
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
  // querySelectorAll that also enters open shadow roots, nested ones too (Primer mounts its card frames there).
  function deepAll(root, sel) {
    const out = [], roots = [root];
    for (let r = 0; r < roots.length; r++) {
      out.push(...roots[r].querySelectorAll(sel));
      for (const el of roots[r].querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
    }
    return out;
  }
  // Does this document hold a card field, or is it a payment provider's frame?
  function docIsCheckout(doc) {
    try {
      const w = doc.defaultView;
      if (w && w !== w.top && isPaymentUrl(doc.location.href)) return true;
      for (const f of deepAll(doc, 'input,select,textarea')) if (fieldKind(f) === 'card') return true;
    } catch {}
    return false;
  }

  // ── money actions (the operator build's money guard: moneyGuard.js decides, page.js checks) ──
  // A MONEY ACTION is the element a click / Enter would activate when it sends, pays, wires or transfers money:
  //   • its own words say so ("Send a Wire/ACH", "Make payment", "Transfer funds", "Pay $25"), or
  //   • it is a pay / place-order control (isPayControl), or
  //   • it is a bare commit ("Send", "Confirm", "Submit", …) on a MONEY PAGE (a bank or payment site, or a page with
  //     an amount field or a stated payment amount, and wire / transfer / payment words), or a form submitted by Enter
  //     on such a page.
  // Never money: sign-in and code steps, i.e. a control whose words are about a code / sign-in / verification
  // ("Send Code", "Sign in", "Verify"), or one in a form holding a password or one-time-code field (HO-261216-190352),
  // while no payment is staged on the page. A code step INSIDE a payment (its amount on the page) stays money: it
  // passes in the 2-minute grace after the approved send, or where the approved payee and amount show.
  // How the call named the element (text, id, ref, selector, x/y, a key) never matters: the element does
  // (HO-261216-182846: a refused 'Send a Wire/ACH' was clicked again by its element id).
  const MONEY_W = 'wires?|transfers?|payments?|payoffs?|withdrawals?|funds|ach|zelle|remittances?';
  const COMMIT_W = 'send|submit|approve|release|initiate|authori[sz]e|execute|confirm|make|process|schedule|pay';
  const MONEY_ACTION_RE = new RegExp(`\\b(?:${COMMIT_W})\\w*\\b[^\\n]{0,40}?\\b(?:${MONEY_W})\\b|\\b(?:${MONEY_W})\\b[^\\n]{0,40}?\\b(?:${COMMIT_W})\\w*\\b|\\bpay\\b[^\\n]{0,20}\\$\\s?\\d|\\bsend\\s+(?:money|\\$)`, 'i');
  const BARE_COMMIT_RE = /\b(?:send|submit|confirm|approve|authori[sz]e|pay|transfer|wire|release|execute|complete)\b/i;
  const MONEY_PAGE_RE = /\b(?:wire|transfer|payment|payee|recipient|zelle|ach|routing)\b/i;
  const AMOUNT_RE = /\bamount\b/i;
  const SIGN_IN_RE = /\b(?:code|passcode|otp|one[- ]?time|verification|verify|sign[- ]?(?:in|on)|log[- ]?in|password|passkey|security (?:question|key)|remember (?:me|this device)|text me|call me)\b/i;
  // A payment being reviewed: an amount stated next to "Amount" or a send / pay / transfer verb ("Amount $175.00",
  // "Send $175.00 to …"). Balances and past activity ("You sent $50") are not it.
  const STAGED_RE = /\b(?:amount|total)\b[^\n$€£]{0,40}[$€£]\s?\d|\b(?:send|sending|pay|paying|transfer|transferring|wire|wiring)\b[^\n$€£]{0,30}[$€£]\s?\d/i;
  const BANK_HOSTS = [
    'bankofamerica.com', 'chase.com', 'wellsfargo.com', 'citi.com', 'citibank.com', 'capitalone.com', 'usbank.com',
    'pnc.com', 'tdbank.com', 'truist.com', 'schwab.com', 'fidelity.com', 'ally.com', 'discover.com',
    'americanexpress.com', 'paypal.com', 'venmo.com', 'zellepay.com', 'wise.com', 'mercury.com', 'brex.com',
    'santanderbank.com', 'citizensbank.com', 'key.com', 'regions.com', 'huntington.com', 'navyfederal.org', 'usaa.com',
    'sofi.com', 'chime.com', 'bmo.com', 'westernunion.com', 'remitly.com', 'xoom.com', 'revolut.com', 'payoneer.com',
    'bill.com', 'firstcitizens.com', 'mtb.com', 'fifththird.com',
  ];
  // Messaging and mail (HO-261221-170055-imkq): their pages are conversations, and a message that NAMES a payment
  // ("please pay Pinchas $720 by Zelle") made WhatsApp Web a "money page", so its bare Send was refused as a commit
  // button. On these hosts the page text never makes a money page; a control whose OWN words move money
  // ("Send payment") is still refused (MONEY_ACTION_RE / isPayControl in moneyAction).
  const MESSAGING_HOSTS = [
    'web.whatsapp.com', 'messages.google.com', 'mail.google.com', 'chat.google.com', 'voice.google.com',
    'outlook.live.com', 'outlook.office.com', 'outlook.office365.com', 'outlook.cloud.microsoft', 'mail.yahoo.com',
    'mail.proton.me', 'web.telegram.org', 'app.slack.com', 'teams.microsoft.com', 'teams.live.com', 'discord.com',
    'messenger.com', 'web.skype.com',
  ];
  const CONTROL_SEL = 'button,a,summary,[role=button],[role=link],[role=menuitem],[role=tab],input[type=submit],input[type=button],input[type=image],[onclick],[tabindex]:not([tabindex="-1"])';
  const hostIn = (host, list) => list.some((h) => host === h || host.endsWith('.' + h));
  const fieldWords = (f) => {
    let lab = '';
    try { lab = Array.from(f.labels || []).map((l) => l.innerText || l.textContent || '').join(' '); } catch {}
    return [attr(f, 'aria-label'), attr(f, 'name'), attr(f, 'id'), attr(f, 'placeholder'), lab].map((x) => String(x || '')).join(' ');
  };
  const amountFields = (doc) => {
    try { return Array.from(doc.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio])')).filter((f) => AMOUNT_RE.test(fieldWords(f))); } catch { return []; }
  };
  const docText = (doc) => { try { return String((doc.body && (doc.body.innerText || doc.body.textContent)) || '').slice(0, 60000); } catch { return ''; } };
  function isMoneyPage(doc) {
    let host = '';
    try { host = String(doc.location.hostname || '').toLowerCase(); } catch {}
    if (host && hostIn(host, BANK_HOSTS)) return true;
    if (host && hostIn(host, MESSAGING_HOSTS)) return false;
    const text = docText(doc);
    return (amountFields(doc).length > 0 || STAGED_RE.test(text)) && MONEY_PAGE_RE.test(text);
  }
  // Has the payment reached its amount: an amount field holding one, or an amount stated for review?
  function paymentStaged(doc) {
    if (amountFields(doc).some((f) => Number(String(f.value || '').replace(/[^\d.]/g, '')) > 0)) return true;
    return STAGED_RE.test(docText(doc));
  }
  // A sign-in or code form: it holds a password or one-time-code field (fieldKind 'password').
  const signInForm = (form) => { try { return !!form && Array.from(form.querySelectorAll('input')).some((f) => fieldKind(f) === 'password'); } catch { return false; } };
  // A text field is named by its label, never by what is typed in it: Enter in WhatsApp's composer (a contenteditable
  // with tabindex) read the message "please pay Pinchas $720 by Zelle" as the control's words (HO-261221-170055-imkq).
  const textField = (c) => {
    const t = tagOf(c);
    if (t === 'TEXTAREA') return true;
    if (t === 'INPUT') return !/^(submit|button|image|reset|checkbox|radio)$/i.test(String(c.type || attr(c, 'type') || 'text'));
    return !!c.isContentEditable || /^(textbox|searchbox|combobox)$/i.test(String(attr(c, 'role') || ''));
  };
  const wordsOf = (c) => (textField(c)
    ? [attr(c, 'aria-label'), attr(c, 'placeholder'), attr(c, 'title')]
    : [attr(c, 'aria-label'), tagOf(c) === 'INPUT' ? c.value : (c.innerText || c.textContent), attr(c, 'title')])
    .map((x) => String(x || '').replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ').slice(0, 300);
  // ── subscriptions (job 1819): "subscribe · $5.00" on Sync.so (12/25) charged a card with no approval and no record ──
  // These words alone move nothing (a newsletter, an "Upgrade" link to the prices), so they count only at a checkout: a
  // card field or a visible payment frame on the page, a hosted checkout, or a stated total due.
  const SUBSCRIBE_RE = /\b(?:subscribe|upgrade|renew|reactivate|join|become\s+a\s+member|activate\s+(?:my\s+|your\s+)?(?:plan|membership|subscription)|(?:start|begin|get|try)\b[^\n]{0,30}?\b(?:plan|trial|subscription|membership))\b/i;
  const DUE_RE = /\b(?:due\s+(?:today|now)|total\s+due|charged\s+to\s+(?:your|the)\b)/i;
  function payFrameShows(doc) {
    try {
      return deepAll(doc, 'iframe').some((f) => {
        if (!isPaymentUrl(f.src)) return false;
        const r = f.getBoundingClientRect();   // Stripe also keeps 1px helper frames on every page of a site
        return r.width >= 100 && r.height >= 20;
      });
    } catch { return false; }
  }
  const emailOnlyForm = (form) => { try { return !!form && !Array.from(form.querySelectorAll('input,select,textarea')).some((f) => fieldKind(f) === 'card') && !payFrameShows(form) && !!form.querySelector('input[type=email],input[name*=email i]'); } catch { return false; } };
  function subscribes(c, words, form) {
    if (words.length > 120 || !SUBSCRIBE_RE.test(words)) return false;
    const doc = c.ownerDocument;
    let host = '';
    try { host = String(doc.location.hostname || '').toLowerCase(); } catch {}
    if (hostIn(host, HOSTED_CHECKOUT)) return true;
    if (!amountsIn(words) && emailOnlyForm(form)) return false;   // a newsletter box in a checkout page's footer
    return docIsCheckout(doc) || payFrameShows(doc) || DUE_RE.test(docText(doc));
  }
  // → { control, words, why } when activating `el` (a control, anything inside one, or a FORM submitted by Enter) moves money
  function moneyAction(el) {
    if (!el || el.nodeType !== 1) return null;
    // a sign-in / code form is not money, unless a payment is staged on the page (a code step INSIDE a payment)
    if (tagOf(el) === 'FORM') return !(signInForm(el) && !paymentStaged(el.ownerDocument)) && isMoneyPage(el.ownerDocument) ? { control: el, words: 'the form (submitted by Enter)', why: 'submits a form on a money page' } : null;
    let c = null;
    try { c = el.closest(CONTROL_SEL); } catch {}
    if (!c) return null;
    const words = wordsOf(c);
    if (MONEY_ACTION_RE.test(words)) return { control: c, words, why: 'its words move money' };
    let form = null;
    try { form = c.form || c.closest('form'); } catch {}
    // before the sign-in rule: "create your account and start the trial" holds a password and a card
    if (subscribes(c, words, form)) return { control: c, words, why: 'a subscribe / start-plan button at a checkout', pays: true };
    if ((SIGN_IN_RE.test(words) || signInForm(form)) && !paymentStaged(c.ownerDocument)) return null;
    if (isPayControl(c)) return { control: c, words, why: 'a pay / place-order control' };
    if (words.length <= 40 && BARE_COMMIT_RE.test(words) && isMoneyPage(c.ownerDocument)) return { control: c, words, why: 'a commit button on a money page' };
    return null;
  }
  // The approved amount as it may be written: 2625 → $2,625 / 2,625.00 / 2625 (cents required when not .00).
  function amountRe(amount) {
    const n = Math.round(Number(amount) * 100);
    if (!Number.isFinite(n) || n <= 0) return null;
    const whole = String(Math.floor(n / 100)), cents = String(n % 100).padStart(2, '0');
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',?');
    return new RegExp(`(?<![\\d.,])${grouped}${cents === '00' ? '(?:\\.00)?' : `\\.${cents}`}(?![\\d]|[.,]\\d)`);
  }
  const normWs = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  // ── the store is the payee (job 1819) ──
  // fal.ai's "Purchase $10.00" dialog names no company, so an approval for "fal - Features & Labels, Inc." on fal.ai
  // was refused as "the payee differs". On the approved store's OWN site, a payee that carries the site's brand ("fal"
  // on fal.ai, "Home Depot" on homedepot.com) is shown by being there. Never on a bank or a payment provider (the money
  // goes to somebody else), and a payee without the brand (a cause on a donation site, a seller on a marketplace) must
  // still be named on the page.
  const HOSTED_CHECKOUT = ['checkout.stripe.com', 'buy.stripe.com', 'invoice.stripe.com'];
  // Sites where the money goes to somebody the site only hosts: being there says nothing about the payee.
  const PLATFORM_HOSTS = [
    'thechesedfund.com', 'gofundme.com', 'charidy.com', 'causematch.com', 'givebutter.com', 'givelively.org', 'zeffy.com',
    'donorbox.org', 'classy.org', 'raisethon.com', 'ebay.com', 'etsy.com', 'airbnb.com', 'vrbo.com', 'patreon.com',
    'kickstarter.com', 'indiegogo.com', 'buymeacoffee.com', 'ko-fi.com', 'eventbrite.com', 'facebook.com', 'taskrabbit.com',
    'thumbtack.com', 'upwork.com', 'fiverr.com', 'cash.app', 'square.site', 'myshopify.com',
  ];
  const plain = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '');
  // the site's brand: its registrable name without the ending (www.fal.ai → fal, shop.example.co.uk → example)
  function siteBrand(site) {
    const l = String(site || '').toLowerCase().split('.').filter(Boolean);
    if (l.length < 2 || /^\d+$/.test(l[l.length - 1])) return '';
    const tail = l.length > 2 && l[l.length - 1].length === 2 && /^(?:co|com|org|net|gov|edu|ac)$/.test(l[l.length - 2]) ? 2 : 1;
    return plain(l[l.length - tail - 1]);
  }
  const storeSite = (site) => !!site && !hostIn(site, BANK_HOSTS) && !hostIn(site, PAYMENT_HOSTS) && !hostIn(site, PLATFORM_HOSTS);
  function payeeIsStore(payee, site) {
    const brand = storeSite(site) ? siteBrand(site) : '';
    if (!brand) return false;
    const whole = plain(payee);
    return whole === brand || String(payee || '').split(/[^\p{L}\p{N}]+/u).some((w) => plain(w) === brand)
      || (brand.length >= 5 && whole.startsWith(brand));
  }
  // A store's approval also covers its processor's hosted checkout (moneyGuard.js), where the page must NAME the payee.
  const isHostedCheckout = (host, site) => hostIn(String(host || '').toLowerCase(), HOSTED_CHECKOUT) && storeSite(site);
  const saysWord = (text, w) => !!w && new RegExp(`(?<![\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(text);
  // Does the element's document show the approved payment: the payee's name and the amount (text or an amount field)?
  function moneyShows(doc, approval) {
    const text = docText(doc) + ' ' + amountFields(doc).map((f) => String(f.value || '')).join(' ');
    const re = amountRe(approval && approval.amount);
    const payee = normWs(approval && approval.payee), site = String((approval && approval.site) || '');
    let host = '';
    try { host = String(doc.location.hostname || '').toLowerCase(); } catch {}
    const amount = !!re && re.test(text.replace(/\$\s+/g, '$'));
    const isStore = !!payee && payeeIsStore(approval.payee, site);
    // another merchant's page on the same processor may hold the payee's letters inside a word: whole words only
    if (isHostedCheckout(host, site)) return { payee: saysWord(normWs(text), payee) || (isStore && saysWord(normWs(text), siteBrand(site))), amount };
    return { payee: !!payee && (normWs(text).includes(payee) || (isStore && hostIn(host, [site]))), amount };
  }
  // The control's own words state amounts ("Purchase $25.00") and none is the approved one: that button pays something
  // else, whatever other prices the page lists.
  const amountsIn = (words) => String(words || '').replace(/\$\s+/g, '$').match(/\$\d[\d,]*(?:\.\d+)?/g);
  function namesOtherAmount(words, amount) {
    const said = amountsIn(words), re = amountRe(amount);
    return !!said && !!re && !said.some((x) => re.test(x));
  }
  // The money guard's verdict on activating `el`. `money` = { approval: {amount, payee, card} | null, committed, why }
  // from the service worker. → null (not a money action) | { allow, commit?, note, hit } | { refuse, why, hit }.
  //   no approval                      → refused
  //   committed (approved payment confirmed in the last 10 min) → allowed (a code / final confirm step), unless the
  //                                    page stages another amount (a new payment) → refused
  //   its own words name another amount → refused
  //   the page shows payee AND amount  → allowed; this click commits the approval (it is spent 10 min later)
  //   no amount on the page yet (opening the flow, picking the recipient: "Send a Wire/ACH", Zelle's "Pay") → allowed
  //   an amount on the page, not this payee + amount → refused: this page is not the approved payment
  function moneyVerdict(el, money) {
    const hit = moneyAction(el);
    if (!hit) return null;
    const ap = money && money.approval;
    if (!ap) return { refuse: true, hit, why: (money && money.why) || 'no money approval for this session' };
    const s = moneyShows(hit.control.ownerDocument, ap);
    // after the commit only the approved payment's own follow-up steps: a page staging ANOTHER amount is a new payment
    if (money.committed) {
      if (paymentStaged(hit.control.ownerDocument) && !s.amount) return { refuse: true, hit, why: `the approved payment (${ap.amount} to ${ap.payee}) was already made; this page stages another amount` };
      return { allow: true, hit, commit: false, note: 'a confirm step of the approved payment' };
    }
    if (namesOtherAmount(hit.words, ap.amount)) return { refuse: true, hit, why: `the approved payment is ${ap.amount} to ${ap.payee}; this control names another amount` };
    if (s.payee && s.amount) return { allow: true, hit, commit: true, note: 'the approved payment' };
    // a subscribe button at a checkout is the payment itself: with no price in sight the approval is spent on it, with
    // other prices only it is refused
    if (hit.pays && !s.amount && !amountsIn(docText(hit.control.ownerDocument))) return { allow: true, hit, commit: true, note: 'the approved payment (a subscription; the page states no price)' };
    if (hit.pays) return { refuse: true, hit, why: `this page does not show the approved payment (${ap.amount} to ${ap.payee}; ${s.amount ? 'the payee is not named on it' : 'the amount differs'})` };
    // a button that states an amount is the payment itself, never a step before it
    if (!amountsIn(hit.words) && !paymentStaged(hit.control.ownerDocument)) return { allow: true, hit, commit: false, note: 'a step of the approved payment before its amount' };
    return { refuse: true, hit, why: `this page does not show the approved payment (${ap.amount} to ${ap.payee}${s.payee ? '; the amount differs' : s.amount ? '; the payee is not named on it' : ''})` };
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
    isPaymentUrl, isMessagingHost: (h) => hostIn(String(h || '').toLowerCase(), MESSAGING_HOSTS), inPaymentFrame, fieldKind, maskValue, holdsCardField, redactText, redactDeep, redactBody, luhn,
    isPayControl, docIsCheckout, isMoneyPage, moneyAction, moneyShows, moneyVerdict, amountRe, paymentStaged, payeeIsStore, isHostedCheckout,
    source: `(${installCardMask.toString()})();`,
  });
  try {
    Object.defineProperty(globalThis, '__fastlinkCardMask', { value: api, writable: false, configurable: false, enumerable: false });
  } catch {}
  // Refused without an earlier copy there (a page's own scripts can patch defineProperty before
  // a re-injection runs this): a plain property, so the mask still loads (fb#43).
  if (!globalThis.__fastlinkCardMask) { try { globalThis.__fastlinkCardMask = api; } catch {} }
})();
