// Manual e2e (not in npm test): node fast-ext/test/e2e-leave.mjs <fast-ext dir> <chromium binary>
// fb#42: a page with unsaved state asks for a "Leave site?" (beforeunload) prompt. FastLink's own
// fast_nav / fast_close must get past it (FastLink answers "Leave" itself); the user's own
// navigation must still be held by it (control), also right after a FastLink nav. This rig never
// answers a prompt during a check: a FastLink move that lands proves FastLink answered it, a user
// navigation still on the old page proves nobody did. Pages ask every way: preventDefault,
// returnValue, onbeforeunload returning a string, a same-origin iframe, and (/wa, the WhatsApp Web
// case that beat 0.4.53's page patch) a listener added late that calls a preventDefault saved from
// Event.prototype. /btn (Teams, alex-mac 20:20): an in-page button FastLink clicks makes the page
// navigate itself 500 ms later.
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
const WA = `<!doctype html><html><body><h1>Chats</h1><input id=u aria-label=Message style="width:400px;height:60px">
<script>const pd = Event.prototype.preventDefault;
setTimeout(() => addEventListener('beforeunload', (e) => { pd.call(e); }), 300);</script></body></html>`;
const BTN = `<!doctype html><html><body><h1>Teams</h1><input id=u aria-label=Message style="width:400px;height:60px">
<button id=cal style="width:200px;height:60px" onclick="setTimeout(() => { location.href = '/away6' + location.search; }, 500)">Calendar</button>
<script>addEventListener('beforeunload', (e) => { e.preventDefault(); });</script></body></html>`;
const INNER = `<!doctype html><html><body style="margin:0"><input id=i style="width:400px;height:200px">
<script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = 'x'; });</script></body></html>`;

const srv = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  if (req.url.startsWith('/inner')) return res.end(INNER);
  if (req.url.startsWith('/frame')) return res.end(FORM('frame'));
  if (req.url.startsWith('/form')) return res.end(FORM('page'));
  if (req.url.startsWith('/wa')) return res.end(WA);
  if (req.url.startsWith('/btn')) return res.end(BTN);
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
    if (m.method === 'Page.javascriptDialogOpening') dialogs.push({ type: m.params.type, sessionId: m.sessionId });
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
  // the user's own navigation: fired, not awaited (it blocks while a prompt is up)
  const userNav = async (s, url) => { send('Runtime.evaluate', { expression: `location.href = ${JSON.stringify(url)}` }, s); await sleep(1500); };
  const tabUrl = async (tabId) => (await call('fast_list', {})).result.find((t) => t.id === tabId)?.url;
  const prompted = () => dialogs.some((d) => d.type === 'beforeunload');
  // after a check: answer whatever is still up so the next case starts clean
  const clear = async () => { for (const d of dialogs.splice(0)) await send('Page.handleJavaScriptDialog', { accept: true }, d.sessionId); await sleep(300); };
  const U = (p) => `http://127.0.0.1:${PORT}${p}`;

  // 0. control: the user's own navigation is held by the prompt (and the rig sees it)
  {
    const { tabId, s } = await open('/form?c');
    await userNav(s, U('/away0'));
    check('control: user navigation held by the prompt', prompted() && /form\?c/.test(await tabUrl(tabId)), JSON.stringify([dialogs.map((d) => d.type), await tabUrl(tabId)]));
    await clear();
  }
  // 1. fast_nav away from a page asking every way: lands (FastLink answered)
  {
    const { tabId, s } = await open('/form?n');
    const r = await call('fast_nav', { tabId, url: U('/away1'), waitMs: 6000 });
    check('fast_nav: lands past the prompt', /away1/.test(r.result?.url || ''), JSON.stringify(r).slice(0, 300));
    await clear();
    // right after: the user's own navigation on the next page is held again (FastLink stopped answering)
    await call('fast_nav', { tabId, url: U('/form?n2'), waitMs: 6000 });
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: 100, y: 100, button: 'left', clickCount: 1 }, s);
    await clear();
    const s2 = sessions.get((await send('Target.getTargets')).result.targetInfos.find((x) => x.type === 'page' && x.url.includes('/form?n2'))?.targetId) || s;
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: 100, y: 100, button: 'left', clickCount: 1 }, s2);
    await userNav(s2, U('/away1b'));
    check('after fast_nav: user navigation held again', prompted() && /form\?n2/.test(await tabUrl(tabId)), JSON.stringify([dialogs.map((d) => d.type), await tabUrl(tabId)]));
    await clear();
  }
  // 2. WhatsApp-style page (late listener, saved Event.prototype.preventDefault)
  {
    const { tabId, s } = await open('/wa?c');
    await sleep(400);
    await userNav(s, U('/away2c'));
    check('control (/wa): user navigation held', prompted() && /wa\?c/.test(await tabUrl(tabId)), JSON.stringify([dialogs.map((d) => d.type), await tabUrl(tabId)]));
    await clear();
  }
  {
    const { tabId } = await open('/wa');
    await sleep(400);
    const r = await call('fast_nav', { tabId, url: U('/away2'), waitMs: 6000 });
    check('fast_nav (/wa): lands past the prompt', /away2/.test(r.result?.url || ''), JSON.stringify(r).slice(0, 300));
    await clear();
  }
  // 3. only a same-origin iframe asks (Chromium never raises a cross-origin subframe's prompt)
  {
    const { tabId } = await open('/frame', 100, 220);
    const r = await call('fast_nav', { tabId, url: U('/away3'), waitMs: 6000 });
    check('fast_nav (iframe asks): lands past the prompt', /away3/.test(r.result?.url || ''), JSON.stringify(r).slice(0, 300));
    await clear();
  }
  // 3b. an in-page click that makes the page navigate a moment later (Teams' Calendar button)
  {
    const { tabId, s } = await open('/btn?c');
    // control: the user's own click on it is held by the prompt
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: 520, y: 105, button: 'left', clickCount: 1 }, s);
    await sleep(1500);
    check('control (/btn): user click held by the prompt', prompted() && /btn\?c/.test(await tabUrl(tabId)), JSON.stringify([dialogs.map((d) => d.type), await tabUrl(tabId)]));
    await clear();
  }
  {
    const { tabId } = await open('/btn?f');
    const r = await call('fast_click', { tabId, text: 'Calendar', noSnapshot: true });
    await sleep(1500);
    check('fast_click (/btn): the page navigated past the prompt', /away6/.test(await tabUrl(tabId)), JSON.stringify([r, await tabUrl(tabId)]).slice(0, 300));
    await clear();
    // after the grace period the debugger is off the tab again
    await sleep(3500);
    // (the extension can hold one session per tab: a second attach from its own page is refused while
    // the service worker still holds it)
    const att = await ev(`chrome.debugger.attach({ tabId: ${tabId} }, '1.3').then(() => chrome.debugger.detach({ tabId: ${tabId} }).then(() => 'free'), (e) => 'held: ' + e.message)`, optSess);
    check('fast_click (/btn): debugger detached after the action', att.result?.result?.value === 'free', JSON.stringify(att.result?.result?.value));
  }
  // 4. fast_close: the tab is gone
  {
    const { tabId } = await open('/form?x');
    const r = await call('fast_close', { tabId });
    await sleep(800);
    check('fast_close: tab gone', (await tabUrl(tabId)) === undefined, JSON.stringify(r).slice(0, 300));
    await clear();
  }
  // (Not covered: a prompt already up before FastLink acts on the tab, e.g. the user's own
  // navigation left unanswered. FastLink's debugger session is not on the tab then, so Chrome
  // never reports that dialog to it, and the tab stays held until someone clicks.)
} catch (e) {
  check('run', false, e.stack);
} finally {
  chrome.kill('SIGKILL');
  const failed = results.filter(([, ok]) => !ok);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
