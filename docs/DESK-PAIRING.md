# Desk pairing (contract: relay + extension + kit + engine)

HO-261201-102441-vcx6 (boss decisions: the DESK is the relay account; the update feed moves to relay.ytx.app).
Replaces the human pair code for Frondesk desks. Non-desk FastLink users keep `/pair/new` codes.
Supersedes `PAYMENT-GATE.md` §5a's "bind deskId to the signed-in account": nobody signs in to FastLink for a desk.

## 1. Token (kit mints, desk-key-gated, e.g. `GET /desk/fastlink-pairing`)
```
t = b64u(JSON{deskId, exp, nonce, name?}) + "." + b64u(HMAC-SHA256(RELAY_PAIR_SECRET, <first segment as ASCII>))
```
- `b64u` = base64url, no padding. JSON is UTF-8.
- `deskId`: `[A-Za-z0-9_-]{1,64}` (kit desk ids are 8 lowercase hex chars).
- `exp`: epoch **seconds**, at most now + 600 (the relay allows 30 s clock skew).
- `nonce`: at least 16 random bytes, b64u (≥ 22 chars). Single use: the relay records it.
- `name` (optional): the browser name, `[a-z0-9_-]{1,32}`, default `assistant`.
- A used token answers `409`, an expired one `410`; the kit mints a fresh one on every request.

## 2. Relay routes (relay.ytx.app)
| Route | Caller | Answer |
|---|---|---|
| `POST /pair/desk/claim {t}` | the extension | `200 {deviceToken, userId:"desk:<deskId>", wssUrl, name}`; `400` malformed, `401` bad signature, `409` used, `410` expired |
| `GET /pair/desk?t=<token>` | a person, in the Chrome that has FastLink | a page whose one button hands `t` to FastLink (below). It does not consume the token |
| `GET /pair/desk/<nonce>/agent?k=<proof>&name=<machine>` | the engine / box brain | `401` without a valid `k`; `202 {pending:true}` until the browser has claimed; then `200 {agentToken}` **once**; `410` after that or 15 min after the claim |

`k = b64u(HMAC-SHA256(RELAY_PAIR_SECRET, "agent:" + nonce))`. The kit computes it and puts it only in the
`agent_url` it gives the engine. The nonce alone is not enough: it is inside the token, which the browser, the
page URL and the box's world-readable policy file all carry.
| `GET /svc/desk/<deskId>/browsers` | kit, `Bearer RELAY_KIT_SECRET` | `200 {browsers:[{name, connected, lastSeen, version}]}`; `404 {error:"unknown_desk"}` |

Claim effects: relay account `desk:<deskId>` (created on first claim); an active browser of the same name in that
account is **revoked and replaced** (one browser per name; a reinstalled box takes its name back).

## 3. How the token reaches FastLink
- **Linux box (0 clicks).** The kit mints the token; the box engine fetches it and writes it into the Chrome policy file (§4) as `pairToken`. FastLink reads
  `chrome.storage.managed` at start and whenever policy changes, and claims a token whose nonce it hasn't tried.
  To retry, the engine writes a fresh token; FastLink picks it up within seconds.
- **Own PC or Mac (1 click).** The engine opens `https://relay.ytx.app/pair/desk?t=<token>` in the assistant Chrome.
  The page sends the token to FastLink (`externally_connectable`, relay origin only); FastLink claims it and the page
  shows "Connected". If FastLink isn't installed, the page says so.
- Then the engine (or box brain) polls `GET /pair/desk/<nonce>/agent` and writes the agent token to
  `~/.fastlink/agent.json` (same file `pair <CODE>` writes).
- Success for kit's setup state: `GET /svc/desk/<deskId>/browsers` shows the name `connected:true`.

## 4. Linux box policy file (the box engine writes it; reference: `release/install/install-linux.sh`)
`/etc/opt/chrome/policies/managed/fastlink.json` (Google Chrome; Chromium can't do Chrome sync), mode 0644:
```json
{
  "ExtensionSettings": {
    "ockcjadbkdfgfllidpcoamcepahfmlpf": {
      "installation_mode": "force_installed",
      "update_url": "https://relay.ytx.app/feed/updates.xml",
      "toolbar_pin": "force_pinned"
    }
  },
  "3rdparty": { "extensions": { "ockcjadbkdfgfllidpcoamcepahfmlpf": { "pairToken": "<token>" } } }
}
```
- The box runs the feed copy (the Web Store copy lags by a manual upload + review).
- A desk-paired browser (`userId` `desk:…`) has the payment gate **ON** by default, whichever copy it is
  (`PAYMENT-GATE.md` §1).

## 5. Update feed
`https://relay.ytx.app/feed/updates.xml` → `https://relay.ytx.app/feed/fastlink-<version>.crx`, served as static
assets of the relay Worker (`fastlink-relay/public/feed/`, committed, so any deploy carries the feed). From 0.4.52 the manifest's `update_url` is this feed. The old
GitHub feed (`raw.githubusercontent.com/Turetsky/fastlink/.../updates.xml`) only bridges browsers to 0.4.52, then is
deleted.
