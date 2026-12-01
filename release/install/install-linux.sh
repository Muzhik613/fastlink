#!/bin/sh
# FastLink one-time installer for Linux (Google Chrome and Chromium, deb or snap).
# Writes ONE Chrome managed-policy file that force-installs FastLink from its update feed on
# relay.ytx.app, pins it to the toolbar and (optionally) carries a desk pairing token
# (docs/DESK-PAIRING.md §4). Chrome installs it and keeps it up to date by itself (~every 5 h).
#
#   sudo sh install-linux.sh                          install (then restart the browser)
#   sudo sh install-linux.sh --pair-token <token>     install + pair to a desk, no clicks (kit-minted token)
#   sudo sh install-linux.sh --remove                 uninstall (deletes the policy; the browser removes FastLink)
#
# The desk box engine writes the same file itself (token from kit); this script is the reference for its layout.
# Replace, don't layer: if FastLink was loaded unpacked (--load-extension or "Load unpacked"),
# stop loading it that way. Both copies share one extension id; the policy copy takes over
# and keeps its pairing (chrome.storage is per id).
set -eu

ID=ockcjadbkdfgfllidpcoamcepahfmlpf
FEED=https://relay.ytx.app/feed/updates.xml
FILE=fastlink.json
# Google Chrome, Chromium (deb), Chromium (snap reads the host's /etc/chromium-browser).
DIRS="/etc/opt/chrome/policies/managed /etc/chromium/policies/managed /etc/chromium-browser/policies/managed"

[ "$(id -u)" = 0 ] || { echo "run with sudo: sudo sh $0 $*"; exit 1; }

TOKEN=""
case "${1:-}" in
  --remove)
    for d in $DIRS; do rm -f "$d/$FILE"; done
    echo "FastLink policy removed. Restart the browser; it removes FastLink."
    exit 0 ;;
  --pair-token)
    TOKEN="${2:?--pair-token needs the token}"
    # base64url segments joined by one dot: nothing that needs JSON escaping.
    printf '%s' "$TOKEN" | grep -Eq '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$' || { echo "not a desk pairing token"; exit 1; } ;;
  "") ;;
  *) echo "usage: sudo sh $0 [--pair-token <token> | --remove]"; exit 1 ;;
esac

THIRD=""
[ -n "$TOKEN" ] && THIRD=",
  \"3rdparty\": { \"extensions\": { \"$ID\": { \"pairToken\": \"$TOKEN\" } } }"

for d in $DIRS; do
  mkdir -p "$d"
  cat > "$d/$FILE" <<EOF
{
  "ExtensionSettings": {
    "$ID": {
      "installation_mode": "force_installed",
      "update_url": "$FEED",
      "toolbar_pin": "force_pinned"
    }
  }$THIRD
}
EOF
  chmod 644 "$d/$FILE"
done
echo "FastLink policy installed. Restart the browser (fully quit it), then check:"
echo "  chrome://policy        ExtensionSettings lists $ID"
echo "  chrome://extensions    FastLink, 'Installed by your administrator', pinned to the toolbar"
if [ -n "$TOKEN" ]; then
  echo "FastLink pairs itself to the desk with the token (valid 10 minutes, single use)."
else
  echo "New browser: open FastLink's welcome page and pair it with a code from https://relay.ytx.app/pair/new"
fi
