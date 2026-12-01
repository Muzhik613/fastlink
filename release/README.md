# FastLink self-hosted auto-update (signed `.crx`)

Installing through this feed (policy install, per OS): see `install/README.md`. Desk boxes: `docs/DESK-PAIRING.md`.

The feed is served by the relay Worker as static assets:

```
https://relay.ytx.app/feed/updates.xml  ->  https://relay.ytx.app/feed/fastlink-<version>.crx
```

Source: `fastlink-relay/public/feed/` (committed, so every relay deploy carries it). It holds exactly one `.crx`.
Chrome polls `updates.xml` about every 5 hours through the manifest's `update_url`. When it names a higher
`version`, Chrome downloads the `.crx`, checks that it is signed with the same key
(`../fastlink-extension-signing-key.pem`, gitignored; it fixes extension id `ockcjadbkdfgfllidpcoamcepahfmlpf`) and
updates without asking. **If the feed 404s, every feed browser stops updating without any error** (the 2026-09-16
prune did that once). A policy's update URL is only used for the first install; updates follow the manifest.

## Cutting a release

1. Bump `"version"` in `fast-ext/manifest.json`, commit.
2. `release/build-crx.sh X.Y.Z` packs the committed `fast-ext/` into a signed `.crx` and rewrites
   `fastlink-relay/public/feed/` (the new `.crx` replaces the old one; `updates.xml` points at it).
3. Commit the feed, push, then `wrangler deploy` from `fastlink-relay/` (keep the previous version id for rollback).
4. Verify: `curl -s https://relay.ytx.app/feed/updates.xml` names X.Y.Z and the `.crx` URL answers 200.

Also re-sync `fast-ext-dad/` (the father's profile on THIS machine) per CLAUDE.md.

## Moving off the GitHub feed (0.4.52, one time)

Until 0.4.51 the feed was `raw.githubusercontent.com/Turetsky/fastlink/main/release/updates.xml` with GitHub
Release assets. `release/updates.xml` now names 0.4.52 at the relay `.crx`, so a browser on the old feed takes
0.4.52 once and from then on follows the relay feed. When `fast_status` shows every feed browser on ≥ 0.4.52,
delete `release/updates.xml` and this section. Policies that still name the GitHub URL (Alex's laptop HKLM
forcelist) only matter for a reinstall; rewrite them to the relay feed when next on that machine.
