// Manual e2e (not in npm test): node fast-ext/test/e2e-raise.mjs <fast-ext dir> <chromium binary>
// HO-261217-042139: a tab in a MINIMIZED window stayed hidden however often fast_switch focus:true raised it (WhatsApp
// Web video upload stalled). fast_switch restores a minimized window, and reports visible / windowState / a note;
// fast_list rows carry windowState.
// reaches the overlay (actions/index.js overlayArgs), and a password / one-time-code field
// (type=password, or autocomplete current-password / new-password / one-time-code) is masked in
// every result and snapshot (cardMask.js). Every result and the overlay DOM are searched for the secret.
import { createRequire } from 'node:module';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(new URL('../../fastlink-relay/package.json', import.meta.url));
const { WebSocketServer } = require('ws');

const EXT = path.resolve(process.argv[2] || new URL('..', import.meta.url).pathname);
const CHROME = process.argv[3];
if (!CHROME) { console.error('usage: node --import ./fastlink-relay/test/register.mjs e2e-select.mjs <fast-ext dir> <chromium binary>'); process.exit(2); }
const PORT = 18799, CDP = 9359;
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>raise</title><h1>raise test</h1>'); });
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
// every call comes from a session (`owner`), as the relay stamps them
const call = (owner, action, args, ms = 25000) => new Promise((res, rej) => {
  const id = 'c' + (++seq);
  pending.set(id, res);
  ws.send(JSON.stringify({ type: 'call', id, action, args, ...(owner ? { owner } : {}) }));
  setTimeout(() => rej(new Error('timeout ' + action)), ms);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(100); } return false; };

let cdp, cid = 0;
const cpend = new Map();
const send = (method, params = {}, sessionId) => new Promise((r) => { const id = ++cid; cpend.set(id, r); cdp.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });
const results = [];
const check = (name, ok, detail = '') => { results.push([name, ok]); log(ok ? 'PASS' : 'FAIL', name, ok ? '' : String(detail).slice(0, 800)); };

const udd = mkdtempSync(path.join(tmpdir(), 'fl-raise-'));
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
  cdp.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id) { cpend.get(m.id)?.(m); cpend.delete(m.id); } });
  const opt = await send('Target.createTarget', { url: `chrome-extension://${extId}/options.html` });
  await sleep(1500);
  const optSess = (await send('Target.attachToTarget', { targetId: opt.result.targetId, flatten: true })).result.sessionId;
  const ev = (expression, s) => send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, s);
  await ev(`chrome.storage.local.set({ deviceToken: 'tok', relayWssUrl: 'ws://127.0.0.1:${PORT}/ext', relayEnabled: true }).then(() => 1)`, optSess);
  await ev("chrome.runtime.sendMessage({type:'fastlink:relay-paired'})", optSess);
  if (!(await until(() => ws && hellos.length, 45000))) throw new Error('extension never dialed');


  const tabId = (await call(null, 'fast_tab', { url: `http://127.0.0.1:${PORT}/`, noSnapshot: true })).result?.tabId;
  const swT = (await send('Target.getTargets')).result.targetInfos.find((t) => t.type === 'service_worker' && t.url.endsWith('background.js'));
  const swS = (await send('Target.attachToTarget', { targetId: swT.targetId, flatten: true })).result.sessionId;
  const swev = async (e) => (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }, swS)).result.result.value;
  // move the tab to its own window and minimize that window
  const winId = await swev(`chrome.windows.create({ tabId: ${tabId} }).then((w) => w.id)`);
  await swev(`chrome.windows.update(${winId}, { state: 'minimized' }).then(() => 1)`);
  await sleep(300);
  const before = await swev(`chrome.windows.get(${winId}).then((w) => w.state)`);
  const list = await call(null, 'fast_list', {});
  const row = (list.result || []).find?.((t) => t.id === tabId) || (list.result?.tabs || []).find((t) => t.id === tabId);
  check('fast_list shows the minimized window', row?.windowState === 'minimized', JSON.stringify(row) + ' before=' + before);
  const r = await call(null, 'fast_switch', { tabId, focus: true });
  const after = await swev(`chrome.windows.get(${winId}).then((w) => w.state)`);
  check('fast_switch focus:true restores the minimized window', before === 'minimized' && after !== 'minimized', `before=${before} after=${after}`);
  check('fast_switch reports visible + windowState', typeof r.result?.visible === 'boolean' && r.result?.windowState && r.result.windowState !== 'minimized', JSON.stringify(r).slice(0, 400));
} catch (e) {
  check('rig', false, e.stack || e);
} finally {
  chrome.kill('SIGKILL');
  srv.close();
  const failed = results.filter(([, ok]) => !ok).length;
  log(`${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
