// src/mcp.js — minimal MCP JSON-RPC over Streamable HTTP (relay-core)
//
// Hand-rolled for Workers (no Node MCP SDK). Stateless: one POST in, one JSON
// response out — no SSE session, which is all a claude.ai custom connector needs
// for request/response tool calls.
//
// `relay` is the UserRelay DO instance; dispatchTool calls relay.callExtension(...)
// for each browser primitive.
//
// SCOPE: every tool routes straight to the extension (fast_batch runs its steps
// here). Image-returning tools come back as MCP image content (no /tmp on Workers).
// Page JavaScript (fast_evaluate): inside sealed calls to a secure browser (the relay never
// reads them), and for operator accounts (users.allow_evaluate) on a browser running the
// operator build (hello evaluate:"on"). Never for service tokens.
//
// See SPEC.md §3e, §7.

import { handoffCreate, handoffWait, handoffCancel } from './handoff.js';
import { TOOLS, EVALUATE_TOOL } from '../tools.js';
import { runBatch } from './batch.js';
import { resolveTraceSession, startTraceSession, recordTiming, traceClient } from './timing.js';
import { sanitizeDeviceName, getUserEmail, insertFeedback } from './db.js';
import { SEALED_ACTION } from './userRelay.js';
import { watchCreate, watchRead, watchStop } from './watch.js';

// Guidance the client sees in the initialize result — steers it toward the FAST
// tools instead of its default "screenshot + read it myself" instinct.
const INSTRUCTIONS = [
  'FastLink drives the user\'s own Chrome browsers through the FastLink relay. Each paired browser has a NAME. With only one browser online, tools use it; with several online, pass `browser:"<name>"` (fast_status lists the browsers and which are online). A named browser that is offline is an error, never a silent switch to another one.',
  '',
  'FastLink drives the user\'s real Chrome tab. Use it efficiently:',
  '- READ a page with fast_snapshot — a fast, structured index of the DOM (readable text + clickable elements with coords). Do NOT take a screenshot to read content.',
  '- CROSS-ORIGIN FRAMES (embedded checkout/card forms, portal blades) are ordinary DOM targets: fast_snapshot lists their items under `frames`, and fast_click / fast_fill / fast_select_option act inside them directly. If a frame is still loading, snapshot again once it has rendered. Never use a screenshot to read ordinary page content — fast_snapshot does that.',
  '- CHAIN a known multi-step sequence in ONE call with fast_batch (e.g. navigate → fill → click → wait) to cut round-trips.',
  '- There is no page-JavaScript tool (no fast_evaluate, also not as a fast_batch step): read with fast_snapshot / fast_text, act with the DOM tools.',
  '- A captcha or "are you human" check: never solve it. Call fast_handoff, send the user the link it returns, then fast_handoff_wait until done.',
  '- Fill multi-field forms with ONE fast_fill {fields:{label:value}} (or one fast_batch), never field-by-field.',
  '- Action results (fast_click / fast_fill / fast_wait) already include a snapshot — chain off THAT; do not issue a separate fast_snapshot right after.',
  '- Do NOT add artificial waits/sleeps — tabs load fast. Use fast_wait only when there is a real async signal (new view text, network idle), not as a reflex after every action.',
  '',
  'WHICH TOOL WHEN (rule of thumb: snapshot to read → DOM tools to act → vision only when the element is not in the DOM or the page is too heavy → batch when the path is known):',
  '- DEFAULT TO DOM TOOLS for normal HTML pages (the vast majority). Read with fast_snapshot; act with fast_click / fast_fill / fast_select_option. They are the fastest and most precise — TRY DOM FIRST.',
  '- USE the screenshot → fast_click_xy / fast_type path ONLY as a last resort, when DOM tools cannot reach the target at all: canvas/WebGL, image-only UIs, or a frame a snapshot\'s frameNotice names as unreadable. Coordinates you estimate from an image are often off, so prefer any DOM route first.',
  '- USE fast_batch when you already KNOW the full step sequence (navigate → fill → click → wait) to cut round-trips. DON\'T batch when you must SEE a step\'s result before deciding the next (exploratory/branching flows) — run those one at a time.',
].join('\n');

// ---- JSON-RPC plumbing ----------------------------------------------------

const json = (body, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  });

const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcErr = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

export async function handleMcpRequest(request, relay) {
  // Streamable HTTP: claude.ai may open a GET for a server→client SSE stream. We
  // are request/response only, so decline GET/other methods cleanly.
  if (request.method !== 'POST') {
    return new Response('method not allowed', { status: 405, headers: { allow: 'POST' } });
  }

  let rpc;
  try {
    rpc = await request.json();
  } catch {
    return json(rpcErr(null, -32700, 'parse error'));
  }

  // Timing trace (src/timing.js): one session per MCP connection. `initialize`
  // opens it (and captures who is driving); tools/call rows are appended to it.
  // sessionId stays `undefined` until a method actually needs it, so ping /
  // tools/list POSTs cost nothing. `minted` carries a new id into the response header.
  const trace = { request, sessionId: undefined, minted: null };

  // Batch support (claude.ai rarely batches, but the spec allows it).
  if (Array.isArray(rpc)) {
    const out = [];
    for (const one of rpc) {
      const r = await handleOne(one, relay, trace);
      if (r) out.push(r); // notifications produce no response
    }
    return out.length ? json(out, 200, traceHeaders(trace)) : new Response(null, { status: 202 });
  }

  const r = await handleOne(rpc, relay, trace);
  // A notification (no id) gets no body — just acknowledge.
  return r ? json(r, 200, traceHeaders(trace)) : new Response(null, { status: 202 });
}

// Hand the freshly-minted session id back on the initialize response. A client
// that echoes Mcp-Session-Id (Streamable HTTP) keeps the SAME trace across an
// access-token refresh; one that doesn't is still tracked by its token.
export const SESSION_END_METHOD = 'notifications/fastlink/session_end';

const traceHeaders = (trace) => (trace.minted ? { 'mcp-session-id': trace.minted } : {});

async function handleOne(rpc, relay, trace) {
  const { id, method, params } = rpc || {};

  // A client ending its session (the helper sends this on exit): the tabs it opened close in every
  // browser of this account (fast-ext sessionTabs.js). Only the session the request itself belongs to.
  if (method === SESSION_END_METHOD) {
    // by its own Mcp-Session-Id only: never the per-token fallback, which may name a sibling helper's session
    const sid = trace.request.headers.get('mcp-session-id') ? await resolveTraceSession(relay, trace.request) : null;
    if (sid && sid === trace.request.headers.get('mcp-session-id')) relay.endSession(sid);
    return null;
  }
  // Notifications (e.g. notifications/initialized) carry no id and want no reply.
  if (typeof method === 'string' && method.startsWith('notifications/')) return null;

  switch (method) {
    case 'initialize':
      // Every initialize opens a FRESH trace session, stamped with the client's
      // self-reported identity (clientInfo.name/version) so a run is attributable
      // to claude / grok / gpt after the fact.
      trace.sessionId = await startTraceSession(relay, trace.request, params?.clientInfo);
      trace.minted = trace.sessionId;
      return ok(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'fastlink-relay', version: '1.0.0' },
        instructions: INSTRUCTIONS,
      });
    case 'tools/list':
      // fast_fetch exists only for service tokens that have fetch origins.
      {
        let tools = fetchScope(trace) ? TOOLS : TOOLS.filter((t) => t.name !== 'fast_fetch');
        const allow = toolScope(trace);
        if (allow) tools = tools.filter((t) => allow.includes(t.name));
        // fast_evaluate only for an operator account (never a scoped service token).
        const evalOn = !browserScope(trace) && !allow && (await relay.evalPolicy()).allowEvaluate;
        return ok(id, { tools: evalOn ? [...tools, EVALUATE_TOOL] : tools });
      }
    case 'tools/call': {
      // Bind to this connection's session — the one `initialize` just opened, the
      // one an earlier POST opened (looked up by Mcp-Session-Id or bearer token),
      // or a fresh one for a client that calls tools without initializing.
      if (trace.sessionId === undefined) {
        trace.sessionId = (await resolveTraceSession(relay, trace.request))
          ?? (await startTraceSession(relay, trace.request, null));
      }
      const startTs = Date.now();
      try {
        // WHICH BROWSER this call drives comes from the call itself (`browser`, else
        // the one online browser, else the caller's `lastBrowser` hint) and is
        // resolved once in dispatchTool — nothing about it is stored on the DO.
        // The browser that served the call rides back in _meta so the helper can
        // remember it as this session's last-used browser.
        const result = await dispatchTool(params || {}, relay, trace);
        if (result && trace.routed) result._meta = { ...(result._meta || {}), 'fastlink/browser': trace.routed };
        return ok(id, result);
      } finally {
        recordTiming(relay, trace.sessionId, params?.name || 'unknown', startTs, Date.now());
      }
    }
    case 'ping':
      return ok(id, {});
    default:
      // Unknown method with no id = unknown notification → silently drop.
      if (id === undefined || id === null) return null;
      return rpcErr(id, -32601, 'method not found');
  }
}

// ---- tool dispatch --------------------------------------------------------

// MCP result helpers. A tool ERROR is a normal result with isError:true (per the
// MCP spec), NOT a JSON-RPC error — so the model sees the message and can react.
const textResult = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }] });
const errorResult = (message) => ({ content: [{ type: 'text', text: `Error: ${message}` }], isError: true });

// Raw tools that return a screenshot dataURL. On Workers there's no /tmp to save
// to, so we hand the image back as proper MCP image content instead.
const IMAGE_TOOLS = new Set(['fast_screenshot']);
const KNOWN_TOOLS = new Set(TOOLS.map((t) => t.name));

// fast_profile on the relay (connector clients: claude.ai, Grok, a CLI using the URL
// connector). There is nothing to pin server-side, so check the name and say how to
// use it: name the browser on each call. Never an error about routing.
async function profileOnRelay(relay, args, browser) {
  const want = String(args?.install ?? args?.browser ?? browser ?? '').trim().toLowerCase();
  const devices = await relay.deviceList();
  const browsers = devices.map((d) => ({ name: d.name, connected: d.connected }));
  const online = devices.filter((d) => d.connected).map((d) => d.name);
  const how = 'This connector can\'t pin a browser: the relay keeps no per-chat state. Pass `browser` on each call instead. (In Claude Code, the FastLink helper\'s fast_profile pins a browser for the session.)';
  if (!want || want === 'auto') {
    return { pinned: null, pinSupported: false, browsers, hint: `${how} With no browser named, calls use the only online browser, else they error with the online list. Online now: ${online.join(', ') || '(none)'}.` };
  }
  const dev = devices.find((d) => d.name === want);
  if (!dev) return { error: `No browser named "${want}". Browsers: ${browsers.map((b) => b.name).join(', ') || '(none paired)'}.`, pinned: null, pinSupported: false, browsers };
  return {
    pinned: null,
    pinSupported: false,
    browser: dev.name,
    connected: dev.connected,
    browsers,
    hint: `${how} Use browser:"${dev.name}" on your next calls${dev.connected ? '' : ` (it is offline right now; online: ${online.join(', ') || 'none'})`}.`,
  };
}

// Captcha frames in a snapshot (by frame origin/title, or named in the frames note).
const CAPTCHA_RE = /recaptcha|hcaptcha|challenges\.cloudflare\.com|cloudflare security challenge|arkoselabs|funcaptcha|captcha|akamai challenge|_sec\/cp_challenge/i;
// A same-origin challenge frame (Akamai Bot Manager, fb#46) is named by its check, not its origin.
const HUMAN_RE = /i['’]?m not a robot|verify (that )?you('| a)re (a )?human/i;
const CAPTCHA_HINT = 'A captcha / human check is on this page. Do not solve it: call fast_handoff (same tabId), send the user the link, then fast_handoff_wait.';
function hasCaptcha(snap) {
  const frames = Array.isArray(snap.frames) ? snap.frames : [];
  return frames.some((f) => CAPTCHA_RE.test(`${f.frame || ''} ${f.title || ''} ${f.url || ''}`)
    || (Array.isArray(f.items) && f.items.some((it) => HUMAN_RE.test(`${it?.text || ''} ${it?.label || ''}`)))) || CAPTCHA_RE.test(JSON.stringify([snap.frameNotice || '', snap.opaqueFrames || []]));
}

// Mutating actions blocked when a site is in read-only consent mode (SAFETY §7).
const MUTATING_TOOLS = new Set([
  'fast_click', 'fast_click_xy', 'fast_fill', 'fast_type',
  'fast_key_press', 'fast_nav',
  'fast_select_option', 'fast_scroll', 'fast_tab', 'fast_close', 'fast_handoff', 'fast_evaluate', 'fast_upload',
]);

// Diagnostic/orchestration tools that may NOT appear as a batch/macro step.
// fast_upload carries file contents (up to 10 MB): one call of its own, never a batch step.
// Watches live past the call (an event stream, src/watch.js): never batch steps either.
const DIAGNOSTIC_ONLY = new Set(['fast_status', 'fast_feedback', 'fast_batch', 'fast_handoff', 'fast_handoff_wait', 'fast_handoff_cancel', 'fast_update', 'fast_fetch', 'fast_evaluate', 'fast_upload', 'fast_watch', 'fast_capture', 'fast_watch_read', 'fast_watch_stop']);

// Relay-native tools that never touch a page → exempt from the per-origin consent
// gate. (fast_batch's STEPS are gated individually inside runBatch.)
const CONSENT_EXEMPT = new Set(['fast_status', 'fast_feedback', 'fast_batch', 'fast_update']);

// N2 kill-switch: tools still allowed while the user has PAUSED driving — only the
// relay-meta ones that never touch a page. Everything else (incl. fast_batch and
// all browser actions) is refused until the user resumes.
const PAUSE_EXEMPT = new Set(['fast_status', 'fast_feedback']);

// Browser-level tools that address tabs themselves: a fast_batch `tabId` is not
// pushed into these steps.
const TAB_LEVEL = new Set(['fast_list', 'fast_tab', 'fast_switch', 'fast_close']);

// The tab a call's gates must judge: its own tabId for page tools; tab-level
// tools (open/switch/close/list) are judged on the browser's target tab.
function gateTab(name, args) {
  return !TAB_LEVEL.has(name) && typeof args?.tabId === 'number' ? args.tabId : null;
}

// The args a batch step actually runs with: a batch-level tabId fills page steps
// that name no tab. Used by BOTH the step's gate and its call, so the tab that is
// checked is the tab that is driven (security review 11-06).
function stepArgs(name, args, batchTabId) {
  const a = { ...(args || {}) };
  if (batchTabId != null && !TAB_LEVEL.has(name) && a.tabId == null) a.tabId = batchTabId;
  return a;
}

// tabId must be a number when present; anything else is refused, never guessed.
function badTabId(args) {
  return args && args.tabId != null && typeof args.tabId !== 'number'
    ? { error: `tabId must be a number (a tab id from fast_list); got ${JSON.stringify(args.tabId)}.` }
    : null;
}

// Page-touching writes carry the origin the gates approved; the extension checks
// the tab is still on it at execution time (closes the gate→act race).
function withExpectOrigin(relay, name, args, target) {
  if (!MUTATING_TOOLS.has(name) || TAB_LEVEL.has(name)) return args;
  const origin = relay.cachedOrigin(target, gateTab(name, args));
  return origin ? { ...args, expectOrigin: origin } : args;
}

const FEEDBACK_MAX = 4000;
const FEEDBACK_KINDS = new Set(['bug', 'idea', 'other']);

// Per-origin consent gate (M4 / SIGNUP-SPEC §4.2). Returns null to PROCEED, or a
// plain blocking payload object to short-circuit (dispatchTool wraps it in
// textResult; runBatch folds it into the step result). Decision per origin:
//   allow    → proceed (reads + writes)
//   block    → refuse ALL tools for this origin
//   readonly → refuse MUTATING_TOOLS (reads pass)
//   prompt   → undecided origin under the multi-user default: reads pass, a write
//              returns the consent_required affordance so the human can approve.
// `tabId` = the tab the call will act on (null = the browser's target tab): the
// gate reads THAT tab's origin, never another tab's (security review 11-06).
async function consentVerdict(relay, name, target, tabId = null) {
  if (CONSENT_EXEMPT.has(name)) return null;

  const def = relay.consentDefault();
  const mutating = MUTATING_TOOLS.has(name);
  // The stamped origin of that exact tab. With none yet, only pay for a probe of
  // that tab when the default actually gates (prompt/readonly); under the
  // allow-default an unvisited tab has nothing to check.
  let origin = relay.cachedOrigin(target, tabId);
  if (!origin && def !== 'allow') origin = await relay.currentOrigin(target, tabId);
  if (!origin) {
    // Unknown site: reads (and the allow-default) run; a write under a gating
    // default fails closed rather than acting on a site nobody approved.
    if (def === 'allow' || !mutating) return null;
    return { error: `Couldn't tell which site this tab is on, so "${name}" was not run. Read the page first, then retry.`, consentUnknown: true };
  }

  const mode = await relay.consentFor(origin); // 'allow'|'readonly'|'block'|'prompt'

  if (mode === 'allow') return null;
  if (mode === 'block') {
    return {
      error: `"${name}" is blocked: you've set ${origin} to "block" for your account. Change it in the FastLink extension popup.`,
      consentBlocked: true,
      origin,
    };
  }
  if (mode === 'readonly') {
    if (!mutating) return null;
    return {
      error: `"${name}" is blocked: ${origin} is in read-only mode for your account. Approve write access for this site in the FastLink extension popup.`,
      readonlyBlocked: true,
      origin,
    };
  }
  // mode === 'prompt' (undecided origin, multi-user default): reads pass; a write
  // surfaces the first-touch approval prompt and is NOT executed this turn.
  if (!mutating) return null;
  const modesOffered = ['allow', 'readonly'];
  const message = `FastLink needs your approval to act on ${origin}. Approve it in the extension popup (Allow / Read-only).`;
  // Also push an out-of-band frame so the extension popup can surface the Allow /
  // Read-only / Block control proactively (relayClient.js consent_required handler).
  relay.notifyExtension({ type: 'consent_required', origin, modesOffered, message }, target);
  return { consentRequired: true, origin, modesOffered, message };
}

// A sealed call for a locked secure browser (fast-ext/secure-only/). The relay can't read
// it, so none of the per-tool gates apply: it only checks who sends it (a paired machine
// helper, never a claude.ai/Grok connector) and that the target is a secure browser
// (userRelay.callExtension), then forwards the ciphertext and logs metadata only.
// X-Fastlink-Caller is set by the worker for every request (src/index.js), never by the client.
async function sealedCall(relay, args, browser, lastBrowser, trace) {
  if (trace.request.headers.get('X-Fastlink-Caller') !== 'agent') {
    return { error: 'Sealed calls are accepted only from a paired FastLink helper (machine pairing), not from a connector.' };
  }
  const target = await relay.resolveTarget(browser, lastBrowser);
  if (target.error) return target;
  trace.routed = target.name;
  const frame = { v: args.v, keyId: args.keyId, nonce: args.nonce, ct: args.ct };
  const payload = await relay.callExtension(SEALED_ACTION, frame, undefined, target);
  relay.audit(SEALED_ACTION, frame, !(payload && typeof payload === 'object' && 'error' in payload), target);
  return payload;
}

// Browsers a scoped service token may drive (set only by the worker, src/index.js), else null.
function browserScope(trace) {
  const h = trace?.request?.headers?.get('X-Fastlink-Browsers');
  if (!h) return null;
  try { const a = JSON.parse(h); return Array.isArray(a) ? a.map((x) => String(x).toLowerCase()) : []; } catch { return []; }
}
// Tools this caller may list and call (set only by the worker, agents.tools), else null.
function toolScope(trace) {
  const h = trace?.request?.headers?.get('X-Fastlink-Tools');
  if (!h) return null;
  try { const a = JSON.parse(h); return Array.isArray(a) ? a.map(String) : []; } catch { return []; }
}
const SHEET_TOOLS = new Set(['fast_snapshot', 'fast_screenshot', 'fast_click', 'fast_click_xy']);
// Sheet hosts a service token may reach: pay.google.com when its fetch origins include Dunkin.
function sheetHostsFor(trace) {
  const f = fetchScope(trace) || [];
  return f.some((r) => /(^|\.)dunkindonuts\.com$/.test(new URL(r.origin || 'http://x').hostname)) ? ['pay.google.com', 'payments.google.com'] : [];
}
// Page origins this caller may act on (set only by the worker, agents.origins), else null.
function originScope(trace) {
  const h = trace?.request?.headers?.get('X-Fastlink-Origins');
  if (!h) return null;
  try { const a = JSON.parse(h); return Array.isArray(a) ? a.map(String) : []; } catch { return []; }
}
// A token held to some origins: the tab it acts on must be on one, and a URL it loads too.
// fast_list only lists; watch read/stop answer from the relay. Mutating calls are also pinned to
// the checked origin (expectOrigin), so the extension refuses if the tab moved in between.
const ORIGIN_FREE = new Set(['fast_list', 'fast_watch_read', 'fast_watch_stop', 'fast_status', 'fast_feedback']);
async function originGate(relay, name, args, target, allowed) {
  if (ORIGIN_FREE.has(name)) return null;
  const urlOrigin = (u) => { try { return new URL(String(u)).origin; } catch { return ''; } };
  if (name === 'fast_nav' || name === 'fast_tab') {
    const o = urlOrigin(args.url);
    if (!allowed.includes(o)) return { error: `This token may load only ${allowed.join(', ')} (got ${o || 'no URL'}).`, originBlocked: true };
    if (name === 'fast_tab') return null;
  }
  // fast_switch only moves focus (no read, no write): by tabId, to any tab, so a sender can bring
  // its tab to the front for real input and then put the user's tab back.
  if (name === 'fast_switch') {
    if (typeof args.tabId !== 'number' || args.match != null) return { error: 'An origin-limited token switches tabs by tabId only (from fast_list).', originBlocked: true };
    return null;
  }
  if (name === 'fast_batch' || name === 'fast_close') return { error: `${name} is not available to an origin-limited token.`, originBlocked: true };
  if (typeof args.tabId !== 'number') return { error: 'An origin-limited token must pass tabId (a tab on an allowed origin, from fast_list).', originBlocked: true };
  // read fresh (not the cache): a tab may have moved since the last call
  const o = await relay.activeOrigin(target, args.tabId);
  if (!allowed.includes(o)) return { error: `Tab ${args.tabId} is on ${o || 'an unknown page'}, not ${allowed.join(', ')}.`, originBlocked: true };
  relay.origins.set(`${target.deviceToken}#${args.tabId}`, o);   // the expectOrigin pin below uses this fresh read
  return null;
}
// Origins where this caller may use fast_fetch (set only by the worker), else null.
function fetchScope(trace) {
  const h = trace?.request?.headers?.get('X-Fastlink-Fetch-Origins');
  if (!h) return null;
  try {
    const a = JSON.parse(h);
    if (!Array.isArray(a) || !a.length) return null;
    // "https://site" = every browser and method; {origin, browsers:{name:[METHODS]}} = only those.
    // pages: [page origins] a fetch to `origin` may run from (credentials included); default: origin itself.
    return a.map((r) => (typeof r === 'string' ? { origin: r } : {
      origin: String(r?.origin || ''), browsers: r?.browsers || null,
      ...(Array.isArray(r?.pages) && r.pages.length ? { pages: r.pages.map(String) } : {}),
    }));
  } catch { return null; }
}
const FETCH_METHODS = new Set(['GET', 'POST', 'DELETE', 'HEAD']);
const BODY_METHODS = new Set(['POST', 'DELETE']);
const FETCH_BODY_MAX = 64 * 1024;
// fast_fetch args → the exact request the browser will send, or {error}. Same origin as the
// allowed list only, a fixed set of methods, string headers minus the ones a page can't set anyway.
function checkFetch(args, rules, browser) {
  let u;
  try { u = new URL(String(args.url || '')); } catch { return { error: 'fast_fetch: url must be an absolute https URL.' }; }
  // blob:https://site/<id> = an object URL the page itself made (e.g. a Messages picture); its origin is the page's
  const isBlob = u.protocol === 'blob:';
  if (isBlob && String(args.method || 'GET').toUpperCase() !== 'GET') return { error: 'fast_fetch: a blob: URL takes GET only.' };
  if (u.protocol !== 'https:' && !(isBlob && u.origin.startsWith('https://'))) return { error: 'fast_fetch: url must be https (or a blob: URL of an https page).' };
  const rule = rules.find((r) => r.origin === u.origin);
  if (!rule) return { error: `fast_fetch: ${u.origin} is not allowed for this token (allowed: ${rules.map((r) => r.origin).join(', ')}).` };
  if (typeof args.tabId !== 'number') return { error: 'fast_fetch: tabId is required (a tab this service opened on that site).' };
  const method = String(args.method || 'GET').toUpperCase();
  if (!FETCH_METHODS.has(method)) return { error: `fast_fetch: method must be one of ${[...FETCH_METHODS].join(', ')}.` };
  if (rule.browsers) {
    const allowed = (rule.browsers[browser] || []).map((m) => String(m).toUpperCase());
    if (!allowed.includes(method)) return { error: `fast_fetch: ${method} to ${u.origin} is not allowed on browser "${browser}" (allowed there: ${allowed.join(', ') || 'nothing'}).` };
  }
  const headers = {};
  for (const [k, v] of Object.entries(args.headers && typeof args.headers === 'object' ? args.headers : {})) {
    if (typeof v !== 'string' || /^(cookie|host|origin|referer|content-length)$/i.test(k)) continue;
    headers[k] = v;
  }
  const body = args.body == null ? undefined : String(args.body);
  if (body && body.length > FETCH_BODY_MAX) return { error: `fast_fetch: body is over ${FETCH_BODY_MAX} characters.` };
  if (body && !BODY_METHODS.has(method)) return { error: 'fast_fetch: a body needs method POST or DELETE.' };
  // The tab must be on one of these when the fetch runs (the extension checks): the target origin
  // itself unless the rule names other page origins (e.g. www.target.com -> carts.target.com).
  const pageOrigins = rule.pages || [u.origin];
  return { args: { tabId: args.tabId, url: u.href, method, headers, ...(body !== undefined ? { body } : {}), pageOrigins } };
}

// fast_upload: the files a call carries, checked before anything is sent to the browser.
// 10 MB in all keeps the base64 frame under the 16 MB socket cap.
export const UPLOAD_MAX_FILES = 10;
export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

// A file's MIME type from its first bytes, else its name; null when neither says. Sites check
// File.type against their accept list (WhatsApp Web: "N files you tried adding are not
// supported" for an MP4 typed application/octet-stream or by a wrong caller-given type, fb#47),
// so the bytes win over whatever the caller sent.
const EXT_TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif',
  bmp: 'image/bmp', svg: 'image/svg+xml', avif: 'image/avif', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  '3gp': 'video/3gpp', mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', pdf: 'application/pdf',
  txt: 'text/plain', csv: 'text/csv', json: 'application/json', zip: 'application/zip',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
export function sniffType(name, b64) {
  let b = [];
  try { b = [...atob(String(b64).slice(0, 24))].map((c) => c.charCodeAt(0)); } catch { b = []; }
  const at = (o, str) => [...str].every((ch, k) => b[o + k] === ch.charCodeAt(0));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (at(0, '\x89PNG')) return 'image/png';
  if (at(0, 'GIF8')) return 'image/gif';
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
  if (at(0, 'RIFF') && at(8, 'WAVE')) return 'audio/wav';
  if (at(0, '%PDF')) return 'application/pdf';
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  if (at(4, 'ftyp')) {
    const brand = String.fromCharCode(...b.slice(8, 12));
    if (/^(heic|heix|heim|heis|hevc|hevx)$/.test(brand)) return 'image/heic';
    if (brand === 'mif1' || brand === 'msf1') return /\.avif$/i.test(name) ? 'image/avif' : 'image/heif';
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand === 'qt  ') return 'video/quicktime';
    if (brand.startsWith('3gp') || brand.startsWith('3g2')) return 'video/3gpp';
    if (brand === 'M4A ' || brand === 'M4B ') return 'audio/mp4';
    return 'video/mp4';
  }
  const ext = (String(name).match(/\.([a-z0-9]+)$/i) || [])[1];
  return (ext && EXT_TYPES[ext.toLowerCase()]) || null;
}

export function checkUpload(args) {
  const files = args?.files;
  if (!Array.isArray(files) || !files.length) return { error: 'fast_upload needs `files`: [{name, type, data (base64)}].' };
  if (files.length > UPLOAD_MAX_FILES) return { error: `fast_upload takes at most ${UPLOAD_MAX_FILES} files per call (got ${files.length}).` };
  let total = 0;
  const out = [];
  for (const f of files) {
    const name = typeof f?.name === 'string' ? f.name.trim() : '';
    if (!name || name.length > 255 || /[\\/\u0000]/.test(name)) return { error: `fast_upload: bad file name ${JSON.stringify(f?.name ?? null)} (a plain name like "flyer.jpg").` };
    const data = typeof f.data === 'string' ? f.data.replace(/\s+/g, '') : '';
    if (!data || data.length % 4 !== 0 || !B64_RE.test(data)) return { error: `fast_upload: ${name} has no base64 \`data\`.` };
    total += data.length / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
    if (total > UPLOAD_MAX_BYTES) return { error: `fast_upload carries at most ${UPLOAD_MAX_BYTES / 1024 / 1024} MB per call.` };
    const given = typeof f.type === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(f.type) ? f.type.toLowerCase() : null;
    const type = sniffType(name, data) || (given !== 'application/octet-stream' && given) || 'application/octet-stream';
    out.push({ name, type, data });
  }
  return { args: { ...args, files: out } };
}

const NO_BROWSER_TOOLS = new Set(['fast_status', 'fast_feedback', 'fast_profile', 'fast_handoff_wait', 'fast_handoff_cancel', 'fast_watch_read', 'fast_watch_stop']);

async function dispatchTool(params, relay, trace) {
  const name = params?.name;
  // `browser` / `lastBrowser` are routing-only: consumed here, never forwarded.
  let { browser, lastBrowser, ...args } = params?.arguments || {};
  if (!name) return errorResult('missing tool name');
  const allowTools = toolScope(trace);
  if (allowTools && !allowTools.includes(name)) {
    return textResult({ error: `This token may call only: ${allowTools.join(', ') || '(nothing)'}.`, toolNotAllowed: true });
  }
  const scope = browserScope(trace);
  if (scope) {
    if (name === SEALED_ACTION) return textResult({ error: 'This service token cannot send sealed calls.', scoped: scope });
    if (name === 'fast_evaluate') return textResult({ error: 'fast_evaluate is not available to service tokens.', scoped: scope });
    if (!NO_BROWSER_TOOLS.has(name)) {
      const want = browser ?? (scope.length === 1 ? scope[0] : null);
      if (!want || !scope.includes(String(want).toLowerCase())) {
        return textResult({ error: `This token may drive only: ${scope.join(', ') || '(none)'}. Pass browser with one of those names.`, scoped: scope });
      }
      browser = want; lastBrowser = null;
    }
  }

  // N2 kill-switch (SAFETY): if the user paused driving from the extension popup,
  // refuse every browser-touching tool until they resume. Human-only — there is no
  // tool to un-pause, so prompt-injection can't override it.
  if (!PAUSE_EXEMPT.has(name) && (await relay.isDrivingPaused())) {
    return textResult({
      error: 'Driving is paused by the user. Resume it from the FastLink extension popup to continue.',
      drivingPaused: true,
    });
  }

  // fast_profile is not a relay tool: pins live in the client (the Claude Code helper
  // answers it locally) and the relay keeps no per-chat state. A connector that still
  // calls it (a tool list cached from before 11-06) gets a clear answer, not a routing error.
  if (name === 'fast_profile') return textResult(await profileOnRelay(relay, args, browser));
  // Only the relay's own tools are forwarded; anything else is refused by name.
  if (name === SEALED_ACTION) return textResult(await sealedCall(relay, args, browser, lastBrowser, trace));
  if (!KNOWN_TOOLS.has(name) && name !== 'fast_evaluate') return textResult({ error: `Unknown FastLink tool "${name}". Tools: ${[...KNOWN_TOOLS].join(', ')}.`, unknownTool: true });

  // Relay-native tools that answer without needing a live browser.
  if (name === 'fast_status') {
    const st = await relayStatus(relay, scope ? (browser ?? scope[0]) : browser, lastBrowser);
    if (scope) st.browsers = st.browsers.filter((b) => scope.includes(b.name));
    return textResult(st);
  }
  if (name === 'fast_feedback') return textResult(await handleFeedback(relay, args, browser, lastBrowser, trace));
  if (name === 'fast_handoff_wait') return textResult(await handoffWait(relay, args, scope));
  if (name === 'fast_handoff_cancel') return textResult(await handoffCancel(relay, args, scope));
  if (name === 'fast_watch_read') return textResult(await watchRead(relay, args, scope));
  if (name === 'fast_watch_stop') {
    const r = await watchStop(relay, args, scope);
    relay.audit(name, args, !r.error, null);
    return textResult(r);
  }

  // WHICH BROWSER: the named one, else the only one online, else the caller's
  // lastBrowser hint — resolved once and threaded through every sub-step below.
  // Anything else is a hard error naming the online browsers.
  const target = await relay.resolveTarget(browser, lastBrowser);
  if (target.error) return textResult(target);
  trace.routed = target.name;
  // every frame of this call (batch steps, nav settles too) names its session: the extension
  // closes the tabs a session opened once it ends (sessionTabs.js)
  if (trace.sessionId) target.owner = trace.sessionId;
  {
    const bad = badTabId(args);
    if (bad) return textResult(bad);
  }

  // Per-origin consent gate (M4) — applies to every page-touching tool. Batch steps
  // are gated in runBatch.
  {
    const verdict = await consentVerdict(relay, name, target, gateTab(name, args));
    if (verdict) return textResult(verdict);
  }

  // Pages that are not tabs (the Google Pay sheet), by targetId: read and click only. A service
  // token reaches only pay.google.com sheets, and only when it has Dunkin origins.
  // Fail closed: any restricted token (browsers, tools, origins or fetch origins) is held to the
  // Dunkin rule; only an unrestricted caller (the owner's own helper / connector) is not.
  const restricted = !!(scope || toolScope(trace) || originScope(trace) || fetchScope(trace));
  const sheetHosts = restricted ? (originScope(trace) ? [] : sheetHostsFor(trace)) : null;
  if (args.targetId != null) {
    if (!SHEET_TOOLS.has(name)) return textResult({ error: `${name} does not take a targetId (sheets: ${[...SHEET_TOOLS].join(', ')}).` });
    if (originScope(trace)) return textResult({ error: 'An origin-limited token may not act on sheets.', originBlocked: true });
    if (typeof args.targetId !== 'string' || !/^[A-Za-z0-9]{8,64}$/.test(args.targetId)) return textResult({ error: 'targetId must be a target id from fast_list (kind:"sheet").' });
    if (sheetHosts && !sheetHosts.length) return textResult({ error: 'This token may not act on sheets.', sheetBlocked: true });
    const { tabId: _t, ...rest } = args;
    const payload = await relay.callExtension(name, { ...rest, ...(sheetHosts ? { sheetHosts } : {}) }, undefined, target);
    relay.audit(name, { ...rest, sheet: true }, !(payload && 'error' in payload), target);
    if (payload && typeof payload === 'object' && 'error' in payload) return textResult(payload);
    const result = payload?.result ?? null;
    if (IMAGE_TOOLS.has(name) && result?.dataUrl) return imageResult(result);
    return textResult(result);
  }
  if (name === 'fast_list' && sheetHosts) args = { ...args, sheetHosts: sheetHosts.length ? sheetHosts : ['-'] };

  // A token held to some page origins (agents.origins).
  {
    const allowed = originScope(trace);
    if (allowed) {
      const blocked = await originGate(relay, name, args, target, allowed);
      if (blocked) return textResult(blocked);
    }
  }

  // Page fetch for service tokens: a fixed fetch() inside the tab, allowed origins only, from the rule's page origins.
  if (name === 'fast_fetch') {
    const origins = fetchScope(trace);
    if (!origins) return textResult({ error: 'fast_fetch is only for service tokens with allowed fetch origins.' });
    const chk = checkFetch(args, origins, target.name);
    if (chk.error) return textResult(chk);
    const payload = await relay.callExtension('fast_fetch', chk.args, undefined, target);
    relay.audit('fast_fetch', { method: chk.args.method, url: new URL(chk.args.url).origin + new URL(chk.args.url).pathname }, !(payload && 'error' in payload), target);
    if (payload && typeof payload === 'object' && 'error' in payload) return textResult(payload);
    return textResult(payload?.result ?? null);
  }

  // Live watches: a DOM list (fast_watch) or the tab's own requests (fast_capture), events read
  // with fast_watch_read. A service token captures only on, and only requests to, its fetch origins.
  if (name === 'fast_watch' || name === 'fast_capture') {
    const { tabId, selector, fields, key, limit, notifications, url, method, body, maxBody } = args;
    let extArgs = name === 'fast_capture' ? { tabId, url, method, body, maxBody }
      : notifications === true ? { tabId, notifications: true } : { tabId, selector, fields, key, limit };
    if (name === 'fast_capture' && scope) {
      const origins = fetchScope(trace);
      if (!origins) return textResult({ error: 'fast_capture is only for service tokens with allowed fetch origins.' });
      if (typeof tabId !== 'number') return textResult({ error: 'fast_capture: tabId is required (a tab this service opened on that site).' });
      const allowed = origins.filter((r) => !r.browsers || r.browsers[target.name]).map((r) => r.origin);
      const origin = await relay.currentOrigin(target, tabId);
      if (!allowed.includes(origin)) return textResult({ error: `fast_capture: the tab is on ${origin || 'an unknown site'}, not an allowed origin for this token on "${target.name}" (${allowed.join(', ') || 'none'}).` });
      extArgs = { ...extArgs, origins: allowed };
    }
    if (typeof extArgs.tabId !== 'number') delete extArgs.tabId;
    const payload = await watchCreate(relay, target, name, extArgs);
    relay.audit(name, args, !(payload && 'error' in payload), target);
    if (payload && typeof payload === 'object' && 'error' in payload) return textResult(payload);
    return textResult(payload.result);
  }

  // Page JavaScript for an operator account, on an operator-build browser, on an allowed origin.
  if (name === 'fast_evaluate') {
    const policy = await relay.evalPolicy();
    if (!policy.allowEvaluate) return textResult({ error: 'fast_evaluate is not enabled for this account.', evalBlocked: true });
    const state = relay.evaluateState(target);
    if (state !== 'on') return textResult({ error: `fast_evaluate is off in browser "${target.name}" (${state || 'it is not the FastLink operator build'}).`, evalBlocked: true });
    const tab = gateTab(name, args);
    const origin = await relay.currentOrigin(target, tab);
    if (!policy.allowAll && !(origin && policy.origins.includes(origin))) {
      return textResult({ error: `fast_evaluate is not allowed on ${origin || 'this page'} for this account.`, evalBlocked: true });
    }
    const evalArgs = typeof args.tabId === 'number' && origin ? { ...args, expectOrigin: origin } : args;
    const payload = await relay.callExtension(name, evalArgs, undefined, target);
    relay.audit(name, { origin, fnLength: String(args.fn || '').length }, !(payload && typeof payload === 'object' && 'error' in payload), target);
    if (payload && typeof payload === 'object' && 'error' in payload) return textResult(payload);
    return textResult(payload?.result ?? null);
  }

  if (name === 'fast_upload') {
    const chk = checkUpload(args);
    if (chk.error) return textResult(chk);
    args = chk.args;
  }

  // Human hand-off: a link for the user's phone; the relay serves it (src/handoff.js).
  if (name === 'fast_handoff') {
    const origin = await relay.currentOrigin(target, gateTab(name, args));
    const relayOrigin = String(relay.env.RELAY_BASE || new URL(trace.request.url).origin).replace(/\/+$/, '');
    return textResult(await handoffCreate(relay, target, args, { origin, relayOrigin }));
  }

  if (name === 'fast_batch') {
    const { tabId, ...batchArgs } = args;
    return textResult(await runBatch(batchArgs, batchIo(relay, target, tabId)));
  }

  // Everything else: one straight passthrough to the extension (tabId included),
  // pinned to the origin the gates just approved (the extension refuses if the
  // tab moved to another site in between).
  const payload = await relay.callExtension(name, withExpectOrigin(relay, name, args, target), undefined, target);
  relay.audit(name, args, !(payload && typeof payload === 'object' && 'error' in payload), target); // best-effort, fire-and-forget

  // Tool-level errors come back as resolved payloads with `error` set (+ extras
  // like diagnostics/available). Surface the whole thing so the model sees it.
  if (payload && typeof payload === 'object' && 'error' in payload) return textResult(payload);

  const result = payload?.result ?? null;
  // The result envelope's `tabId` (the tab acted on) rides into an object result
  // so the helper can learn its session's tab (PIN-REDESIGN §2/§3).
  if (payload && payload.tabId != null && result && typeof result === 'object' && !Array.isArray(result) && result.tabId == null) {
    result.tabId = payload.tabId;
  }

  // A captcha on the page: tell the agent, where it meets it, to hand it to the user.
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const snap = result.frames ? result : result.snapshot;
    if (snap && hasCaptcha(snap)) result.captcha = CAPTCHA_HINT;
  }

  // Image-returning tools → MCP image content (no /tmp on Workers).
  if (IMAGE_TOOLS.has(name) && result && typeof result === 'object' && result.dataUrl) {
    return imageResult(result);
  }

  // Opt-in inline screenshots on other tools (e.g. fast_click screenshot:true):
  // the dataURL would bomb context and we can't save it to /tmp, so replace it
  // with a short note while keeping the rest of the result.
  if (result && typeof result === 'object' && result.screenshot?.dataUrl) {
    const { dataUrl, ...rest } = result.screenshot;
    result.screenshot = { ...rest, note: 'screenshot captured; inline image omitted in cloud relay v1 (use fast_screenshot to receive it as an image)' };
  }

  return textResult(result);
}

// ---- fast_feedback: store a note for the FastLink operators ----------------
// Works with no browser connected. `browser` = the named browser, else the one
// this call would be routed to (may be null). `client` = the MCP clientInfo from
// this connection's initialize, else the User-Agent.
async function handleFeedback(relay, args, browser, lastBrowser, trace) {
  const text = typeof args?.text === 'string' ? args.text.trim() : '';
  if (!text) return { error: 'fast_feedback needs `text`.' };
  if (text.length > FEEDBACK_MAX) return { error: `fast_feedback \`text\` is ${text.length} characters; the limit is ${FEEDBACK_MAX}.` };
  const kind = args?.kind == null || args.kind === '' ? 'other' : String(args.kind);
  if (!FEEDBACK_KINDS.has(kind)) return { error: `fast_feedback \`kind\` must be one of: ${[...FEEDBACK_KINDS].join(', ')}.` };
  if (!relay.env.DB || !relay.userId) return { error: 'Feedback storage is unavailable on this relay.' };

  let name = null;
  if (browser != null && browser !== '') name = sanitizeDeviceName(String(browser)) || null;
  else {
    const t = await relay.resolveTarget(null, lastBrowser);
    name = t && !t.error ? t.name : null;
  }
  let client = await traceClient(relay, trace.sessionId);
  if (!client) client = (trace.request.headers.get('user-agent') || '').slice(0, 200) || null;
  let email = null;
  try { email = await getUserEmail(relay.env.DB, relay.userId); } catch { /* non-fatal */ }
  const id = await insertFeedback(relay.env.DB, { userId: relay.userId, email, browser: name, client, kind, text });
  return { ok: true, id };
}

// Turn an extension { dataUrl, ...meta } payload into MCP image + text content.
function imageResult(result) {
  const m = /^data:(image\/[\w.+-]+);base64,(.*)$/s.exec(result.dataUrl);
  const content = [];
  if (m) content.push({ type: 'image', data: m[2], mimeType: m[1] });
  // Preserve any non-image metadata (marks index, dpr, dims) as text.
  const { dataUrl, ...meta } = result;
  if (Object.keys(meta).length) content.push({ type: 'text', text: JSON.stringify(meta) });
  if (!content.length) content.push({ type: 'text', text: JSON.stringify(result) });
  return { content };
}

// Relay-aware status: every browser of the account and where a call with this
// `browser` (or none → the only online one, else `lastBrowser`) would be routed.
async function relayStatus(relay, browser, lastBrowser) {
  const devices = await relay.deviceList();
  const browsers = devices.map((d) => ({ name: d.name, connected: d.connected, lastSeen: d.lastSeen, version: d.version, ...(d.secure ? { secure: true, locked: d.secure.locked, ...(d.secure.mismatch ? { lockMismatch: true } : {}), ...(d.secure.evaluate ? { evaluate: d.secure.evaluate } : {}) } : {}), ...(d.evaluate ? { evaluate: d.evaluate } : {}) }));
  const target = await relay.resolveTarget(browser, lastBrowser);
  const connected = !!(target && target.ws);
  // Per-origin consent (M4): the decision for the ROUTED browser's last-known origin.
  const origin = connected ? relay.cachedOrigin(target, null) : '';
  const consentMode = origin ? await relay.consentFor(origin) : null;
  const drivingPaused = await relay.isDrivingPaused();
  return {
    connected,
    transport: 'cloud-relay',
    userId: relay.userId || null,
    browsers,
    routedBrowser: connected ? target.name : null,
    targetError: target && target.error ? target.error : null,
    drivingPaused,
    consentDefault: relay.consentDefault(),
    activeOrigin: origin || null,
    // Effective decision for activeOrigin: an explicit row ('allow'|'readonly'|
    // 'block') or the mode-bound default ('allow'|'prompt'|'readonly'); null when
    // no origin is known yet.
    consent: consentMode,
    readonly: consentMode === 'readonly',
    hint: drivingPaused
      ? 'Driving is PAUSED by the user (FastLink extension popup → Resume to continue). All browser tools are refused until then.'
      : connected
        ? `Calls ${browser ? `with browser:"${target.name}"` : 'without `browser`'} drive "${target.name}".`
        : target.error,
  };
}

// fast_batch: the runner (every step runs, ifFound branches, one snapshot, BUG-2
// nav settle) is src/batch.js. The relay
// wires its per-step gates (diagnostic-only, evaluate policy, origin consent)
// and audit into the hooks.
// A batch-level `tabId` is pushed into every page step that names no tab of its
// own, and marks that tab as the target in the runner's fast_list probes so its
// navigation settle watches the right tab.
const batchIo = (relay, target, tabId) => ({
  gate: async (step) => {
    if (DIAGNOSTIC_ONLY.has(step.name)) return { error: `"${step.name}" is a diagnostic/deferred tool (not allowed as a batch step)` };
    const eff = stepArgs(step.name, step.args, tabId);
    const bad = badTabId(eff);
    if (bad) return bad;
    return consentVerdict(relay, step.name, target, gateTab(step.name, eff));
  },
  call: async (name, args) => {
    const a = stepArgs(name, args, tabId);
    const r = await relay.callExtension(name, withExpectOrigin(relay, name, a, target), undefined, target);
    if (tabId != null && name === 'fast_list' && Array.isArray(r?.result)) {
      r.result = r.result.map((t) => ({ ...t, targetTab: t.id === tabId }));
    }
    const probe = name === 'fast_list';
    if (!probe) relay.audit(name, a, !(r && r.error), target); // best-effort
    return r;
  },
});
