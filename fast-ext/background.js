import { startRelayConnection, sendRelayEvent, stopRelay, sessionTabs, tabGuard }  from './src/relayClient.js';
import { REAP_ALARM }                             from './src/sessionTabs.js';
import { startBufferListeners }                  from './src/buffers.js';
import { dispatchAction }                         from './src/actions/index.js';
import { getTargetTabId }                         from './src/actions/tab.js';
import { installTrail }                           from './src/actions/trail.js';
import { isInjectableUrl }                        from './src/util.js';
import { reloadSelf }                             from './src/reloadSelf.js';
import { pairFromManagedPolicy, deskPairFromPage, managedPairToken } from './src/deskPair.js';

startBufferListeners();

// FastLink has ONE transport: the cloud relay (relayClient.js), an outbound WSS
// to the multi-tenant relay. Every client — claude.ai, Grok, and the per-session
// fastlink helper for Claude Code — drives this browser through it. ON when paired.

// ---------------------------------------------------------------------------
// Toolbar icon + popup state. The relay REPORTS its state here; background owns
// the icon and the `fastlinkConn` storage object: { relay } (null when the relay
// is off or unpaired).
// ---------------------------------------------------------------------------
const ICONS = {
  green:  { 16: 'icons/icon-green-16.png',  32: 'icons/icon-green-32.png',  48: 'icons/icon-green-48.png',  128: 'icons/icon-green-128.png' },
  yellow: { 16: 'icons/icon-yellow-16.png', 32: 'icons/icon-yellow-32.png', 48: 'icons/icon-yellow-48.png', 128: 'icons/icon-yellow-128.png' },
  red:    { 16: 'icons/icon-red-16.png',    32: 'icons/icon-red-32.png',    48: 'icons/icon-red-48.png',    128: 'icons/icon-red-128.png' },
};

// Latest reported relay state; null = the relay is not enabled.
const connState = { relay: null };

// Relay state changes (connect/disconnect) move the transcript gate, so recompute
// after reconciling the icon. A relay drop immediately flips the gate to inactive.
function reportRelay(payload) { connState.relay = { enabled: true, ...payload }; reconcile(); recomputeRelayActive(); }

// connecting → yellow, connected → green, disconnected/auth/off → red.
function iconColor() {
  const st = connState.relay?.state;
  return st === 'connected' ? 'green' : st === 'connecting' ? 'yellow' : 'red';
}

function buildTitle() {
  return connState.relay ? `FastLink — relay: ${connState.relay.state}` : 'FastLink — not paired';
}

// The ICON reflects CONNECTION state only; live command ACTIVITY is shown via the
// BADGE + a title suffix (see the activity section below), so the two never
// clobber each other.
function reconcile() {
  try { chrome.action.setIcon({ path: ICONS[iconColor()] }); } catch {}
  renderTitle();   // connection title + live-activity suffix, composed
  try { chrome.storage.local.set({ fastlinkConn: { relay: connState.relay } }); } catch {}
}

// ===========================================================================
// GLOBAL ACTIVITY INDICATOR
// ---------------------------------------------------------------------------
// claude.ai, Grok or a Claude Code session (all via the relay) can be driving a
// tab the user isn't looking at. The in-page overlay (src/overlay.js) only renders
// on the DRIVEN tab, so it's invisible from any other tab. This makes "is the assistant
// working / idle / stuck?" visible GLOBALLY on the toolbar (badge + title) and in
// the popup.
//
// Single chokepoint: trackedDispatch() wraps the dispatchAction the relay calls,
// so EVERY inbound command is recorded without touching src/actions/index.js. State lives in chrome.storage.session so
// a revived MV3 worker can rebuild the badge; in-flight entries from a dead worker
// are cleared on restart (their promises died with it).
// ===========================================================================
const ACTIVITY_KEY = 'fastlink.activity';   // chrome.storage.session
const NOTIFY_FLAG  = 'fastlinkNotify';      // chrome.storage.local (default off)
// Stuck thresholds are ACTION-AWARE. Normal multi-field and vision FORM fills
// legitimately run tens of seconds, so a single low threshold falsely flagged
// them "possibly stuck". Base is 30s; form/vision/long-running actions get ~50s
// grace. computeStuck(), maybeNotifyStuck() and buildActivitySummary() all look
// up the threshold per in-flight action via stuckThreshold(), never a global.
const STUCK_BASE_MS = 30000;                // default: in-flight longer than this → "stuck"
const STUCK_LONG_MS = 50000;                // form / vision / long actions get more grace
// HARD CAP, not a threshold: "stuck" is advisory (the promise may still settle),
// but past this an entry is presumed ORPHANED — its dispatchAction promise will
// never settle (hung CDP call, wedged capture, dead tab) — so tick() evicts it
// and the badge/title/panel return to idle instead of climbing forever. 3 min is
// far above any legitimate action (even LONG ones finish well under a minute).
// A late settlement after eviction is harmless: finish() only Map.deletes by id.
const STUCK_HARD_CAP_MS = 180000;
const STUCK_LONG_ACTIONS = new Set([
  'fast_fill',
]);
function stuckThreshold(action) {
  return STUCK_LONG_ACTIONS.has(action) ? STUCK_LONG_MS : STUCK_BASE_MS;
}
const TICK_MS      = 500;                   // spinner / live-title cadence
const SPINNER      = ['|', '/', '-', '\\']; // ASCII so the badge always renders
const BADGE_RUN    = '#3a66ff';             // brand indigo = working
const BADGE_STUCK  = '#e07b27';             // brand orange = possibly stuck

// ---- Relay-driving gate (transcript surfaces only) ------------------------
// The transcript pipeline (claude.ai reply reader → side panel + active-tab overlay)
// must surface ONLY while the relay is actively driving THIS browser, not when
// idle. "Relay driving active" =
//   relay socket connected  AND  (a command is in flight  OR
//                                 a command finished within RECENCY).
// The gate boolean is persisted to storage.session so the side panel can read
// it and so a revived MV3 worker can rebuild it from the last relay timestamp.
const RELAY_RECENCY_MS = 25000;             // relay "driving" lingers this long after the last command
const RELAY_GATE_KEY   = 'fastlink.relayActive';   // chrome.storage.session — transcript gate

let __actSeq = 0;
const inflight = new Map();   // id -> { action, start, tabId }
let lastDone   = null;        // { action, ok, endedAt, duration }
let stuckActive = false;
let tickTimer  = null;
let spinFrame  = 0;
let burstStart = 0;           // when inflight went 0 -> >0 (for "done" notify)
let burstCount = 0;
const notifiedStuck = new Set();
let notifyEnabled = false;

// Relay-gate state (see RELAY_GATE_KEY above).
let lastRelayTs      = 0;       // ms of the last command start/finish
let relayActiveState = false;   // current gate value (relay is driving this browser)
let relayExpiryTimer = null;    // fires when the recency window closes → recompute

function oldestEntry() {
  let o = null;
  for (const e of inflight.values()) if (!o || e.start < o.start) o = e;
  return o;
}
function computeStuck() {
  const now = Date.now();
  for (const e of inflight.values()) if (now - e.start >= stuckThreshold(e.action)) return true;
  return false;
}

// Badge = live activity, independent of the connection ICON set by reconcile().
function applyBadge() {
  try {
    if (stuckActive) {
      chrome.action.setBadgeBackgroundColor({ color: BADGE_STUCK });
      chrome.action.setBadgeText({ text: '!' });
    } else if (inflight.size > 0) {
      chrome.action.setBadgeBackgroundColor({ color: BADGE_RUN });
      chrome.action.setBadgeText({ text: SPINNER[spinFrame % SPINNER.length] });
    } else {
      chrome.action.setBadgeText({ text: '' });   // idle → clear, leave icon alone
    }
  } catch {}
}

// Title = connection text (buildTitle) + a live activity suffix, composed.
function activityTitleSuffix() {
  if (inflight.size > 0) {
    const o = oldestEntry();
    const secs = Math.round((Date.now() - o.start) / 1000);
    const more = inflight.size > 1 ? ` +${inflight.size - 1}` : '';
    return stuckActive
      ? ` — possibly stuck on ${o.action} (${secs}s)${more}`
      : ` — ▶ ${o.action} (${secs}s)${more}…`;
  }
  if (lastDone) {
    const secs = Math.round((Date.now() - lastDone.endedAt) / 1000);
    return ` — idle · last: ${lastDone.action} ${lastDone.ok ? '✓' : '✗'} ${secs}s ago`;
  }
  return '';
}
function renderTitle() {
  try { chrome.action.setTitle({ title: buildTitle() + activityTitleSuffix() }); } catch {}
}

function persistActivity() {
  try {
    chrome.storage.session.set({
      [ACTIVITY_KEY]: {
        running: [...inflight.values()].map((e) => ({ action: e.action, start: e.start, tabId: e.tabId })),
        inFlight: inflight.size,
        stuck: stuckActive,
        last: lastDone,
        ts: Date.now(),
      },
    });
  } catch {}
}

function startTicker() { if (!tickTimer) tickTimer = setInterval(tick, TICK_MS); }
function stopTicker()  { if (tickTimer) { clearInterval(tickTimer); tickTimer = null; } }

// Runs only while ≥1 command is in flight (the worker is alive anyway then, so
// this adds no artificial keepalive). Advances the spinner, recomputes stuck,
// refreshes the live elapsed in the title, and fires stuck notifications.
function tick() {
  spinFrame++;
  // Hard-cap sweep BEFORE recomputing stuck: evict orphaned entries (see
  // STUCK_HARD_CAP_MS) so they can't hold the badge/title/panel non-idle
  // forever. The most recent eviction becomes lastDone (ok:false, timedOut)
  // so the idle title still reads "last: X ✗". Teardown mirrors finish() in
  // trackedDispatch: delete inflight + notifiedStuck, recompute the relay
  // gate, onActivityChange() (badge/title/persist + stopTicker when empty),
  // maybeNotifyDone() once the map drains.
  const now = Date.now();
  let evicted = null;          // latest-started evicted entry → lastDone
  for (const [id, e] of inflight) {
    if (now - e.start >= STUCK_HARD_CAP_MS) {
      inflight.delete(id);
      notifiedStuck.delete(id);
      if (!evicted || e.start > evicted.start) evicted = e;
    }
  }
  if (evicted) {
    lastDone = { action: evicted.action, ok: false, endedAt: now, duration: now - evicted.start, timedOut: true };
    // No lastRelayTs bump (nothing finished) — recompute so the gate sees the
    // entry gone; the start-time recency window has long expired by the cap.
    recomputeRelayActive();
    onActivityChange();
    if (inflight.size === 0) { maybeNotifyDone(); return; }
  }
  const wasStuck = stuckActive;
  stuckActive = computeStuck();
  applyBadge();
  renderTitle();
  maybeNotifyStuck();
  // HEARTBEAT for the in-page overlay. While a command runs, the single merged
  // box (src/overlay.js, on the driven tab) relies on these periodic pings to know
  // the worker is still alive. If the worker dies mid-action the pings stop, and
  // the overlay's staleness watchdog neutralizes its frozen "▶ …" row instead of
  // showing it forever. A legitimately long action keeps getting pings, so the
  // watchdog never false-positives on it.
  sendDrivingHeartbeat();
  refreshActiveOverlay();   // re-push transcript+activity → its elapsed stays live + acts as a heartbeat
  if (stuckActive !== wasStuck) persistActivity();
}

// Ping the driving overlay on every tab that currently has a command in flight
// (the driven tab). Fire-and-forget; tabs without an overlay no-op (lastError
// swallowed). entry.tabId is resolved async in trackedDispatch.
function sendDrivingHeartbeat() {
  const seen = new Set();
  for (const e of inflight.values()) {
    const id = e.tabId;
    if (typeof id !== 'number' || seen.has(id)) continue;
    seen.add(id);
    try { chrome.tabs.sendMessage(id, { fastlink: 'event', phase: 'heartbeat' }, () => void chrome.runtime.lastError); } catch {}
  }
}

// Recompute the toolbar after any start/finish and persist for the popup.
function onActivityChange() {
  stuckActive = computeStuck();
  if (inflight.size > 0) startTicker(); else stopTicker();
  applyBadge();
  renderTitle();
  persistActivity();
}

// THE CHOKEPOINT. The relay is started with this wrapper instead of the bare
// dispatchAction, so every command is tracked. It calls dispatchAction
// IMMEDIATELY (zero added dispatch latency); the driven tab is the call's own
// `tabId`, else the pinned target, resolved in the background.
function trackedDispatch(action, args) {
  const id = ++__actSeq;
  const start = Date.now();
  let p;
  try { p = Promise.resolve(dispatchAction(action, args)); } catch (e) { p = Promise.reject(e); }

  const entry = { action, start, tabId: typeof args?.tabId === 'number' ? args.tabId : null };
  if (inflight.size === 0) { burstStart = start; burstCount = 0; }
  burstCount++;
  inflight.set(id, entry);
  // A command starting (re)opens the relay-driving window.
  lastRelayTs = start; recomputeRelayActive();

  // No tabId on the call: discover the pinned/driven tab without blocking the command.
  if (entry.tabId == null) {
    chrome.storage.session.get('fastlink.targetTabId').then((o) => {
      const t = o?.['fastlink.targetTabId'];
      if (typeof t === 'number' && inflight.has(id)) { entry.tabId = t; persistActivity(); }
    }).catch(() => {});
  }

  onActivityChange();

  const finish = (ok) => {
    inflight.delete(id);
    notifiedStuck.delete(id);
    lastDone = { action, ok, endedAt: Date.now(), duration: Date.now() - start };
    // A command finishing extends the relay-driving window by RECENCY.
    lastRelayTs = Date.now(); recomputeRelayActive();
    onActivityChange();
    if (inflight.size === 0) maybeNotifyDone();
  };
  return p.then(
    (env) => { finish(!(env && typeof env === 'object' && 'error' in env && env.error !== undefined)); return env; },
    (err) => { finish(false); throw err; },
  );
}

// ---- Relay-driving gate computation ---------------------------------------
// Single source of truth for "is the relay currently driving this browser?"
// Recomputed on: command start/finish, relay connection state change, the
// recency-window expiry timer, and SW startup. When the value flips it is
// persisted (storage.session) and the transcript surfaces are pushed/cleared.
function persistRelayGate() {
  try {
    chrome.storage.session.set({
      [RELAY_GATE_KEY]: { active: relayActiveState, lastRelayTs, ts: Date.now() },
    });
  } catch {}
}
// Arm a one-shot timer to re-check exactly when the recency window closes, so
// the gate flips to inactive on its own after the last relay command (no command
// needed to trigger it). The SW stays alive while in flight; after that it may
// sleep, but RECENCY (25s) < the ~30s idle kill, so this normally fires — and if
// the worker dies first, the startup recompute reads the (now-expired) timestamp.
function scheduleRelayExpiry(connected, now) {
  if (relayExpiryTimer) { clearTimeout(relayExpiryTimer); relayExpiryTimer = null; }
  if (!connected || inflight.size > 0) return;
  const remaining = (lastRelayTs + RELAY_RECENCY_MS) - now;
  if (remaining > 0) relayExpiryTimer = setTimeout(() => { relayExpiryTimer = null; recomputeRelayActive(); }, remaining + 50);
}
function recomputeRelayActive() {
  const connected = connState.relay?.state === 'connected';
  const now = Date.now();
  const recent = (now - lastRelayTs) <= RELAY_RECENCY_MS;
  const desired = !!connected && (inflight.size > 0 || recent);
  scheduleRelayExpiry(connected, now);
  if (desired !== relayActiveState) {
    relayActiveState = desired;
    persistRelayGate();
    onRelayActiveChange(desired);
  }
}

// ---- Optional desktop notifications (default OFF; toggle in the popup) -------
// Justification: the badge+title+popup are the always-on baseline. Notifications
// are the only signal that reaches a user NOT looking at the toolbar at all, which
// is the exact pain point — but they can nag, so they default off and are
// debounced (one "done" per burst, one "stuck" per command).
function notify(id, title, message) {
  if (!notifyEnabled || !chrome.notifications) return;
  try {
    chrome.notifications.create(id, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
      title,
      message,
      priority: 1,
    }, () => void chrome.runtime.lastError);
  } catch {}
}
function maybeNotifyStuck() {
  if (!notifyEnabled) return;
  const now = Date.now();
  for (const [id, e] of inflight) {
    if (now - e.start >= stuckThreshold(e.action) && !notifiedStuck.has(id)) {
      notifiedStuck.add(id);
      notify(`fastlink-stuck-${id}`, 'FastLink — your assistant may be stuck',
        `${e.action} has been running ${Math.round((now - e.start) / 1000)}s with no result.`);
    }
  }
}
function maybeNotifyDone() {
  // Only after a real burst (≥2 commands, or ≥3s of work) so a single quick
  // action doesn't ping.
  if (!notifyEnabled) return;
  const lasted = Date.now() - burstStart;
  if (burstCount >= 2 || lasted >= 3000) {
    notify('fastlink-done', 'FastLink — your assistant finished',
      lastDone ? `Last action: ${lastDone.action} ${lastDone.ok ? '✓' : '✗'}.` : 'Driving is idle.');
  }
}

// Load + watch the notification toggle.
chrome.storage.local.get(NOTIFY_FLAG).then((o) => { notifyEnabled = !!o?.[NOTIFY_FLAG]; }).catch(() => {});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[NOTIFY_FLAG]) notifyEnabled = !!changes[NOTIFY_FLAG].newValue;
});

// MV3 worker revival: any command that was in flight on the PREVIOUS worker died
// with it (its awaiting promise is gone). Clear stale in-flight, keep the last
// completed action for the idle title/popup, and rebuild the toolbar (badge
// cleared → idle). reconcile() below will repaint the title once connState loads.
chrome.storage.session.get(ACTIVITY_KEY).then((o) => {
  const a = o?.[ACTIVITY_KEY];
  if (a?.last) lastDone = a.last;
  inflight.clear();
  stuckActive = false;
  applyBadge();
  renderTitle();
  persistActivity();
}).catch(() => {});

// Relay-gate revival: restore the last relay timestamp so the recency window can
// survive a worker restart, then recompute. In-flight commands died with the
// old worker (inflight was cleared above), and the relay socket re-dials async —
// so the gate seeds inactive here and re-activates when the relay reconnects
// (reportRelay) or the next command arrives.
chrome.storage.session.get(RELAY_GATE_KEY).then((o) => {
  const g = o?.[RELAY_GATE_KEY];
  if (g && typeof g.lastRelayTs === 'number') lastRelayTs = g.lastRelayTs;
  recomputeRelayActive();
}).catch(() => { recomputeRelayActive(); });

// ---------------------------------------------------------------------------
// Relay transport + persistent event wiring.
// ---------------------------------------------------------------------------
let relay = null;               // hook object from startRelayConnection (onAlarm/wake/…)

// Start the cloud-relay transport once, from the given config. Idempotent —
// safe to call again after a fresh pairing (onboarding) to bring the relay up
// LIVE without an extension reload. No-op if not configured.
function startRelay(c) {
  if (relay) return;
  if (!(c?.deviceToken && (c.relayWssUrl || c.relayBase))) return;
  const wssUrl = c.relayWssUrl || `${String(c.relayBase).replace(/^http/, 'ws')}/ext`;
  relay = startRelayConnection(trackedDispatch, {
    wssUrl, deviceToken: c.deviceToken, onState: reportRelay,
    resolveTabId: () => getTargetTabId(),   // queue key for calls without args.tabId
  });
}

// Persistent event listeners MUST be registered synchronously at the top level
// so a fired alarm / window event can revive the service worker after MV3 kills
// it. They no-op until the async config read below starts the relay, which also
// attempts an immediate connect on start, so no wake is lost.
chrome.alarms.onAlarm.addListener((a)       => relay?.onAlarm(a));
// Tabs FastLink sessions opened (src/sessionTabs.js): popups they open, tabs the user takes over,
// closed tabs, and the once-a-minute idle sweep. Registered here so each event can revive the worker.
chrome.alarms.create(REAP_ALARM, { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((a) => { if (a?.name === REAP_ALARM) sessionTabs.reap().catch(() => {}); });
chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => { sessionTabs.tabOpened(d.sourceTabId, d.tabId).catch(() => {}); });
chrome.tabs.onActivated.addListener(({ tabId }) => { sessionTabs.tabActivated(tabId).catch(() => {}); });
chrome.tabs.onRemoved.addListener((tabId) => { sessionTabs.tabRemoved(tabId).catch(() => {}); tabGuard.tabRemoved(tabId).catch(() => {}); });
// extension pages only (tests, the options page): run the idle sweep now
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (m?.type !== 'fastlink:session-tabs' || sender?.id !== chrome.runtime.id) return false;
  (m.reap ? sessionTabs.reap(Number.isFinite(m.idleMs) ? m.idleMs : undefined) : sessionTabs.owned()).then(reply, (e) => reply({ error: String(e) }));
  return true;
});
chrome.windows.onCreated.addListener(()     => relay?.onWindowCreated());
chrome.windows.onRemoved.addListener(()     => relay?.onWindowRemoved());

// MV3 service workers are ephemeral — Chrome kills them after ~30s idle and
// revives them on events. Whenever the worker (re)starts, the relay re-arms its
// keepalive alarm and reconnects. onStartup fires on browser launch; onInstalled
// on install/update/reload. The top-level config read below also reconnects on
// every fresh evaluation.
chrome.runtime.onStartup.addListener(()   => relay?.wake());
chrome.runtime.onInstalled.addListener(() => relay?.wake());

installTrail();   // per-tab URL trail for fast_list (trail.js)

// The toolbar action now opens popup.html (manifest action.default_popup), which
// shows relay status and a "Reload extension" button. This onClicked
// listener does NOT fire while a default_popup is set; it stays only as a
// fallback in case the popup is ever removed. Reloading picks up code edits;
// content scripts in already-open
// tabs still need a tab refresh to pick up the new injection.
chrome.action.onClicked.addListener(() => reloadSelf('toolbar-click'));

// Start the relay from stored config: on when paired (deviceToken + relay URL)
// unless the user disconnected it (relayEnabled === false).
chrome.storage.local.get(['relayEnabled', 'deviceToken', 'relayWssUrl', 'relayBase']).then((c) => {
  if (c.relayEnabled !== false) startRelay(c);
  reconcile();   // write the initial state (covers the unpaired / disabled case)
});

// After any pairing wrote a new token: drop the live transport (it captured the
// old token at start) and dial again from storage. No extension reload, so the
// page that paired survives to prompt for this browser's name.
async function restartRelayLive() {
  const c = await chrome.storage.local.get(['deviceToken', 'relayWssUrl', 'relayBase', 'relayEnabled']);
  if (relay) { stopRelay(); relay = null; }
  if (c.relayEnabled !== false) startRelay(c);
  reconcile();
  return !!relay;
}

// Desk pairing (src/deskPair.js, docs/DESK-PAIRING.md §3). A box's Chrome policy
// carries pairToken: claimed on every worker start (which covers browser launch
// and install/update) and whenever the policy changes; a nonce is tried once.
pairFromManagedPolicy(restartRelayLive);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'managed' && changes.pairToken) pairFromManagedPolicy(restartRelayLive);
});
// The relay's /pair/desk page hands its token over (externally_connectable:
// relay origin only; deskPair checks the sender). Top level: it must wake the worker.
chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  const reply = deskPairFromPage(msg, sender, restartRelayLive);
  if (!reply) return false;
  reply.then(sendResponse);
  return true;
});

// ---------------------------------------------------------------------------
// Onboarding + live re-pair (no reload).
// ---------------------------------------------------------------------------
// First run: open the onboarding page on fresh install (NOT on update/reload),
// so a brand-new user lands on the one-click "Sign in & connect" flow. Gated to
// reason 'install' so reloads during development don't spawn tabs.
chrome.runtime.onInstalled.addListener((details) => {
  // The local broker transport and its install slots are gone (PIN-REDESIGN §6):
  // drop their stored settings so nothing reads a stale value.
  if (details?.reason === 'update') {
    chrome.storage.local.remove(['fastlinkMode', 'localEnabled', 'fastlinkInstallId', 'fastlinkSlotBusy']).catch(() => {});
  }
  if (details?.reason !== 'install') return;
  // A desk box (policy pairToken) pairs itself: nobody there needs the welcome page.
  managedPairToken().then((t) => {
    if (!t) chrome.tabs.create({ url: chrome.runtime.getURL('onboarding.html') }).catch(() => {});
  });
});

// The onboarding/options page pairs the relay (web-auth or manual code) and then
// messages us to bring the relay transport up LIVE — no chrome.runtime.reload(),
// so the open page survives to show the "name this browser" + "connect your AI"
// steps. Registered synchronously at top level (MV3) so it can wake a dead worker.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'fastlink:relay-paired') {
    restartRelayLive().then((relayStarted) => sendResponse({ ok: true, relayStarted }));
    return true;   // async sendResponse
  }

  // N2 kill-switch: "Stop driving" pause toggle. Sets the session flag (the
  // dispatchAction gate reads it) AND tells the relay so claude.ai gets a clear
  // "paused" signal rather than a silent local refusal.
  if (msg?.type === 'fastlink:driving-pause') {
    const paused = !!msg.paused;
    chrome.storage.session.set({ 'fastlink.drivingPaused': paused }).catch(() => {});
    try { sendRelayEvent({ event: paused ? 'driving_paused' : 'driving_resumed' }); } catch {}
    sendResponse({ ok: true, paused });
    return true;
  }

  // N2 kill-switch: "Disconnect relay" hard stop. No client can drive this
  // browser until the user reconnects.
  if (msg?.type === 'fastlink:relay-stop') {
    stopRelay();
    connState.relay = null;
    relay = null;           // allow a later reconnect to re-dial
    chrome.storage.local.set({ relayEnabled: false }).catch(() => {});
    reconcile();
    sendResponse({ ok: true });
    return true;
  }

  // Re-enable the relay after a hard disconnect. A reload re-runs
  // relayClient (clearing its `stopped` flag) and re-reads config — the clean
  // way back from stopRelay(). Acceptable here since it's an explicit user action.
  if (msg?.type === 'fastlink:relay-reconnect') {
    chrome.storage.local.set({ relayEnabled: true })
      .then(() => reloadSelf('relay-reconnect'));
    sendResponse({ ok: true });
    return true;
  }
  return false;
});

// ===========================================================================
// LIVE TRANSCRIPT PIPELINE  (additive — does NOT touch the activity tracker above)
// ---------------------------------------------------------------------------
// New feature: let the user SEE what the assistant is SAYING from any tab while
// claude.ai-web drives the browser. The relay carries only tool calls/results,
// NOT chat prose, so the transcript is READ from the claude.ai page by the
// src/claudeReply.js content script. That reader posts {type:'fastlink:transcript'}
// here; we keep the latest in chrome.storage.session and fan it out to TWO
// surfaces that share this ONE pipeline:
//   (a) the side panel (sidepanel.html/js) — subscribes to storage.onChanged.
//   (b) the active-tab floating box (src/overlay.js — the SINGLE merged panel) —
//       pushed here onto whatever tab the user is currently looking at. overlay.js
//       is manifest-injected on every tab, so we just sendMessage the transcript;
//       it folds into the same box that shows the driving rows (no 2nd overlay).
//
// We ALSO read the existing activity state (running/idle/stuck) written to
// 'fastlink.activity' by the tracker above, so both surfaces show BOTH "what
// it's saying" and "what it's doing". We only READ that key here — the tracker
// remains the sole writer, so none of the statusfix work is regressed.
// ===========================================================================
const TRANSCRIPT_KEY = 'fastlink.transcript';
const TARGET_TAB_KEY = 'fastlink.targetTabId';

let activeTabId = null;
let latestTranscript = { available: false, text: '', structured: null, toolActivity: null, permission: null, ts: 0, sourceTabId: null };
let latestActivity = null;               // mirror of 'fastlink.activity' (read-only here)
const overlayInjected = new Set();       // tabIds we've pushed a transcript to this SW lifetime (for targeted teardown)
let refreshScheduled = false;

const TVERB = {
  fast_snapshot: 'Reading page', fast_text: 'Reading text', fast_screenshot: 'Capturing screenshot',
  fast_click: 'Clicking', fast_click_xy: 'Clicking', fast_fill: 'Typing', fast_type: 'Typing', fast_select_option: 'Selecting',
  fast_nav: 'Navigating', fast_scroll: 'Scrolling',
  fast_wait: 'Waiting', fast_key_press: 'Pressing key',
  fast_tab: 'Switching tab', fast_switch: 'Switching tab',
};
function tVerb(a) { return TVERB[a] || String(a || '').replace(/^fast_/, '').replace(/_/g, ' ') || 'Working'; }

// Normalize the raw 'fastlink.activity' object into the compact summary both
// surfaces render (state + label + elapsed). Uses the SAME action-aware
// stuckThreshold() as the tracker so the two never disagree.
function buildActivitySummary() {
  const a = latestActivity;
  const running = Array.isArray(a?.running) ? a.running : [];
  if (!running.length) return { state: 'idle', last: a?.last || null };
  let oldest = running[0];
  for (const r of running) if (r.start < oldest.start) oldest = r;
  const secs = Math.round((Date.now() - oldest.start) / 1000);
  const stuck = Date.now() - oldest.start >= stuckThreshold(oldest.action);
  const more = running.length > 1 ? ` +${running.length - 1}` : '';
  return { state: stuck ? 'stuck' : 'running', label: tVerb(oldest.action) + more, secs, last: a.last || null };
}

// Push the latest transcript+activity to ONE tab's merged overlay (src/overlay.js).
// De-dup / skip rules (documented):
//   • Not injectable (chrome://, New Tab, settings, file viewers that block
//     scripting) → skip.
//   • The claude.ai SOURCE/chat tab → skip: the user is already reading the chat
//     there, a floating mirror would be redundant. (sourceTabId comes from the
//     reader's sender.tab.id.)
//   • The DRIVEN tab is NO LONGER skipped — the merged box folds the transcript in
//     alongside the driving rows, so the driven tab SHOULD receive the push.
// ---- Relay-gate fan-out for the transcript surfaces -----------------------
// Called from recomputeRelayActive() whenever the gate flips. ACTIVE → push the
// current transcript to the active tab's overlay + let the claude.ai reply reader
// resume sending. INACTIVE → tear the overlay off every tab we injected into,
// blank the stored transcript (so the side panel shows a neutral "no active
// claude.ai session" instead of a stale message), and tell readers to pause.
function onRelayActiveChange(active) {
  broadcastGateToReaders(active);
  if (active) onRelaySessionStart();
  else        clearTranscriptSurfaces();
}

// Relay session just went idle→ACTIVE (the false→true transition). Surface the
// transcript IMMEDIATELY so the user doesn't have to open it manually:
//   1. Resolve the user's current active tab and inject + push the floating
//      transcript overlay onto it right now (don't wait for a tab switch). This is
//      the GUARANTEED surface (pushOverlay still honors the injectable-URL guard +
//      de-dup rules, so chrome:// / the driven / the claude.ai source tab skip).
//   2. Best-effort ONLY: also try to auto-open the side panel (see tryOpenSidePanel).
function onRelaySessionStart() {
  chrome.tabs.query({ active: true, lastFocusedWindow: true }).then((t) => {
    const tab = t && t[0];
    if (tab && typeof tab.id === 'number') { activeTabId = tab.id; pushOverlay(tab.id); }
    else refreshActiveOverlay();
    tryOpenSidePanel(tab?.windowId);
  }).catch(() => { refreshActiveOverlay(); tryOpenSidePanel(); });
}

// Best-effort side-panel auto-open on relay-session start.
// CAVEAT: chrome.sidePanel.open() REQUIRES a user gesture. A background
// "relay session started" event is NOT a gesture, so Chrome will USUALLY REJECT
// this call — that's expected. We swallow the rejection and DO NOT retry. The
// floating overlay (above) is the reliable auto-surface; nothing depends on the
// side panel actually opening here.
function tryOpenSidePanel(windowId) {
  const open = (wid) => {
    if (typeof wid !== 'number') return;
    try {
      const r = chrome.sidePanel?.open?.({ windowId: wid });
      if (r && typeof r.catch === 'function') r.catch(() => {});   // promise reject (no gesture) — swallow
    } catch {}                                                      // sync throw — swallow
  };
  try {
    if (typeof windowId === 'number') open(windowId);
    else chrome.windows.getLastFocused().then((w) => open(w?.id)).catch(() => {});
  } catch {}
}

// Tell the active-tab overlay to remove itself ({active:false}) on every tab we
// injected into, and blank the side-panel transcript store.
function clearTranscriptSurfaces() {
  for (const tabId of overlayInjected) {
    try { chrome.tabs.sendMessage(tabId, { fastlink: 'transcript', active: false }, () => void chrome.runtime.lastError); } catch {}
  }
  // overlayInjected only holds tabs injected during THIS worker lifetime — it is
  // empty after an MV3 worker restart, so a transcript overlay injected by a
  // previous worker would be orphaned and never told to clear. Reach those too by
  // querying real tabs and sending the same teardown. The overlay self-removes on
  // {active:false}; tabs without one no-op (lastError swallowed).
  try {
    chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }).then((tabs) => {
      for (const t of tabs) {
        if (t.id == null || overlayInjected.has(t.id)) continue;
        try { chrome.tabs.sendMessage(t.id, { fastlink: 'transcript', active: false }, () => void chrome.runtime.lastError); } catch {}
      }
    }).catch(() => {});
  } catch {}
  overlayInjected.clear();
  latestTranscript = { available: false, text: '', structured: null, toolActivity: null, permission: null, ts: Date.now(), sourceTabId: latestTranscript.sourceTabId };
  chrome.storage.session.set({ [TRANSCRIPT_KEY]: latestTranscript }).catch(() => {});
}

// Broadcast the gate to any open claude.ai reply reader so it stops sending while the
// relay isn't driving (and force-refreshes a fresh turn the moment it resumes).
function broadcastGateToReaders(active) {
  chrome.tabs.query({ url: 'https://claude.ai/*' }).then((tabs) => {
    for (const t of tabs) {
      if (t.id == null) continue;
      try { chrome.tabs.sendMessage(t.id, { fastlink: 'relay-active', active }, () => void chrome.runtime.lastError); } catch {}
    }
  }).catch(() => {});
}

// claude.ai itself is the CHAT tab — the user reads the assistant's messages natively
// there, so the floating transcript overlay must never ride it. The overlay only
// rides the DRIVEN (non-claude.ai) tabs.
function isClaudeUrl(url) { return /^https?:\/\/([^/]+\.)?claude\.ai(\/|$|\?)/i.test(url || ''); }

// Tell a tab's merged overlay to drop its transcript section ({active:false}) and
// forget it, so a fresh push re-populates it later if that tab becomes a valid
// (driven) target again. overlay.js itself stays (manifest content script).
function teardownOverlay(tabId) {
  if (tabId == null) return;
  try { chrome.tabs.sendMessage(tabId, { fastlink: 'transcript', active: false }, () => void chrome.runtime.lastError); } catch {}
  overlayInjected.delete(tabId);
}

async function pushOverlay(tabId) {
  if (!relayActiveState) return;        // gate: overlay only while claude.ai-web is driving
  if (tabId == null) return;
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch { return; }
  if (!tab || !isInjectableUrl(tab.url)) return;
  // claude.ai chat tab → never mirror; if an overlay lingered (e.g. the user
  // navigated this tab back to claude.ai), tear it off.
  if (isClaudeUrl(tab.url)) { teardownOverlay(tabId); return; }
  if (/^https?:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/.test(tab.url)) return;
  if (tabId === latestTranscript.sourceTabId) return;        // de-dupe: claude.ai source tab
  // NOTE: we intentionally NO LONGER skip the driven tab. src/overlay.js (the
  // manifest-injected ISOLATED content script on every tab) is now the SINGLE
  // floating box: it shows BOTH the "Your assistant is driving this tab" rows AND the
  // transcript/permission. So the transcript push is routed to that one panel
  // (folded in) instead of injecting a second overlay host. overlay.js is already
  // present from the manifest, so we just sendMessage — no executeScript here
  // (re-injecting overlay.js would rebuild it and wipe live rows mid-action).
  overlayInjected.add(tabId);   // track for targeted {active:false} teardown
  try {
    chrome.tabs.sendMessage(
      tabId,
      { fastlink: 'transcript', transcript: latestTranscript, activity: buildActivitySummary() },
      () => void chrome.runtime.lastError,
    );
  } catch {}
}

// Coalesce bursts (a streaming answer + 500ms activity ticks) into one push.
function refreshActiveOverlay() {
  if (refreshScheduled) return;
  refreshScheduled = true;
  setTimeout(() => { refreshScheduled = false; pushOverlay(activeTabId); }, 60);
}

// Receive the read transcript; store + fan out. Separate listener so it can't
// interfere with the onboarding/kill-switch listener above (never returns true).
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // The claude.ai reply reader asks for the current gate on load so it can suppress
  // sends until the relay is actually driving. Answered synchronously.
  if (msg?.type === 'fastlink:gate-query') {
    sendResponse({ active: relayActiveState });
    return true;
  }
  if (msg?.type === 'fastlink:transcript') {
    // GATE: ignore chat text unless claude.ai-web is currently driving
    // this browser. (Readers also self-suppress, but background is authoritative.)
    if (!relayActiveState) return false;
    latestTranscript = {
      available: msg.available !== false,
      text: msg.text || '',
      // Structured segmentation of the latest turn ({ lines:[{kind,text}],
      // currentAction }) for legible rendering; raw text kept for back-compat.
      structured: msg.structured || null,
      toolActivity: msg.toolActivity || null,
      // Task D (best-effort): tool-permission prompt awareness from the claude.ai
      // DOM. { present, allowText, denyText } | null.
      permission: msg.permission && msg.permission.present ? msg.permission : null,
      ts: msg.ts || Date.now(),
      sourceTabId: sender?.tab?.id ?? latestTranscript.sourceTabId,
    };
    chrome.storage.session.set({ [TRANSCRIPT_KEY]: latestTranscript }).catch(() => {});  // → side panel
    refreshActiveOverlay();                                                               // → overlay
    return false;
  }
  // Task D (best-effort): user clicked Allow/Deny in the overlay or side panel.
  // Forward the decision into the claude.ai tab(s) so claudeReply.js clicks the
  // real button in claude.ai's permission dialog. If no real button is found there
  // it just no-ops — we never throw.
  if (msg?.type === 'fastlink:permission-respond') {
    const decision = msg.decision === 'deny' ? 'deny' : 'allow';
    chrome.tabs.query({ url: 'https://claude.ai/*' }).then((tabs) => {
      for (const t of tabs) {
        if (t.id == null) continue;
        try { chrome.tabs.sendMessage(t.id, { fastlink: 'permission-respond', decision }, () => void chrome.runtime.lastError); } catch {}
      }
    }).catch(() => {});
    return false;
  }
  if (msg?.type === 'fastlink:open-sidepanel') {
    try { chrome.sidePanel?.open?.({ tabId: sender?.tab?.id }); } catch {}
    return false;
  }
  return false;
});

// Mirror the activity key (written by the tracker above) and refresh the overlay
// when it changes, so the overlay's running/idle/stuck + elapsed stays live. The
// side panel watches this same key independently.
chrome.storage.session.get(ACTIVITY_KEY).then((o) => { latestActivity = o?.[ACTIVITY_KEY] || null; }).catch(() => {});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session' || !changes[ACTIVITY_KEY]) return;
  latestActivity = changes[ACTIVITY_KEY].newValue || null;
  refreshActiveOverlay();
});

// Track the active tab so the overlay follows the user to whatever tab they're
// LOOKING AT. Each refresh routes through pushOverlay(), which is gated on
// relayActiveState AND on the overlay's own transcriptWorthShowing() — so the
// card mounts ONLY while a relay command is genuinely running/stuck (or a
// permission prompt is up), never on an idle relay. We deliberately do NOT
// preemptively paint new/background tabs anymore: a tab gets the card only once
// it is the active tab AND the relay is actually driving (the "card on every new
// tab while idle" complaint). Background tabs being driven still show their
// tool-call ROWS via notifyOverlay (the driven/pinned tab), independent of this.
chrome.tabs.onActivated.addListener(({ tabId }) => { activeTabId = tabId; refreshActiveOverlay(); });
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // A document load wipes the injected content script — drop the guard so it
  // re-injects on the next push.
  if (changeInfo.status === 'loading') overlayInjected.delete(tabId);
  // Only refresh the user's ACTIVE tab on load — never preemptively push onto a
  // backgrounded tab.
  if (changeInfo.status === 'complete' && tab?.active) { activeTabId = tabId; refreshActiveOverlay(); }
});
chrome.tabs.onRemoved.addListener((tabId) => {
  overlayInjected.delete(tabId);
  if (tabId === activeTabId) activeTabId = null;
});
chrome.windows.onFocusChanged.addListener(() => {
  chrome.tabs.query({ active: true, lastFocusedWindow: true })
    .then((t) => { if (t && t[0]) { activeTabId = t[0].id; refreshActiveOverlay(); } })
    .catch(() => {});
});

// Resolve the initial active tab on (re)start. The toolbar click opens the POPUP
// card (action.default_popup = "popup.html" in the manifest). We force
// openPanelOnActionClick:false because `true` makes Chrome hijack the action click
// to open the side panel and IGNORE default_popup. The side panel is still reachable
// — from a control in the popup (which calls chrome.sidePanel.open directly) and
// from Chrome's own side-panel menu. setPanelBehavior is best-effort.
chrome.tabs.query({ active: true, lastFocusedWindow: true })
  .then((t) => { if (t && t[0]) activeTabId = t[0].id; refreshActiveOverlay(); })
  .catch(() => {});
try { chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false }).catch(() => {}); } catch {}

// ---------------------------------------------------------------------------
// STALE-OVERLAY REBIND on service-worker (re)start.
// ---------------------------------------------------------------------------
// When an MV3 worker is killed and revived (or the extension is reloaded), any
// overlay already injected on an open tab is ORPHANED: its message channel points
// at the dead worker, so the new worker never pushes it fresh state and it freezes
// on its last lines (e.g. "▶ Switching tab", "↻ extension reloaded —"). The new
// worker can't see those overlays either — overlayInjected resets empty on restart,
// so the normal push/teardown skips them. Actively reconcile the CURRENT tabs once
// on startup:
//   • Merged box (src/overlay.js, manifest-injected on every tab): re-inject a
//     FRESH copy on the driven/active tab. Its re-inject guard removes the orphan
//     host, so the frozen panel is replaced by a clean, live-context instance bound
//     to THIS worker. It mounts lazily on the next tool/transcript push, so
//     re-injecting when idle just clears the orphan.
//   • Transcript section: if the relay isn't driving, tear any orphan transcript
//     off every tab ({active:false} via clearTranscriptSurfaces). When the relay
//     re-activates, onRelaySessionStart() re-pushes a fresh transcript to overlay.js.
function reinjectDrivingOverlay(tabId) {
  if (typeof tabId !== 'number') return;
  chrome.tabs.get(tabId).then((tab) => {
    if (!tab || !isInjectableUrl(tab.url)) return;
    chrome.scripting.executeScript({ target: { tabId }, files: ['src/overlay.js'] }).catch(() => {});
  }).catch(() => {});
}
function rebindOverlaysOnStartup() {
  // Driving panel: the pinned/driven tab is the one that can be frozen mid-action.
  chrome.storage.session.get(TARGET_TAB_KEY)
    .then((o) => reinjectDrivingOverlay(o?.[TARGET_TAB_KEY]))
    .catch(() => {});
  // Also the user's current active tab (it may carry an orphan from before restart).
  chrome.tabs.query({ active: true, lastFocusedWindow: true })
    .then((t) => { const tab = t && t[0]; if (tab) reinjectDrivingOverlay(tab.id); })
    .catch(() => {});
  // Transcript overlay: the relay seeds INACTIVE on restart (the socket re-dials
  // async), so proactively tear any orphan transcript overlay off all tabs. If the
  // relay reconnects and resumes driving, onRelayActiveChange → onRelaySessionStart
  // re-injects a fresh one.
  if (!relayActiveState) clearTranscriptSurfaces();
}
rebindOverlaysOnStartup();
