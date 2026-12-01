# Payment gate (spec, HO-261201-001859-kjch)

**Status (2026-12-01 00:30):**
- **Built (extension):** `src/paymentGate.js` plus checks in page.js and input.js; the pay-control and checkout rules
  are in `cardMask.js`. Tested with a fake relay and a fake kit.
- **Not built:**
  - the relay side: `/svc/desk-policy`, the desk pairing token, the `policy` frame push;
  - the kit side: the route, the "last consumed" record, the token mint.
- Agreed with desk-kit (FAIL-261201-002546-mc45, FAIL-261201-002629-tafd; boss HO-261201-002600-mffz); see §4, §5
  and §5a.

Defense in depth behind the desk's payment flow (kit `DESK-PROFILE.md` §1a: one pending payment, the owner's YES,
`POST /desk/payments/<id>/consume`). Card masking (`CARD-MASKING.md`, 0.4.51) keeps card data out of Claude. This
gate keeps Claude from **using** the card without a consumed approval, whatever it is told.

## 1. Where it applies
- A per-browser setting, `paymentGate` (§5).
- Default **ON** in the desk build: the Chrome Web Store copy (extension id `eiifomohibgelcdhadklpmdnoblpalde`,
  which desks install).
- Default **OFF** in the self-hosted feed / unpacked copy (`ockcjadbkdfgfllidpcoamcepahfmlpf`: hvm-boss Dunkin/Jewel,
  family browsers). Their `/order` presses are code-guarded on their side.
- The kit can turn it on or off per browser (§5). Nothing a tool call carries can change it.
- The extension checks it at every call. With the gate ON, every rule below holds.

## 2. Checkout page
A tab is a **checkout** when any of these holds:
- its top document has a card field;
- any frame of it has a card field;
- any frame of it is on a payment provider's host.

"Card field" and "payment host" use the same rule as masking (`cardMask.js`: `fieldKind(el) === 'card'`,
`PAYMENT_HOSTS`). There is one list.

## 3. What is refused without an approval
On a checkout tab whose **domain** has no consumed approval (§4):

| Action | Refused when |
|---|---|
| `fast_fill` / `fast_select_option` / `fast_type` | the target (or the focused field, for `fast_type`) is a card field, or sits in a payment frame |
| `fast_click` | the target is a card field or is in a payment frame (a click there opens Google Password Manager card autofill); or the target is a submit/pay control: `type=submit`, or a button/link whose text or label says pay / place order / complete order / purchase / buy now / submit order / confirm payment / donate, in a document or form that holds a card field, or on a checkout tab |
| `fast_click_xy`, `fast_key_press` | always on a checkout tab. Coordinates and keys can't be tied to a page target: they reach Chrome's autofill popup and Enter submits forms |
| `fast_screenshot` (and `screenshot:true`) | always on a checkout tab (it would show the card as drawn; this closes the CARD-MASKING screenshot gap on desks) |
| `fast_evaluate` | always on a checkout tab |

- A refused call does nothing on the page. It answers
  `{error, code:"payment_gate", domain, hint:"a payment needs the owner's approval first (the payment tool); FastLink then allows card autofill and the pay button on <domain> for 10 minutes"}`.
- Everything else still works on a checkout tab: shipping and contact fields, cart buttons, reading the page (card
  values are masked anyway).
- **Domain** = the tab's top-level host. A payment frame's own host never counts.

## 4. Approval lookup (kit; agreed)
- `GET /desk/payments/consumed?domain=<host>`, `Authorization: Bearer <gate token>` (desk-scoped, kit-minted, revocable).
- Kit answers from a per-desk **last consumed** record `{domain, consumed_at, valid_until = consumed_at + 600}`. A later pending payment does not erase it.
  - `200 {id, domain, consumed_at, valid_until}`: a payment of this desk was consumed at most 10 min ago, for a
    `domain` equal to `<host>` or a parent of it. That is the same D1 rule the payment tool already applies.
  - `404 {error:"no_consumed_approval"}`: no such payment.
  - Kit logs ids only.
- **The extension:**
  - asks only when a gated action meets a checkout tab;
  - caches a 200 per domain until `valid_until`, never past it;
  - never caches a 404.
- **Fail closed:** kit unreachable, a timeout (5 s), a non-200/404 answer, or no credential → refused, with
  `code:"payment_gate_unavailable"`.
- One consumed approval opens that domain for its window only. It doesn't extend itself, and a new payment needs a
  new YES.

## 5. Setting and credential: the channel (to agree with desk-kit)
The extension has no desk key. It needs:
- `paymentGate` (on/off);
- the kit URL;
- a **desk-scoped gate token**. Kit-minted, it can only read §4 for that desk, and kit can revoke it.

Options:
1. **Relay-delivered.**
   - The kit sets `{paymentGate, kitUrl, gateToken}` for the desk's FastLink browser on the relay, through a relay
     service route with a kit service secret.
   - The relay sends it to the extension in a `policy` frame after `hello`.
   - The extension keeps it in `chrome.storage.session` (gone at browser restart; re-sent on connect).
   - Claude's tools never reach it: the relay accepts it only on the service route.
2. **Chrome managed policy.**
   - The desk app writes it next to the force-install policy (`3rdparty.extensions.<id>`), and the extension reads
     `chrome.storage.managed`. Pages and Claude can't write it.
   - Needs admin on macOS (same blocker as force-install).

**Agreed: 1.**
- `PUT https://relay.ytx.app/svc/desk-policy`, `Authorization: Bearer <RELAY_KIT_SECRET>`, body
  `{deskId, paymentGate, kitUrl, gateToken|null}`.
- Answers: `200 {ok, browsers:n}`, or `404 {error:"unknown_desk"}`.
- Kit pushes on token mint / rotate / revoke. Revoke = `gateToken:null`: the gate stays ON and every card action is
  refused.
- The policy applies to every browser of the relay account bound to that desk (§5a).

### 5a. Desk ↔ relay account binding (agreed; relay + kit to build)
- For desks, a kit-minted signed pairing token **replaces** the human pair code. The relay keeps pair codes for
  non-desk users only.
- **Token:** `base64url(JSON{deskId, exp ≤ 10 min, nonce})` + `.` + `base64url(HMAC-SHA256(RELAY_PAIR_SECRET, header))`.
  - It is single use: the relay records the nonce.
  - `RELAY_PAIR_SECRET` is separate from `RELAY_KIT_SECRET` (one key per purpose).
  - Kit mints it behind the desk key (e.g. `GET /desk/fastlink-pairing`).
- **Agreed (FAIL-261201-002830-9njz):** the engine opens `https://relay.ytx.app/pair/desk?t=<token>` in the client's
  Chrome profile, which is signed in to FastLink.
  - The relay binds the deskId to **that signed-in account** (so the policy reaches its browsers).
  - It mints the machine's agent pairing, which the engine collects with the same token.
  - A consumed or expired token answers `410` / `409`; the engine asks kit for a fresh one.
- **Secrets:** generated on hvm and set on the relay. A 0600 handoff file goes to kit, then is deleted.

Original recommendation: **1**. A desk-build browser with no policy yet keeps the gate ON and has no token, so every gated
action is refused (fail closed).

## 6. Enforcement points
- **Service worker** (`src/paymentGate.js`):
  - removes any caller-sent gate field from the call's args;
  - decides "checkout?" with a probe in all frames (cardMask);
  - holds the approval cache;
  - refuses whole-tab actions (`click_xy`, `key_press`, `screenshot`, `evaluate`) itself.
  - For target actions, it passes its verdict into page.js as a SW-only arg (`__gate: {checkout, approved}`), which
    the relay path can't set because the SW overwrites it.
- **page.js:** refuses fill / select / click on a gated target, after resolving it and before touching it.
- **input.js:** `fast_type` refuses when the focused field is a card field (the focus probe already reports
  `fieldKind`).
- Batches: each `fast_batch` step goes through the same SW check.

## 7. Tests
- **Unit:** checkout detection, the target rules, the approval cache, fail closed.
- **e2e (Chromium, fake relay + fake kit):**
  - gate ON:
    - a card fill, a click into the Stripe frame, the Pay button, click_xy, Enter and a screenshot are each refused;
    - shipping fields still fill;
    - after a fake consumed approval, card autofill and Pay go through;
    - after `valid_until`, they are refused again;
    - kit down → refused;
  - gate OFF (feed id): all allowed.

## 8. Shipping
- The desk build is the **Web Store** copy. A person uploads it (`fast-ext/store/STORE-UPLOAD.md`) and Google
  reviews it, so "at night" means the upload is ready at night; it goes live after review.
- The feed copy carries the same code with the gate OFF by default.
- Client payments stay flagged off (`policy.payments=false`) until kit's passkey flow ships, so a desk with the gate
  ON and no kit route yet only refuses card actions that aren't allowed today anyway.
