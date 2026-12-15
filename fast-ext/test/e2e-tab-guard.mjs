// Manual e2e (not in npm test): node fast-ext/test/e2e-tab-guard.mjs <fast-ext dir> <chromium binary>
// fb#49: a helper session navigated the user's WhatsApp Web tab to ilsos.gov. A session drives
// only the tabs it opened (fast_tab), switched to (fast_switch), or claims (claim:true);
// reads are never refused (src/tabGuard.js). The user's tab here is opened by the "user" (CDP).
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
if (!CHROME) { console.error('usage: node --import ./fastlink-relay/test/register.mjs e2e-tab-guard.mjs <fast-ext dir> <chromium binary>'); process.exit(2); }
const PORT = 18795, CDP = 9363;
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

const WA = `<!doctype html><html><body><h1>WhatsApp</h1><input id=msg aria-label="Type a message" style="width:400px;height:40px"><button id=send onclick="document.title='sent'">Send</button></body></html>`;

const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(req.url.startsWith('/wa') ? WA : '<!doctype html><p>' + req.url + '</p>'); });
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

const udd = mkdtempSync(path.join(tmpdir(), 'fl-guard-'));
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


  const U = (p) => `http://127.0.0.1:${PORT}${p}`;
  const tabs = async () => (await call(null, 'fast_list', {})).result;
  // the user's own WhatsApp tab, opened outside FastLink
  await send('Target.createTarget', { url: U('/wa') });
  await sleep(800);
  const user = (await tabs()).find((t) => t.url.includes('/wa')).id;
  const urlOf = async (id) => (await tabs()).find((t) => t.id === id)?.url;
  const err = (r) => r.code || r.result?.code;

  let r = await call('A', 'fast_nav', { tabId: user, url: U('/ilsos') });
  check('A: fast_nav on the user\'s tab is refused, tab unmoved', err(r) === 'tab_not_yours' && /\/wa/.test(await urlOf(user)), JSON.stringify(r));
  r = await call('A', 'fast_click', { tabId: user, text: 'Send' });
  check('A: fast_click there refused', err(r) === 'tab_not_yours', JSON.stringify(r));
  r = await call('A', 'fast_snapshot', { tabId: user });
  check('A: reading it is fine', !r.error && !!r.result, JSON.stringify(r).slice(0, 200));
  r = await call('A', 'fast_close', { match: '/wa' });
  check('A: fast_close by match refused', err(r) === 'tab_not_yours' && !!(await urlOf(user)), JSON.stringify(r));

  r = await call('A', 'fast_tab', { url: U('/mine-a'), noSnapshot: true });
  const mine = r.result?.tabId;
  r = await call('A', 'fast_nav', { tabId: mine, url: U('/mine-a2'), noSnapshot: true });
  check('A: its own fast_tab tab drives freely', !r.error && /mine-a2/.test(await urlOf(mine)), JSON.stringify(r));
  r = await call('B', 'fast_nav', { tabId: mine, url: U('/stolen'), noSnapshot: true });
  check('B: A\'s tab is not B\'s', err(r) === 'tab_not_yours' && /mine-a2/.test(await urlOf(mine)), JSON.stringify(r));

  r = await call('C', 'fast_switch', { tabId: user, focus: false });
  r = await call('C', 'fast_fill', { tabId: user, match: 'Type a message', value: 'hi', noSnapshot: true });
  check('C: after fast_switch to the user\'s tab, C drives it', !r.error, JSON.stringify(r));

  r = await call('D', 'fast_click', { tabId: user, text: 'Send', claim: true, noSnapshot: true });
  const title = (await tabs()).find((t) => t.id === user)?.title;
  check('D: claim:true drives it (the WhatsApp send case)', !r.error && title === 'sent', JSON.stringify([r, title]));
  r = await call('D', 'fast_key_press', { tabId: user, key: 'Escape', noSnapshot: true });
  check('D: later calls need no claim', !r.error, JSON.stringify(r));

  // HO xc8t: the WA send flow, switch ONCE then several steps; a takeover moves the tab
  await call('E', 'fast_switch', { tabId: user, focus: false });
  const steps = [['fast_fill', { match: 'Type a message', value: 'one' }], ['fast_click', { text: 'Send' }], ['fast_type', { text: ' two' }],
    ['fast_key_press', { key: 'End' }], ['fast_click', { text: 'Send' }], ['fast_scroll', { direction: 'down' }]];
  const out = [];
  for (const [a, args] of steps) out.push((await call('E', a, { tabId: user, noSnapshot: true, ...args })).error || 'ok');
  check('E: one fast_switch covers fill, click, type, key, click, scroll', out.every((x) => x === 'ok'), JSON.stringify(out));
  r = await call('D', 'fast_click', { tabId: user, text: 'Send', noSnapshot: true });
  check('D lost the tab to E\'s switch', err(r) === 'tab_not_yours' && /held by another session/.test(r.error || r.result?.error), JSON.stringify(r));
  ws.send(JSON.stringify({ type: 'session_end', owner: 'E' }));
  await sleep(300);
  r = await call('D', 'fast_click', { tabId: user, text: 'Send', claim: true, noSnapshot: true });
  check('after E ends, D takes it back with claim:true', !r.error, JSON.stringify(r));

  r = await call(null, 'fast_nav', { tabId: user, url: U('/wa?nosession'), noSnapshot: true });
  check('a call with no session behind it is not checked', !r.error, JSON.stringify(r));
} catch (e) {
  check('rig', false, e.stack || e);
} finally {
  chrome.kill('SIGKILL');
  srv.close();
  const failed = results.filter(([, ok]) => !ok).length;
  log(`${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
