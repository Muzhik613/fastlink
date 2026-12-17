"""Run: python3 hooks/test_fastlink_guard.py. HO-261215-130415-tm8h: a subagent is judged from its own transcript.
HO-261216-182846-x2q7: money moved to the extension (v3)."""
import json, os, subprocess, sys, tempfile

HOOK = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fastlink_guard.py")
T = "mcp__fastlink__"

def use(i, name, inp):  return {"message": {"content": [{"type": "tool_use", "id": i, "name": T + name, "input": inp}]}}
def res(i, payload):    return {"message": {"content": [{"type": "tool_result", "tool_use_id": i, "content": [{"type": "text", "text": json.dumps(payload)}]}]}}
def write(path, rows):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f: f.write("".join(json.dumps(r) + "\n" for r in rows))

def run(tool, inp, transcript, agent=None):
    p = {"tool_name": T + tool, "tool_input": inp, "transcript_path": transcript, "session_id": "s"}
    if agent: p["agent_id"] = agent
    out = subprocess.run([sys.executable, "-S", "-E", HOOK], input=json.dumps(p), capture_output=True, text=True).stdout
    return json.loads(out)["hookSpecificOutput"]["permissionDecisionReason"] if out.strip() else None

d = tempfile.mkdtemp()
main = os.path.join(d, "sess.jsonl")
sub = lambda a: os.path.join(d, "sess", "subagents", "agent-%s.jsonl" % a)
fails = 0
def check(name, ok, got=None):
    global fails
    fails += not ok
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else "  got: %r" % got))

WA = {"browser": "mac", "url": "https://web.whatsapp.com/send?phone=1"}
# parent: no fast_list at all
write(main, [{"message": {"content": [{"type": "text", "text": "hi"}]}}])
# subagent A: its own fast_list shows WhatsApp tab 77
write(sub("a1"), [use("u1", "fast_list", {"browser": "mac"}), res("u1", [{"id": 77, "url": "https://web.whatsapp.com/"}])])
# subagent B: its own fast_list shows none, then its own fast_tab opened WhatsApp tab 88
write(sub("b2"), [use("u1", "fast_list", {"browser": "mac"}), res("u1", [{"id": 5, "url": "https://example.com/"}]),
                   use("u2", "fast_tab", WA), res("u2", {"tabId": 88, "url": "https://web.whatsapp.com/"})])

r = run("fast_nav", dict(WA, tabId=77), main, agent="a1")
check("subagent: fast_nav in the WhatsApp tab its OWN fast_list showed passes", r is None, r)
r = run("fast_nav", dict(WA, tabId=12), main, agent="a1")
check("subagent: fast_nav to WhatsApp in another tab is still blocked", r and "fast_nav tab 77" in r, r)
r = run("fast_tab", WA, main, agent="a1")
check("subagent: a second WhatsApp fast_tab is still blocked (names tab 77)", r and "id 77" in r, r)
r = run("fast_tab", WA, main, agent="b2")
check("subagent: after its own fast_tab opened one, another fast_tab is blocked (tab 88)", r and "id 88" in r, r)
r = run("fast_nav", dict(WA, tabId=88), main, agent="b2")
check("subagent: fast_nav in the tab its own fast_tab opened passes", r is None, r)
r = run("fast_tab", WA, main, agent="zz9")
check("subagent with no transcript of its own and no list anywhere: told to fast_list", r and "Run fast_list" in r, r)

# parent listed WhatsApp tab 77; a subagent that ran no fast_list inherits it
write(main, [use("p1", "fast_list", {"browser": "mac"}), res("p1", [{"id": 77, "url": "https://web.whatsapp.com/"}])])
write(sub("c3"), [{"message": {"content": [{"type": "text", "text": "task"}]}}])
r = run("fast_tab", WA, main, agent="c3")
check("subagent without its own fast_list falls back to the parent's (tab 77)", r and "id 77" in r, r)
r = run("fast_nav", dict(WA, tabId=77), main)
check("main thread: unchanged, its own list (tab 77) passes", r is None, r)
r = run("fast_tab", WA, main)
check("main thread: second WhatsApp tab blocked", r and "id 77" in r, r)
r = run("fast_tab", WA, main, agent="../../etc")
check("a junk agent_id never leaves the session folder (uses the parent's)", r and "id 77" in r, r)
r = run("fast_click_xy", {"x": 1, "y": 2}, main, agent="a1")
check("other rules unchanged: coordinate clicks blocked", r and "coordinate" in r, r)
# v3 (HO-261216-182846): money is the extension's money guard, judged by the element; the hook no longer reads it
r = run("fast_click", {"text": "Send a Wire/ACH"}, main)
check("money text is not judged here any more (the extension judges the element)", r is None, r)
r = run("fast_click", {"text": "Cancel trip"}, main)
check("cancel-a-booking text is still blocked", r and "destructive" in r and "another way" in r, r)
r = run("fast_click_xy", {"x": 1, "y": 2}, main)
check("the coordinate refusal no longer recommends fast_evaluate", r and "fast_evaluate" not in r and "stop and report" in r, r)
print("%d failed" % fails)
sys.exit(1 if fails else 0)
