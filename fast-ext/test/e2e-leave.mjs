// Manual e2e (not in npm test): node fast-ext/test/e2e-leave.mjs <fast-ext dir> <chromium binary>
// fb#42: a page with unsaved state asks for a "Leave site?" (beforeunload) prompt. FastLink's own
// fast_nav / fast_close must never raise it; the user's own navigation still must (control), also
// after a fast_nav that kept the document (#hash). Prompts are seen over CDP
// (Page.javascriptDialogOpening, then accepted so nothing hangs). The page asks all three ways
// (preventDefault, returnValue, onbeforeunload returning a string) plus from a same-origin iframe.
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
if (!CHROME) { console.error('usage: node e2e-leave.mjs <fast-ext dir> <chromium binary>'); process.exit(2); }
const PORT = 18797, CDP = 9359;
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

const FORM = (mode) => `<!doctype html><html><body><h1>Sign in</h1><input id=u aria-label=User style="width:400px;height:60px">
${mode === 'frame' ? `<iframe src="/inner" width=400 height=200></iframe>` : `<script>
addEventListener('beforeunload', (e) => { e.preventDefault(); });
addEventListener('beforeunload', (e) => { e.returnValue = 'unsaved'; });
onbeforeunload = () => 'unsaved';
</script>`}</body></html>`;
const INNER = `<!doctype html><html><body style="margin:0"><input id=i style="width:400px;height:200px">
<script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = 'x'; });</script></body></html>`;

const srv = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  if (req.url.startsWith('/inner')) return res.end(INNER);
  if (req.url.startsWith('/frame')) return res.end(FORM('frame'));
  if (req.url.startsWith('/form')) return res.end(FORM('page'));
  res.end('<!doctype html><p>elsewhere</p>');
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
const call = (action, args, ms = 25000) => new Promise((res, rej) => {
  const id = 'c' + (++seq);
  pending.set(id, res);
  ws.send(JSON.stringify({ type: 'call', id, action, args }));
  setTimeout(() => rej(new Error('timeout ' + action)), ms);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(100); } return false; };

// One browser-level CDP connection, flattened sessions: every page AND iframe target auto-attaches,
// so a prompt from any frame shows up as Page.javascriptDialogOpening.
const dialogs = [];
let cdp, cid = 0;
const cpend = new Map();
const send = (method, params = {}, sessionId) => new Promise((r) => { const id = ++cid; cpend.set(id, r); cdp.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });
const sessions = new Map();   // targetId -> sessionId
async function onAttached({ sessionId, targetInfo }) {
  sessions.set(targetInfo.targetId, sessionId);
  if (!['page', 'iframe'].includes(targetInfo.type)) { send('Runtime.runIfWaitingForDebugger', {}, sessionId); return; }
  await send('Page.enable', {}, sessionId);
  await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
  send('Runtime.runIfWaitingForDebugger', {}, sessionId);
}

const results = [];
const check = (name, ok, detail = '') => { results.push([name, ok]); log(ok ? 'PASS' : 'FAIL', name, ok ? '' : String(detail).slice(0, 800)); };

const udd = mkdtempSync(path.join(tmpdir(), 'fl-leave-'));
const chrome = spawn(CHROME, [`--user-data-dir=${udd}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`, `--remote-debugging-port=${CDP}`,
  '--headless=new', '--no-sandbox', '--no-first-run', '--no-default-browser-check',  'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });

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
    if (m.method === 'Target.attachedToTarget') onAttached(m.params);
    if (m.method === 'Page.javascriptDialogOpening') {
      dialogs.push(m.params.type);
      send('Page.handleJavaScriptDialog', { accept: true }, m.sessionId);   // "Leave": nothing hangs
    }
  });
  await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  await send('Target.setDiscoverTargets', { discover: true });
  cdp.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.method === 'Target.targetCreated' && ['page', 'iframe'].includes(m.params.targetInfo.type) && !sessions.has(m.params.targetInfo.targetId)) send('Target.attachToTarget', { targetId: m.params.targetInfo.targetId, flatten: true }); });

  // pair with the fake relay from the options page
  const opt = await send('Target.createTarget', { url: `chrome-extension://${extId}/options.html` });
  await sleep(1500);
  const optSess = sessions.get(opt.result.targetId);
  const ev = (expression, s) => send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, s);
  await ev(`chrome.storage.local.set({ deviceToken: 'tok', relayWssUrl: 'ws://127.0.0.1:${PORT}/ext', relayEnabled: true }).then(() => 1)`, optSess);
  await ev("chrome.runtime.sendMessage({type:'fastlink:relay-paired'})", optSess);
  if (!(await until(() => ws && hellos.length, 45000))) throw new Error('extension never dialed');

  // a tab on `path`, with the user's gesture inside it at (x,y) (a prompt needs one)
  async function open(p, x = 100, y = 100) {
    const t = await call('fast_tab', { url: `http://127.0.0.1:${PORT}${p}`, background: true, noSnapshot: true });
    const tabId = t.result?.tabId;
    await sleep(800);
    const targets = (await send('Target.getTargets')).result.targetInfos;
    const pt = targets.find((x) => x.type === 'page' && x.url.includes(p));
    const s = sessions.get(pt.targetId);
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, s);
    await send('Input.insertText', { text: 'typed' }, s);
    await sleep(200);
    return { tabId, s };
  }
  const userNav = async (s, url) => { await ev(`location.href = ${JSON.stringify(url)}`, s); await sleep(1200); };
  const tabUrl = async (tabId) => (await call('fast_list', {})).result.find((t) => t.id === tabId)?.url;

  // 0. control: the user's own navigation DOES prompt (proves the rig sees prompts)
  {
    const { s } = await open('/form?c');
    dialogs.length = 0;
    await userNav(s, `http://127.0.0.1:${PORT}/away`);
    check('control: user navigation prompts', dialogs.includes('beforeunload'), JSON.stringify(dialogs));
  }
  // 1. fast_nav away from a page asking all three ways: no prompt, lands
  {
    const { tabId } = await open('/form?n');
    dialogs.length = 0;
    const r = await call('fast_nav', { tabId, url: `http://127.0.0.1:${PORT}/away1` });
    check('fast_nav: no prompt', dialogs.length === 0, JSON.stringify(dialogs));
    check('fast_nav: landed', /away1/.test(r.result?.url || ''), JSON.stringify(r));
  }
  // 2. fast_nav to a #hash (same document): the page keeps its prompt for the user's later nav
  {
    const { tabId, s } = await open('/form?h');
    dialogs.length = 0;
    await call('fast_nav', { tabId, url: `http://127.0.0.1:${PORT}/form?h#sec` });
    check('fast_nav #hash: no prompt', dialogs.length === 0, JSON.stringify(dialogs));
    const st = await ev('!!window.__fastlinkLeave', s);
    check('fast_nav #hash: guard removed from the page', st.result?.result?.value === false, JSON.stringify(st));
    await userNav(s, `http://127.0.0.1:${PORT}/away2`);
    check('fast_nav #hash: user navigation still prompts after', dialogs.includes('beforeunload'), JSON.stringify(dialogs));
  }
  // 3. only an iframe asks (Chromium raises a subframe's prompt only for a same-origin frame)
  {
    const { s } = await open('/frame?c', 100, 220);
    dialogs.length = 0;
    await userNav(s, `http://127.0.0.1:${PORT}/away4`);
    check('control (iframe asks): user navigation prompts', dialogs.includes('beforeunload'), JSON.stringify(dialogs));
  }
  {
    const { tabId } = await open('/frame', 100, 220);
    dialogs.length = 0;
    const r = await call('fast_nav', { tabId, url: `http://127.0.0.1:${PORT}/away3` });
    check('fast_nav (iframe asks): no prompt', dialogs.length === 0, JSON.stringify(dialogs));
    check('fast_nav (iframe asks): landed', /away3/.test(r.result?.url || ''), JSON.stringify(r));
  }
  // 4. fast_close: no prompt, tab gone
  {
    const { tabId } = await open('/form?x');
    dialogs.length = 0;
    await call('fast_close', { tabId });
    await sleep(800);
    check('fast_close: no prompt', dialogs.length === 0, JSON.stringify(dialogs));
    check('fast_close: tab gone', (await tabUrl(tabId)) === undefined);
  }
} catch (e) {
  check('run', false, e.stack);
} finally {
  chrome.kill('SIGKILL');
  const failed = results.filter(([, ok]) => !ok);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
