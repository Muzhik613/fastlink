# Filling a stored secret (`secretRef`)

A password is filled by NAME. The value never appears in a tool call, a result, a transcript, a log or
in clear on the relay.

```
fast_fill {match: "Password", secretRef: "mychart"}
fast_fill {fields: {"Username": {secretRef: "mychart/user"}, "Password": {secretRef: "mychart"}}}
fast_batch {actions: [{name: "fast_fill", args: {match: "Password", secretRef: "mychart"}}, …]}
```

The result reads `{verified: true, value: "filled, 14 chars", …}`. Needs extension 0.4.83, helper 2.0.8 and the
relay that ships with them. Works through the helper (Claude Code) and `call.js` scripts; not from Python
(`fastlink_call.py` refuses it), the claude.ai connector, or a sealed secure browser.

## Storing one

The value comes from stdin (a pipe, or a hidden prompt), never from an argument:

```sh
node fast-dxt/server/index.js secret set mychart --origin https://mychart.example.org
some-vault-command | node fast-dxt/server/index.js secret set boa --origin https://www.bankofamerica.com --origin https://secure.bankofamerica.com
node fast-dxt/server/index.js secret set mychart/user --kind username --origin https://mychart.example.org
node fast-dxt/server/index.js secret list | rm <name> | trust <browser>
```

`--origin` is exact (scheme, host, port); repeat it for each host the sign-in form is served from, which is the
FRAME's address when the form is in a frame. `--kind` is `password` (default), `username` or `otp`.

`~/.fastlink/secrets.json` (0600) holds the values encrypted under `~/.fastlink/secrets.key` (0600). **No OS
keychain**, on purpose: the macOS one can raise a password prompt on the user's screen, and this must never do that
(HO-261223-093920-25k4). Nothing here calls the Keychain or any other macOS security service.

## What refuses

| Check | Where |
|---|---|
| `secretRef` anywhere but `fast_fill` (e.g. `fast_type`), or beside `value` / `append` | helper, before anything is sent |
| A call that still carries `secretRef` (a session on a helper older than 2.0.7, claude.ai, Grok): `secret_ref_old_helper`, "/mcp reconnect" | relay, before any browser is asked |
| The document holding the field is not on one of the secret's origins | extension, before the page gets the value; the fill is pinned to that document (`documentId`) |
| `password` into anything but `type=password`; `username` / `otp` into a field not named like one; any card field | page.js `fillSecret` |
| The same encrypted secret a second time, or after 5 minutes | extension (`secretBox.js`, single-use challenge) |
| A browser whose key changed since the first use | helper; after a FastLink reinstall a person runs `secret trust <browser>` |

## How it travels

1. The helper asks the browser for its public key and a challenge (`fast_secret_key`, unlisted).
2. It encrypts `{value, kind, origins}` to that key (ECDH P-256, HKDF-SHA256, AES-256-GCM): `server/secrets.js`.
3. The relay forwards ciphertext. The extension opens it (`src/secretBox.js`; private key non-extractable, in
   IndexedDB), finds the field with a placeholder, checks origin and field, and fills (`actions/secretFill.js`).
4. The field is marked, so every read of it is masked even if the page turns it into plain text (`cardMask.js`). An
   exact copy of a filled password (6+ characters) is masked in every result and watch event for the rest of the
   Chrome session, including `fast_evaluate` and captured requests.

## Limits

- **Screenshots** are pictures: a page showing the password (after "show password") shows it there too.
- **Page JavaScript** (`fast_evaluate`, operator build): exact copies are masked, altered ones (reversed, split) are not.
- **This machine's user** can decrypt the store; so can any program running as them. It protects transcripts and
  against other sites, not against someone on the machine.
- **First use of a browser** trusts the key the relay passes on, and only in a call that names the browser
  (`browser:"mac"`, or one pinned with `fast_profile`); later uses check it. A different browser answering is refused.
- The value is set without key presses. A site that refuses that needs the user (`fast_handoff`), not `fast_type`.
