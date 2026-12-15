"""PreToolUse guard for fastlink browser automation.

Written 2026-08-17 after a blind fast_click_xy on aa.com landed two screens
into canceling a real flight reservation. Two rules:
  1. Coordinate clicks are never allowed. Click by element index instead.
  2. Actions that cancel a trip or booking, kill an account, or move money
     must be confirmed. Whole words only: a plain Cancel button, DataTransfer,
     or `cancelable` pass (Alex, 2026-09-23).
     Money needs a commit verb next to a money word ("Send wire", "Approve
     payment"). A bare "Wire" menu or "Download transactions" passes: reading
     a bank portal is not moving money (Alex, 2026-09-25).
"""
# version 2 (2026-12-15): a subagent is judged from its own transcript (own_transcript)
import json
import os
import re
import sys

BOOKING = r"trip|flight|reservation|booking|ticket|itinerary|subscription|membership|account|policy"
MONEY = r"wire|transfer|payment|payoff|withdrawal|funds|ach"
COMMIT = r"send|submit|approve|release|initiate|authori[sz]e|execute|confirm|make|process|schedule"
DESTRUCTIVE = re.compile(
    r"\bcancel\w*\b.{0,40}?\b(?:%s)s?\b|\b(?:%s)s?\b.{0,40}?\bcancel\w*\b|"
    r"\b(?:delete|close|deactivate|terminate)[-_ ]?(?:my[-_ ]?)?account\b|"
    r"\b(?:%s)\w*\b.{0,40}?\b(?:%s)s?\b|\b(?:%s)s?\b.{0,40}?\b(?:%s)\w*\b|"
    r"\bsell[-_ ]?all\b|\brevoke\b"
    % (BOOKING, BOOKING, COMMIT, MONEY, MONEY, COMMIT),
    re.I | re.S,
)

def deny(reason):
    print(json.dumps({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason,
        }
    }))
    sys.exit(0)

def own_transcript(payload):
    """The transcript of whoever is calling. A subagent's tool calls fire this hook with the PARENT's transcript_path
    plus its agent_id; its own fast_list / fast_tab are in <session>/subagents/agent-<agent_id>.jsonl (HO-261215-130415:
    reading the parent's file refused a subagent's WhatsApp steps after its own fast_list). A subagent that has run no
    fast_list of its own falls back to the parent's, so a WhatsApp tab the parent saw still counts."""
    main = payload.get("transcript_path")
    agent = str(payload.get("agent_id") or "")
    if not main or not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", agent):
        return [main]
    sub = os.path.join(os.path.splitext(main)[0], "subagents", "agent-%s.jsonl" % agent)
    return [sub, main] if os.path.exists(sub) else [main]


def whatsapp_tabs(payload):
    """(listed, opened) from the caller's own transcript, else its parent's when it ran no fast_list itself."""
    paths = own_transcript(payload)
    for i, path in enumerate(paths):
        listed, opened = whatsapp_tabs_seen(path)
        if listed is not None or opened or i == len(paths) - 1:
            return listed, opened
    return None, []


def whatsapp_tabs_seen(transcript_path):
    """From this session's transcript: (ids of web.whatsapp.com tabs in its latest fast_list, or None when it ran no
    fast_list; ids of WhatsApp tabs its own fast_tab opened after that list)."""
    listed, opened, calls = None, [], {}
    try:
        with open(transcript_path, encoding="utf-8", errors="replace") as f:
            for line in f:
                if "fast_list" not in line and "fast_tab" not in line and "tool_result" not in line:
                    continue
                try:
                    content = (json.loads(line).get("message") or {}).get("content")
                except ValueError:
                    continue
                for b in content if isinstance(content, list) else []:
                    if not isinstance(b, dict):
                        continue
                    if b.get("type") == "tool_use" and str(b.get("name", "")).endswith(("fast_list", "fast_tab")):
                        calls[b.get("id")] = (b["name"], b.get("input") or {})
                    elif b.get("type") == "tool_result" and b.get("tool_use_id") in calls:
                        name, inp = calls.pop(b["tool_use_id"])
                        text = json.dumps(b.get("content"))
                        if name.endswith("fast_list") and str(inp.get("browser", "mac")) == "mac":
                            listed, opened = [int(i) for i in re.findall(
                                r'\\"id\\":\s*(\d+)[^{}]*?\\"url\\":\s*\\"https://web\.whatsapp\.com', text)], []
                        elif name.endswith("fast_tab") and "web.whatsapp.com" in str(inp.get("url", "")):
                            opened += [int(i) for i in re.findall(r'\\"(?:tabId|id)\\":\s*(\d+)', text)[:1]] or [0]
    except (OSError, TypeError):
        return None, []
    return listed, opened


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception:
        sys.exit(0)

    tool = payload.get("tool_name", "")
    if "fastlink" not in tool:
        sys.exit(0)
    args = payload.get("tool_input") or {}

    if tool.endswith(("fast_click_xy", "fast_drag_xy")):
        deny(
            "Blocked: blind coordinate clicking is disabled. On 2026-08-17 a "
            "fast_click_xy aimed at 'Check in' hit 'Cancel trip' 99px away and "
            "opened aa.com's flight-cancellation flow. Take a fresh "
            "fast_snapshot and click the element by its index, or use "
            "fast_evaluate to dispatch a click on the resolved element."
        )

    # mac1 and mac2 are profiles of the same Chrome app, so focus on either
    # raises Chrome over whatever Alex is working in. focus:false switches the
    # tab without raising the window. Edge on eden is not his screen.
    # (Focus log 11/1-11/23: 21 of 70 focus:true switches pulled Chrome
    # forward within 4s, against 4 of 230 focus:false.)
    # A direct fast_switch with focus:true is a session deciding a page only
    # works in front, which Alex allows without asking (11/6, again 11/23: "when
    # you have to, you can bring to front"). Only focus buried in a fast_batch
    # stays blocked: that is the scripted reflex the focus log caught.
    steps = [] if tool.endswith("fast_switch") else [
        a.get("args") or {} for a in args.get("actions") or []
        if isinstance(a, dict) and str(a.get("name", "")).endswith("fast_switch")]
    # The inbox agent's WhatsApp status post runs only after Alex taps Send and
    # must raise the tab (a covered WhatsApp Web never loads the flyer, 11/23
    # flyer #4); it sets this, raises once and gives the screen back.
    if any(s.get("focus") not in (None, False, "false") for s in steps) \
            and args.get("browser") != "fastlinkedge" \
            and os.environ.get("FASTLINK_FOCUS_APPROVED") != "1":
        deny(
            "Blocked: fast_switch with focus raises Chrome over the window Alex "
            "is working in. Use focus:false (the tab still becomes active, so "
            "fast_screenshot works), or read it with fast_snapshot / fast_text."
        )

    # WhatsApp Web lives only in the second profile (FastLink "mac" since the 11/30 rename; "mac-2" is his MAIN profile). A copy opened in his main
    # Chrome fights it ("WhatsApp is open in another window") and pops "Leave site?"
    # on his screen when either is closed or reloaded (Alex 12/1: "it's always doing it,
    # fundamentally solve it").
    if tool.endswith(("fast_tab", "fast_nav")) and "web.whatsapp.com" in str(args.get("url", "")) \
            and str(args.get("browser", "")) in ("mac-2", "mac1"):
        deny(
            "Blocked: WhatsApp Web is only opened in browser \"mac\" (the second "
            "Chrome profile). A copy in the main profile fights it and leaves "
            "'Leave site?' prompts on Alex's screen. Use browser:\"mac\", and "
            "reuse its existing WhatsApp tab (fast_switch match:\"web.whatsapp.com\")."
        )

    # WhatsApp Web keeps ONE tab in "mac" (Profile 2). A second web.whatsapp.com tab takes the session and the tab Alex
    # keeps open shows "WhatsApp is open in another window. Use here" (12/1 18:14: a send's fast_tab at 17:46).
    # A session must fast_list first; a new WhatsApp tab passes only when its latest fast_list shows none and it has
    # not opened one since. A fast_nav to WhatsApp passes only in that tab.
    url = str(args.get("url", ""))
    if tool.endswith(("fast_tab", "fast_nav")) and "web.whatsapp.com" in url \
            and str(args.get("browser", "")) not in ("mac-2", "mac1", "fastlinkedge"):
        listed, opened = whatsapp_tabs(payload)
        if tool.endswith("fast_tab"):
            if listed is None:
                deny("Blocked: WhatsApp Web keeps one tab in browser \"mac\"; a second one takes the session and "
                     "leaves \"Use here\" on the tab Alex keeps open. Run fast_list {\"browser\": \"mac\"} first and "
                     "use the web.whatsapp.com tab it shows (fast_nav with its tabId to a send?phone= link). A new "
                     "tab is allowed only when fast_list shows none.")
            if listed or opened:
                deny("Blocked: browser \"mac\" already has its WhatsApp Web tab (id %s). A second tab takes the "
                     "session and leaves \"Use here\" on it. Re-pin that tab (fast_switch {\"tabId\": %s, \"focus\": "
                     "false}) and fast_nav it (tabId %s) instead; never close it."
                     % ((listed or opened)[0], (listed or opened)[0], (listed or opened)[0]))
        elif listed and args.get("tabId") not in (None, "") and int(args["tabId"]) not in listed:
            deny("Blocked: loading WhatsApp Web in tab %s makes a second WhatsApp tab beside tab %s, which then "
                 "shows \"Use here\". fast_nav tab %s instead." % (args["tabId"], listed[0], listed[0]))

    haystack = " ".join(
        str(v) for v in args.values() if isinstance(v, (str, int, float))
    )
    hit = DESTRUCTIVE.search(haystack)
    # The inbox agent's Zelle session runs only after Alex taps Send on the
    # payment card; it sets this so its Pay and top-up Transfer go through
    # (2026-10-25 the guard stopped a 5720 -> 9738 top-up mid-payment).
    # Cancel and account-closing actions stay blocked.
    if hit and os.environ.get("FASTLINK_MONEY_APPROVED") == "1" and not re.search(
        r"cancel|delete|close|deactivate|terminate|revoke|sell", hit.group(0), re.I
    ):
        hit = None
    if hit:
        deny(
            "Blocked: this browser action targets '%s', which reads as "
            "destructive. Show the user the page and get explicit confirmation "
            "for this specific action before proceeding." % hit.group(0)
        )

    sys.exit(0)

main()
