# Card masking

Card data never reaches Claude (or any client) through FastLink: assistants check out with
Google Password Manager card autofill, and FastLink output shows only that a card field is
filled. Since extension 0.4.51.

## The rule (one source: `fast-ext/src/cardMask.js`)

| What | Shown as |
|---|---|
| A card field: `autocomplete` `cc-number` / `cc-csc` / `cc-exp` / `cc-exp-month` / `cc-exp-year` (inputs and selects); a name / id / Stripe field name saying card number, CVC/CVV/CSC, card expiry; an aria-label / placeholder saying card number, security code, CVC, `MM / YY` | `"[masked card field]"` (`""` when empty) |
| Any field inside a payment provider's **frame** (Stripe, Braintree, Adyen, Checkout.com, Shopify card fields, Square, Authorize.net, Recurly, Chargebee, Spreedly, CyberSource, Worldpay, PayPal card fields, Google Pay, …: `PAYMENT_HOSTS`) | `"[masked card field]"` |
| `type=password` | `"[masked password]"` |
| A Luhn-valid run of 13-19 digits (spaces / dashes allowed) in any string of any result or watch event | `"[masked card number]"` |
| A captured request / response body (`fast_capture`): JSON key paths and form keys ending in a card token (`card.number`, `card[cvc]`, `exp_month`, …) | `"[masked card field]"` |
| A captured request to a payment provider's host | `"[masked: payment provider request]"` (whole body) |

The cardholder name (`cc-name`) is not masked. The provider's own site opened as the tab
(a PayPal or Stripe login page) is not masked: only its frames inside another page are.

## Where it runs

- **Page reads** (`page.js`, MAIN world; `cardMask.js` is loaded just before it by the
  manifest and every re-injection): snapshot items, action-result snapshots, fill /
  select read-backs, candidate lists, form-state `changed` lines. Raw values are still
  compared internally, so a fill of a card field verifies; only the mask is reported.
- **Isolated-world readers** (`executeMasked` in `util.js` loads `cardMask.js` first):
  `fast_frame_read`, `fast_text` (field values, and value attributes in `html:true`),
  the `fast_type` focus read-back, `fast_watch` item reads (`@value`).
- **Google Pay sheet**: `cardMask.js` source is evaluated in the sheet first; field values
  are never read as labels.
- **Egress**: every call result (`dispatchAction`) and every watch event (`pushEvents`)
  goes through `redactDeep` (card numbers).
- A tab whose page script predates 0.4.51 is refused (`content_script_not_live`: reload
  the tab), never run unmasked.

## Known gaps

- **Screenshots are not masked**: `fast_screenshot`, the `screenshot:true` companion on an
  action, and vision tools see the page as drawn. Card fields usually draw the number as
  typed; autofilled ones too. Do not screenshot a checkout page with card data on it.
- **`fast_evaluate`** (operator / secure builds only) runs page JavaScript and returns what
  it returns: only card numbers are redacted from its result.
- **`fast_fetch`** returns a site API's raw body and is not redacted (13-19 digit product
  codes such as EAN-13 would be corrupted).
- A card field with none of the signals above (no autocomplete, an unrecognized name, a
  provider frame not on the list) is read normally; its card number is still redacted by
  the Luhn rule, a CVC or expiry is not.
- `fast_type` into a card field cannot be read back: it answers `verified:false` with
  "card field: value masked" (as for passwords).
