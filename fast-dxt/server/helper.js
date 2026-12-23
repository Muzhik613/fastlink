// helper.js — one Claude Code session's view of FastLink.
//
// Forwards MCP initialize / tools/list / tools/call to the relay. Browser choice
// lives here, never on the relay (docs/PIN-REDESIGN.md §1, §4):
//   pin       — the browser this session was told to drive (fast_profile), or null
//   lastUsed  — the browser that served this session's last call (else this
//               MACHINE's last one, from lastBrowserStore)
//   myTab     — per browser, the tab this session is working in
// A pinned call gets {browser: pin}. An unpinned call gets the soft hint
// {lastBrowser}: the relay uses the only online browser, else that hint if it's
// online, else errors with the online list. Calls also get {tabId: myTab}.
import { hostname } from 'node:os';
import { appendFileSync, closeSync, openSync, renameSync, rmSync } from 'node:fs';
import { dirname, basename, isAbsolute, join } from 'node:path';
import { createRelayClient } from './relayClient.js';
import { PAIR_URL } from './agentFile.js';
import { withUploadPaths, uploadArgs } from './upload.js';
import { recordSpent } from './money-approve.js';
import { withSecrets, SECRET_KEY_TOOL } from './secrets.js';
import { log } from './log.js';

export const HELPER_VERSION = '2.0.8';
// the relay's notification that ends this session (fastlink-relay src/mcp.js)
export const SESSION_END_METHOD = 'notifications/fastlink/session_end';
export const CLIENT_NAME = `fastlink-helper@${hostname()}`;

// Tools whose own `tabId` argument names the tab to act on — shown to the model, never filled in.
const NATIVE_TAB_ARG = new Set(['fast_switch', 'fast_close']);
// Tools that don't act on an existing page: never get this session's tab.
// The money guard's approval (fast-ext/src/moneyGuard.js, HO-261216-182846): the token this session was started with
// (env FASTLINK_MONEY_APPROVAL, minted by money-approve.js on the owner's yes) rides on every call and every fast_batch
// step; one the model wrote is dropped, so only the owner's yes can approve a payment.
export function withMoneyApproval(args, token) {
  const set = (a) => {
    if (!a || typeof a !== 'object') return;
    delete a.moneyApproval;
    if (token) a.moneyApproval = token;
  };
  const steps = (list) => {
    if (!Array.isArray(list)) return;
    for (const st of list) {
      if (!st || typeof st !== 'object') continue;
      if (st.args && typeof st.args === 'object') { st.args = { ...st.args }; set(st.args); }
      else if (st.name && token) st.args = { moneyApproval: token };
      steps(st.then); steps(st.else);
    }
  };
  set(args);
  if (Array.isArray(args.actions)) { args.actions = args.actions.map((st) => (st && typeof st === 'object' ? { ...st } : st)); steps(args.actions); }
  return args;
}

// Did the money guard commit this session's approved payment in this result (page.js `moneyGuard: {commit: true}`,
// also inside fast_batch step results)? Then the order is spent for good (money-approve.js ledger, HO-261219-224252).
export function moneyCommitted(body, depth = 0) {
  if (!body || typeof body !== 'object' || depth > 6) return false;
  if (body.moneyGuard && typeof body.moneyGuard === 'object' && body.moneyGuard.commit === true) return true;
  return Object.values(body).some((v) => v && typeof v === 'object' && moneyCommitted(v, depth + 1));
}
export function noteMoneySpent(body, token, record = recordSpent) {
  if (!token || !moneyCommitted(body)) return null;
  try { return record(token); } catch (e) { return `error: ${e.message}`; }
}

const NO_TAB = new Set(['fast_status', 'fast_list', 'fast_tab', 'fast_feedback', 'fast_handoff_wait', 'fast_handoff_cancel', 'fast_update', 'fast_watch_read', 'fast_watch_stop', ...NATIVE_TAB_ARG]);
// Results that tell us which tab this session now works in.
const LEARNS_TAB = new Set(['fast_tab', 'fast_nav', 'fast_switch']);
const TAB_GONE_RE = /no tab with id|tab (?:\S+ )?(?:not found|was closed|is closed|is gone|no longer exists|does not exist)|invalid tab/i;

const PROFILE_TOOL = {
  name: 'fast_profile',
  description: 'Choose which browser this session drives, by name (see fast_status), or "auto" to let FastLink pick (the only online browser, else the last one used here).',
  inputSchema: {
    type: 'object',
    properties: {
      install: { type: 'string', description: 'Browser name, or "auto".' },
    },
  },
};

const UNPAIRED_STATUS_TOOL = {
  name: 'fast_status',
  description: 'Shows whether FastLink is set up on this machine.',
  inputSchema: { type: 'object', properties: {} },
};

// fast_text `saveTo` (helper-only): the helper reads the whole text window by window
// (the relay's fast_text returns ≤2M chars per call) and writes it to a file on THIS
// machine; the result names the file and never carries the text. For pages too big to
// put in a model's context (a 15 MB API JSON, winshore 11-10).
const SAVE_TO_ARG = {
  type: 'string',
  description: 'Absolute file path on this machine: write the whole text there (any size, read in pieces) and return only the path and length, not the text. Overwrites the file.',
};
const MAX_SAVE_CHUNKS = 200; // 400M chars: far past any page, stops a runaway loop

export function withSaveTo(tool) {
  if (tool.name !== 'fast_text') return tool;
  return { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, saveTo: SAVE_TO_ARG } } };
}

// fast_fill `secretRef` (helper-only): a secret stored on this machine, by name (secrets.js).
const SECRET_REF_ARG = {
  type: 'string',
  description: 'Instead of `value`: the NAME of a secret stored on this machine (password, username, code). FastLink fills it without showing it to you, only on its own site; the result says "filled, N chars". Never put a password in `value`.',
};
export function withSecretRef(tool) {
  if (tool.name !== 'fast_fill') return tool;
  const p = tool.inputSchema.properties;
  const fields = p.fields ? { fields: { ...p.fields, description: `${p.fields.description} For a stored secret: {label: {secretRef: "<name>"}}.` } } : {};
  return { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...p, ...fields, secretRef: SECRET_REF_ARG } } };
}

const text = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }] });
const errorText = (msg) => ({ content: [{ type: 'text', text: msg }], isError: true });

// The JSON a relay tool result carries in its first text item, or null.
function resultJson(result) {
  const t = result?.content?.find?.((c) => c.type === 'text')?.text;
  if (typeof t !== 'string') return null;
  try { return JSON.parse(t); } catch { return null; }
}

// Describe the routing args the helper fills in when they're omitted.
export function stripRoutingArgs(tool) {
  const schema = tool.inputSchema;
  if (!schema?.properties) return tool;
  // `browser` and `tabId` stay visible (the helper replaces the direct relay connector, so
  // a session can still name any browser or tab per call; bug #21). When omitted, the
  // helper fills them: this session's pinned / last-used browser, and its own tab.
  if (!('browser' in schema.properties) && !('tabId' in schema.properties)) return tool;
  const properties = { ...schema.properties };
  if (properties.browser) {
    properties.browser = { ...properties.browser, description: 'Browser name to drive (see fast_status). Omitted: this session\'s browser (fast_profile), else the one it used last, else the only one online.' };
  }
  if (properties.tabId && !NATIVE_TAB_ARG.has(tool.name)) {
    properties.tabId = { ...properties.tabId, description: 'Tab id to act on (from fast_tab / fast_list). Omitted: the tab this session opened or switched to last.' };
  }
  const out = { ...schema, properties };
  // Never required: the helper fills `tabId` (this session's tab) when the model omits it.
  if (Array.isArray(schema.required)) out.required = schema.required.filter((k) => k !== 'browser' && k !== 'tabId');
  return { ...tool, inputSchema: out };
}

/**
 * @param {object} o
 * @param {() => object|null} o.loadAgent  current pairing (re-read while unpaired, so pairing mid-session works)
 * @param {string} o.pairCommand           the exact command a user runs to pair
 * @param {{get():string|null, set(name:string):void}} [o.lastBrowserStore]  this machine's last-used browser
 */
export function createHelper({ loadAgent, pairCommand, lastBrowserStore = { get: () => null, set() {} } }) {
  let agent = loadAgent();
  let relay = agent ? createRelayClient(agent) : null;
  let pin = null;
  let lastUsed = null;
  const hint = () => lastUsed ?? lastBrowserStore.get();
  const myTab = new Map();
  let downstreamClient = null; // what spawned us (claude-code etc.), folded into clientInfo.version

  const unpairedMessage = () =>
    `FastLink isn't paired on this machine yet. Get a pairing code at ${PAIR_URL}, then run:\n  ${pairCommand} <CODE>\nand reconnect FastLink (/mcp in Claude Code).`;

  function ensureRelay() {
    if (relay) return relay;
    agent = loadAgent();
    relay = agent ? createRelayClient(agent) : null;
    return relay;
  }

  const clientInfo = () => ({
    name: CLIENT_NAME,
    version: downstreamClient ? `${HELPER_VERSION} (${downstreamClient})` : HELPER_VERSION,
  });

  async function initialize(params) {
    const ci = params?.clientInfo;
    if (ci?.name) downstreamClient = `${ci.name}/${ci.version ?? '?'}`;
    const local = {
      protocolVersion: params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'fastlink-helper', version: HELPER_VERSION },
    };
    if (!ensureRelay()) return { ...local, instructions: unpairedMessage() };
    try {
      const r = await relay.request('initialize', { ...params, clientInfo: clientInfo() });
      return { ...r, capabilities: { tools: {} }, serverInfo: local.serverInfo };
    } catch (e) {
      return { ...local, instructions: `FastLink relay unavailable at startup: ${e.message}` };
    }
  }

  async function listTools() {
    if (!ensureRelay()) return { tools: [UNPAIRED_STATUS_TOOL, PROFILE_TOOL] };
    const r = await relay.request('tools/list', {});
    const tools = (r?.tools || []).filter((t) => t.name !== 'fast_profile').map(stripRoutingArgs).map(withSaveTo).map(withSecretRef).map(withUploadPaths);
    return { ...r, tools: [...tools, PROFILE_TOOL] };
  }

  async function relayStatus() {
    const h = hint();
    const r = await relay.request('tools/call', { name: 'fast_status', arguments: h ? { lastBrowser: h } : {} });
    const s = resultJson(r);
    if (!s || !Array.isArray(s.browsers)) throw new Error(`fast_status gave no browser list: ${JSON.stringify(r).slice(0, 200)}`);
    return s;
  }

  async function profile(args) {
    const raw = String(args?.install ?? args?.browser ?? '').trim().toLowerCase();
    let status;
    try { status = await relayStatus(); } catch (e) { return errorText(`Couldn't read your browsers from the relay: ${e.message}`); }
    const browsers = status.browsers.map((b) => ({ name: b.name, connected: !!b.connected }));
    const list = browsers.map((b) => `${b.name}${b.connected ? '' : ' (offline)'}`).join(', ') || '(none paired)';

    if (raw === '' || raw === 'auto') {
      pin = null;
      const now = status.routedBrowser;
      return text({
        pinned: null,
        browsers,
        routedBrowser: now ?? null,
        hint: `No browser pinned: calls use the only online browser, else the one this session or machine used last${now ? ` (now "${now}")` : ''}. Browsers: ${list}.`,
      });
    }
    const hit = browsers.find((b) => b.name === raw);
    if (!hit) return text({ error: `No browser named "${raw}". Browsers: ${list}.`, pinned: pin, browsers });
    pin = hit.name;
    return text({
      pinned: pin,
      browsers,
      hint: hit.connected
        ? `This session now drives "${pin}". fast_profile "auto" lets FastLink pick again.`
        : `This session now drives "${pin}", but it's offline. Calls will fail until that browser reconnects. Browsers: ${list}.`,
    });
  }

  async function callTool(params) {
    const name = params?.name;
    const args = { ...(params?.arguments || {}) };
    if (!ensureRelay()) return text(unpairedMessage());
    if (name === 'fast_profile') return profile(args);

    // An explicit `browser` from the model wins; else the pin (hard); else the hint (soft).
    const h = hint();
    if (args.browser == null && pin) args.browser = pin;
    if (args.browser == null && h) args.lastBrowser = h;
    const key = args.browser ?? h ?? '?';
    // fast_tab is always scoped: the new tab becomes THIS session's tab (learned from the
    // result) and never the browser's shared target, which other sessions rely on (bug #21).
    if (name === 'fast_tab') args.scoped = true;
    let injectedTab = null;
    if (!NO_TAB.has(name) && args.tabId == null && myTab.has(key)) {
      injectedTab = myTab.get(key);
      args.tabId = injectedTab;
    }

    withMoneyApproval(args, process.env.FASTLINK_MONEY_APPROVAL);

    // fast_upload names files on this machine (`paths`); they are read here, from the upload folder only.
    let callArgs = args;
    if (name === 'fast_upload') {
      let u;
      try {
        u = await uploadArgs(args, async (a) => resultJson(await relay.request('tools/call', { name: 'fast_upload_part', arguments: a })));
      } catch (e) { u = { error: e.message }; }
      if (u.error) return errorText(`Error: ${u.error}`);
      callArgs = u.args;
    }

    try {
      callArgs = await withSecrets(name, callArgs, async (a) => {
        const route = args.browser != null ? { browser: args.browser } : h ? { lastBrowser: h } : {};
        const r = await relay.request('tools/call', { name: SECRET_KEY_TOOL, arguments: { ...a, ...route } });
        return { body: r?.isError ? { error: r.content?.[0]?.text } : resultJson(r), browser: r?._meta?.['fastlink/browser'] ?? null };
      });
    } catch (e) { return errorText(`Error: ${e.message}`); }

    let result;
    try {
      result = name === 'fast_text' && args.saveTo != null
        ? await saveText(args)
        : await relay.request('tools/call', { name, arguments: callArgs });
    } catch (e) {
      return errorText(`Error: ${e.message}`);
    }

    const body = resultJson(result);
    const failed = result?.isError || (body && typeof body === 'object' && 'error' in body);
    const spent = noteMoneySpent(body, process.env.FASTLINK_MONEY_APPROVAL);
    if (spent) log(`money: payment committed, order ${spent} recorded spent`);
    // The browser that actually served the call (relay _meta) becomes this
    // session's — and this machine's — last-used browser.
    const served = result?._meta?.['fastlink/browser'] || null;
    const tabKey = served ?? key;
    if (served && !failed) {
      lastUsed = served;
      try { lastBrowserStore.set(served); } catch { /* best-effort */ }
    }
    if (failed) {
      const msg = result?.content?.map?.((c) => c.text || '').join(' ') || '';
      if (injectedTab != null && TAB_GONE_RE.test(msg) && myTab.get(key) === injectedTab) myTab.delete(key);
    } else if (LEARNS_TAB.has(name) && typeof body?.tabId === 'number') {
      myTab.set(tabKey, body.tabId);
    } else if (name === 'fast_close' && args.tabId != null && myTab.get(tabKey) === args.tabId) {
      myTab.delete(tabKey);
    }
    return result;
  }

  // fast_text {saveTo}: every window, appended to a temp file renamed into place at the end.
  // Returns a relay-shaped result (the last window's _meta, so routing/tab learning work).
  async function saveText({ saveTo, offset: _o, ...args }) {
    const file = String(saveTo);
    if (!isAbsolute(file)) return errorText(`Error: saveTo must be an absolute path (got "${file}")`);
    const tmp = join(dirname(file), `.${basename(file)}.part-${process.pid}-${Date.now()}`);
    let fd;
    try { fd = openSync(tmp, 'w', 0o600); } catch (e) { return errorText(`Error: can't write ${file}: ${e.message}`); }
    let offset = 0, chunks = 0, r, body, bytes = 0;
    try {
      for (;;) {
        r = await relay.request('tools/call', { name: 'fast_text', arguments: { ...args, offset } });
        body = resultJson(r);
        if (r?.isError || !body || typeof body !== 'object' || 'error' in body) return r;
        // An extension without windowed reads ignores `offset` and sends no offset back.
        if (body.offset !== offset) return errorText(`Error: the browser's FastLink is too old for big reads (no fast_text offset); update it (fast_update), then retry`);
        const buf = Buffer.from(String(body.text ?? ''), 'utf8');
        appendFileSync(fd, buf);
        bytes += buf.length;
        chunks++;
        if (!body.truncated) break;
        if (!(body.next > offset)) return errorText(`Error: fast_text gave no next offset after ${offset}`);
        if (chunks >= MAX_SAVE_CHUNKS) return errorText(`Error: stopped after ${chunks} pieces (${body.next} of ${body.length} characters)`);
        offset = body.next;
      }
      closeSync(fd); fd = null;
      renameSync(tmp, file);
    } finally {
      if (fd != null) closeSync(fd);
      rmSync(tmp, { force: true });
    }
    const { text: _t, truncated: _tr, next: _n, hint: _h, offset: _off, ...rest } = body;
    const { length: chars, ...meta } = rest;
    return { ...r, content: [{ type: 'text', text: JSON.stringify({ saved: file, chars, bytes, pieces: chunks, ...meta }) }] };
  }

  // One JSON-RPC message in → the reply (or null for notifications).
  async function handle(msg) {
    const { id, method, params } = msg || {};
    const isRequest = id !== undefined && id !== null;
    try {
      let result;
      switch (method) {
        case 'initialize': result = await initialize(params); break;
        case 'tools/list': result = await listTools(); break;
        case 'tools/call': result = await callTool(params); break;
        case 'ping': result = {}; break;
        default:
          if (!isRequest) return null;
          return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
      }
      return isRequest ? { jsonrpc: '2.0', id, result } : null;
    } catch (e) {
      return isRequest ? { jsonrpc: '2.0', id, error: { code: -32603, message: e.message } } : null;
    }
  }

  // The MCP client is gone: end this session on the relay, which tells every browser to close the
  // tabs this session opened (fast-ext sessionTabs.js). False when there was no relay session.
  async function endSession() {
    if (!relay?.sessionId) return false;
    await relay.notify(SESSION_END_METHOD);
    return true;
  }

  return { handle, endSession, get pin() { return pin; }, get lastUsed() { return lastUsed; }, myTab };
}
