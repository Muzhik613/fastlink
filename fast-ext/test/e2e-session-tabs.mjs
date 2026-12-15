// Manual e2e (not in npm test): node fast-ext/test/e2e-session-tabs.mjs <fast-ext dir> <chromium binary>
// fb#45: tabs a session opened (fast_tab, or a popup its click opened) close when the relay says the
// session ended, or after the idle time; the user's own tabs, tabs a session only navigated, keep:true
// tabs, pinned tabs and another session's tabs stay. Real Chrome, a fake relay sending `owner` frames.
import { createRequire } from 'node:module';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(new URL('../../fastlink-relay/package.json', import.meta.url));
const { WebSocketServer } = require('ws');

const EXT = path.resolve(process.argv[2] || new URL('..', import.meta.url).pathname);
const CHROME = process.argv[3];
if (!CHROME) { console.error('usage: node e2e-session-tabs.mjs <fast-ext dir> <chromium binary>'); process.exit(2); }
const PORT = 18798, CDP = 9361;
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const U = (p) => `http://127.0.0.1:${PORT}${p}`;

const srv = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  if (req.url.startsWith('/links')) return res.end(`<!doctype html><h1>Links</h1><a id=pop href="/popup" target="_blank" style="position:fixed;inset:0;display:block">Open popup</a>`);
  res.end(`<!doctype html><title>${req.url}</title><p>page ${req.url}</p>`);
});
const wss = new WebSocketServer({ noServer: true });
srv.on('upgrade', (req, sock, head) => wss.handleUpgrade(req, sock, head, (ws) => wss.emit('connection', ws, req)));
srv.listen(PORT);

let ws = null, seq = 0;
const pending = new Map(), hellos = [];
wss.on('connection', (s) => {
  ws = s;
  s.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.ping) { s.send('{"pong":true}'); return; }
    if (m.type === 'hello') { hellos.push(m); return; }
    if (m.type === 'result') { pending.get(m.id)?.(m); pending.delete(m.id); }
  });
});
const call = (owner, action, args, ms = 25000) => new Promise((res, rej) => {
  const id = 'c' + (++seq);
  pending.set(id, res);
  ws.send(JSON.stringify({ type: 'call', id, action, args, ...(owner ? { owner } : {}) }));
  setTimeout(() => rej(new Error('timeout ' + action)), ms);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(150); } return false; };

let cdp, cid = 0;
const cpend = new Map();
const sessions = new Map();
const send = (method, params = {}, sessionId) => new Promise((r) => { const id = ++cid; cpend.set(id, r); cdp.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });

const results = [];
const check = (name, ok, detail = '') => { results.push([name, ok]); log(ok ? 'PASS' : 'FAIL', name, ok ? '' : String(detail).slice(0, 600)); };

const udd = mkdtempSync(path.join(tmpdir(), 'fl-stabs-'));
const chrome = spawn(CHROME, [`--user-data-dir=${udd}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`, `--remote-debugging-port=${CDP}`,
  '--headless=new', '--no-sandbox', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });

try {
  let sw;
  for (let i = 0; i < 100 && !sw; i++) {
    try { sw = (await (await fetch(`http://127.0.0.1:${CDP}/json`)).json()).find((x) => x.type === 'service_worker' && x.url.endsWith('background.js')); } catch {}
    if (!sw) await sleep(200);
  }
  if (!sw) throw new Error('no service worker target');
  const extId = new URL(sw.url).host;
  const ver = await (await fetch(`http://127.0.0.1:${CDP}/json/version`)).json();
  cdp = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r) => cdp.addEventListener('open', r));
  cdp.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id) { cpend.get(m.id)?.(m); cpend.delete(m.id); return; }
    if (m.method === 'Target.attachedToTarget') sessions.set(m.params.targetInfo.targetId, m.params.sessionId);
  });

  // the options page: pairing with the fake relay, and the place the rig reads chrome.tabs from
  const opt = await send('Target.createTarget', { url: `chrome-extension://${extId}/options.html` });
  const optSess = (await send('Target.attachToTarget', { targetId: opt.result.targetId, flatten: true })).result.sessionId;
  await sleep(1200);
  const ev = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, optSess)).result?.result?.value;
  await ev(`chrome.storage.local.set({ deviceToken: 'tok', relayWssUrl: 'ws://127.0.0.1:${PORT}/ext', relayEnabled: true }).then(() => 1)`);
  await ev("chrome.runtime.sendMessage({type:'fastlink:relay-paired'})");
  if (!(await until(() => ws && hellos.length, 45000))) throw new Error('extension never dialed');

  const openIds = async () => new Set(await ev('chrome.tabs.query({}).then((t) => t.map((x) => x.id))'));
  const urlOf = async (id) => ev(`chrome.tabs.get(${id}).then((t) => t.url, () => null)`);
  const tabOf = async (owner, p, extra = {}) => (await call(owner, 'fast_tab', { url: U(p), background: true, noSnapshot: true, ...extra })).result?.tabId;

  // the user's own tab (opened by Chrome, not FastLink), with a target=_blank link in it
  const userTab = await ev(`chrome.tabs.create({ url: ${JSON.stringify(U('/links'))}, active: false }).then((t) => t.id)`);
  const userTab2 = await ev(`chrome.tabs.create({ url: ${JSON.stringify(U('/user2'))}, active: false }).then((t) => t.id)`);
  await sleep(800);

  const a1 = await tabOf('sessA', '/a1');
  const a2 = await tabOf('sessA', '/a2');
  const aKeep = await tabOf('sessA', '/akeep', { keep: true });
  const aPin = await tabOf('sessA', '/apin');
  await ev(`chrome.tabs.update(${aPin}, { pinned: true }).then(() => 1)`);
  const b1 = await tabOf('sessB', '/b1');
  // session A drives the user's tab: navigates the second one, clicks the popup link in the first
  await call('sessA', 'fast_nav', { tabId: userTab2, url: U('/user2-navigated'), noSnapshot: true, claim: true });
  const before = await openIds();
  // a real click (debugger input): a scripted click on a target=_blank link is popup-blocked
  const clicked = await call('sessA', 'fast_click_xy', { tabId: userTab, x: 200, y: 200, noSnapshot: true, claim: true });
  if (clicked.error) log('click_xy:', clicked.error);
  let popup = null;
  await until(async () => { const now = await openIds(); popup = [...now].find((id) => !before.has(id)) ?? null; return popup != null; }, 8000);
  check('the click opened a popup tab', popup != null);

  const owned = await ev("chrome.runtime.sendMessage({ type: 'fastlink:session-tabs' })");
  check('owned = A: a1, a2, apin, popup; B: b1 (keep, user tabs, navigated tab: not owned)',
    JSON.stringify(Object.keys(owned).map(Number).sort((x, y) => x - y)) === JSON.stringify([a1, a2, aPin, popup, b1].sort((x, y) => x - y))
      && owned[popup]?.owner === 'sessA' && owned[b1]?.owner === 'sessB', JSON.stringify(owned));

  // the relay says session A ended
  ws.send(JSON.stringify({ type: 'session_end', owner: 'sessA' }));
  await until(async () => !(await openIds()).has(a1), 8000);
  const after = await openIds();
  check('session end: A\'s tabs and its popup closed', ![a1, a2, popup].some((id) => after.has(id)), [...after]);
  check('session end: the user\'s tabs stay (also the one A navigated)', after.has(userTab) && after.has(userTab2));
  check('session end: keep:true tab stays', after.has(aKeep));
  check('session end: pinned tab stays', after.has(aPin));
  check('session end: another session\'s tab stays', after.has(b1));

  // B goes quiet: the idle sweep (idle time 0 here) closes its tab, nothing else
  await ev("chrome.runtime.sendMessage({ type: 'fastlink:session-tabs', reap: true, idleMs: 0 })");
  await until(async () => !(await openIds()).has(b1), 8000);
  const end = await openIds();
  check('idle: B\'s tab closed', !end.has(b1));
  check('idle: user, keep and pinned tabs still open', [userTab, userTab2, aKeep, aPin].every((id) => end.has(id)), [...end]);
  check('the navigated user tab is still on its page', String(await urlOf(userTab2)).includes('/user2-navigated'));
} catch (e) {
  check('rig', false, e.stack || e);
} finally {
  chrome.kill('SIGKILL');
  srv.close();
  const failed = results.filter(([, ok]) => !ok).length;
  log(`${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
