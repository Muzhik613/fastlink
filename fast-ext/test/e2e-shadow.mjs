// Manual e2e (not in npm test): node fast-ext/test/e2e-shadow.mjs <fast-ext dir> <chromium binary>
// HO-261221-143918-zjt8 / fb#48: on Chase's "Confirm your identity" step fast_snapshot read
// count:0, though the same page read fine at 14:27. Two gaps: mutations inside shadow roots never
// reached the index's observer, and after 15 s without a tool call the observer is idle-suspended
// and re-armed WITHOUT catching up, so a view that changed meanwhile was never indexed.
import { createRequire } from 'node:module';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(new URL('../../fastlink-relay/package.json', import.meta.url));
const { WebSocketServer } = require('ws');

const EXT = path.resolve(process.argv[2] || new URL('..', import.meta.url).pathname);
const CHROME = process.argv[3];
if (!CHROME) { console.error('usage: node e2e-handoff.mjs <fast-ext dir> <chromium binary>'); process.exit(2); }
const PORT = 18801, CDP = 9363;
const OUT = process.env.OUT || tmpdir();
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

// /drag: a "drag the piece" puzzle in a cross-origin frame (localhost inside 127.0.0.1), moved
// with mouse events only; the frame posts where the piece was dropped.
const PUZZLE = `<!doctype html><html><body style="margin:0;background:#eee">
<div id=p style="position:absolute;left:20px;top:20px;width:40px;height:40px;background:#c33"></div>
<script>const p = document.getElementById('p'); let d = null;
p.addEventListener('mousedown', (e) => { d = { x: e.clientX - p.offsetLeft, y: e.clientY - p.offsetTop }; });
addEventListener('mousemove', (e) => { if (d && e.buttons === 1) { p.style.left = (e.clientX - d.x) + 'px'; p.style.top = (e.clientY - d.y) + 'px'; } });
addEventListener('mouseup', () => { if (d) parent.postMessage({ left: p.offsetLeft, top: p.offsetTop }, '*'); d = null; });</script></body></html>`;
// A Chase-like SPA (fb#48, secure.chase.com #/caas "Confirm your identity"): web components
// (mds-list-item / mds-button) render their anchors into shadow roots ASYNCHRONOUSLY after they
// are connected (Lit-style), and the view changes without a page load.
const CAAS = `<!doctype html><html><body><div id=app><h2>Sign in</h2><label>Username <input id=u></label><button id=signin>Sign in</button></div>
<script>
window.clicked = null;
class MdsListItem extends HTMLElement {
  connectedCallback() {
    const r = this.shadowRoot || this.attachShadow({ mode: 'open' });
    setTimeout(() => { r.innerHTML = '<a href="#" part=link style="display:block;padding:12px;border:1px solid #999;width:300px"><span>' + this.getAttribute('label') + '</span> <small>' + (this.getAttribute('hint') || '') + '</small></a>';
      r.querySelector('a').addEventListener('click', (e) => { e.preventDefault(); window.clicked = this.id === 'OTP_SMS' ? 'sms' : this.id; }); }, 50);
  }
}
class MdsButton extends HTMLElement {
  connectedCallback() { const r = this.attachShadow({ mode: 'open' }); setTimeout(() => { r.innerHTML = '<button>' + this.getAttribute('text') + '</button>'; }, 80); }
}
customElements.define('mds-list-item', MdsListItem);
customElements.define('mds-button', MdsButton);
window.go = () => { document.getElementById('app').innerHTML = '<h1>Confirm your identity</h1><mds-list-item id=OTP_SMS label="Get a text" hint="We will text a one-time code"></mds-list-item><mds-button id=cancelButton text=Cancel></mds-button>'; };
// the tag is in the page before its class is defined (a lazy-loaded bundle): it upgrades later
window.goLate = () => { document.getElementById('app').innerHTML = '<h1>Confirm your identity</h1><mds-late-item id=OTP_SMS label="Get a text"></mds-late-item>';
  setTimeout(() => customElements.define('mds-late-item', class extends MdsListItem {}), 400); };
window.rerender = () => { const r = document.getElementById('OTP_SMS').shadowRoot; r.innerHTML = '<a href="#" style="display:block;padding:12px;width:300px">Call me instead</a>'; };
</script></body></html>`;
// /framed: the sign-in lives in a same-origin frame (filled with frame:"logonbox"), the identity step is
// then drawn in the top page and the frame is left empty.
const FRAMED = CAAS.replace('<div id=app><h2>Sign in</h2><label>Username <input id=u></label><button id=signin>Sign in</button></div>',
  '<div id=app><iframe id=lb src="/logonbox" style="width:420px;height:200px;border:0"></iframe></div>')
  .replace("window.go = () => { document.getElementById('app').innerHTML =", "window.go = () => { document.getElementById('lb').contentDocument.body.innerHTML = ''; document.getElementById('app').insertAdjacentHTML('beforeend', ").replace(`</mds-button>'; };`, `</mds-button>'); };`);
const LOGON = '<!doctype html><body><h2>Sign in</h2><label>Username <input id=u></label><button>Sign in</button></body>';
const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(req.url.startsWith('/logonbox') ? LOGON : req.url.startsWith('/framed') ? FRAMED : CAAS); });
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
  pending.set(id, (m) => res(m.result ?? m));
  ws.send(JSON.stringify({ type: 'call', id, action, args }));
  setTimeout(() => rej(new Error('timeout ' + action)), ms);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(200); } return false; };

let cdp, cid = 0;
const cpend = new Map(), sessions = new Map(), results = [];
const send = (method, params = {}, sessionId) => new Promise((r) => { const id = ++cid; cpend.set(id, r); cdp.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });
const check = (name, ok, detail = '') => { results.push([name, ok]); log(ok ? 'PASS' : 'FAIL', name, ok ? '' : String(detail).slice(0, 1500)); };
const ev = async (expression, s) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, s)).result?.result?.value;

const udd = mkdtempSync(path.join(tmpdir(), 'fl-shadow-'));
const chrome = spawn(CHROME, [`--user-data-dir=${udd}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`, `--remote-debugging-port=${CDP}`,
  ...(process.env.HEADFUL ? [] : ['--headless=new']), '--no-sandbox', '--no-first-run', '--no-default-browser-check', '--window-size=1280,900', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });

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
    if (m.method === 'Target.attachedToTarget') { sessions.set(m.params.targetInfo.targetId, m.params.sessionId); send('Runtime.runIfWaitingForDebugger', {}, m.params.sessionId); }
  });
  await send('Target.setDiscoverTargets', { discover: true });
  const opt = await send('Target.createTarget', { url: `chrome-extension://${extId}/options.html` });
  const optSess = (await send('Target.attachToTarget', { targetId: opt.result.targetId, flatten: true })).result.sessionId;
  await sleep(1500);
  await ev(`chrome.storage.local.set({ deviceToken: 'tok', relayWssUrl: 'ws://127.0.0.1:${PORT}/ext', relayEnabled: true }).then(() => 1)`, optSess);
  await ev("chrome.runtime.sendMessage({type:'fastlink:relay-paired'})", optSess);
  if (!(await until(() => ws && hellos.length, 45000))) throw new Error('extension never dialed');

  async function pageSess(tag) {
    const targets = (await send('Target.getTargets')).result.targetInfos;
    const pt = targets.find((x) => x.type === 'page' && x.url.includes(tag));
    if (!pt) return null;
    let s = sessions.get(pt.targetId);
    if (!s) { s = (await send('Target.attachToTarget', { targetId: pt.targetId, flatten: true })).result.sessionId; sessions.set(pt.targetId, s); }
    return s;
  }


  const URL0 = `http://127.0.0.1:${PORT}/caas`;
  const labels = (snap) => JSON.stringify([...(snap.items || []), ...(snap.content || [])].map((i) => i.text || i.label || ''));
  async function scenario(name, idleMs) {
    const t = await call('fast_tab', { url: `${URL0}?${name}`, noSnapshot: true, background: false });
    const tabId = t.tabId;
    const s = await pageSess(name);
    const before = await call('fast_snapshot', { tabId });
    check(`${name}: sign-in view read`, /Sign in/.test(labels(before)), labels(before));
    if (idleMs) await sleep(idleMs);
    await ev('go()', s);                      // the SPA moves to "Confirm your identity"
    await sleep(600);
    const after = await call('fast_snapshot', { tabId });
    const L = labels(after);
    check(`${name}: shadow-DOM options read after the view changed (count ${after.count})`, /Get a text/.test(L) && /Cancel/.test(L) && !/Sign in/.test(L), L);
    const c = await call('fast_click', { tabId, text: 'Get a text', noSnapshot: true });
    check(`${name}: fast_click "Get a text" reaches the anchor in the shadow root`, (await ev('window.clicked', s)) === 'sms', JSON.stringify(c).slice(0, 400));
    await ev('rerender()', s);                // the component swaps its anchor inside the same shadow root
    await sleep(300);
    const again = await call('fast_snapshot', { tabId });
    check(`${name}: a re-render inside a shadow root is read`, /Call me instead/.test(labels(again)), labels(again));
  }
  {
    const t = await call('fast_tab', { url: `${URL0}?late`, noSnapshot: true, background: false });
    const s = await pageSess('late');
    await call('fast_snapshot', { tabId: t.tabId });
    await ev('goLate()', s);
    await sleep(100);
    await call('fast_snapshot', { tabId: t.tabId });   // indexed before the element upgraded
    await sleep(800);
    const snap = await call('fast_snapshot', { tabId: t.tabId });
    check('late: a component that upgrades after it was indexed is read', /Get a text/.test(labels(snap)), labels(snap));
  }
  {
    const t = await call('fast_tab', { url: `http://127.0.0.1:${PORT}/framed?fr`, noSnapshot: true, background: false });
    const s = await pageSess('framed?fr');
    await sleep(800);
    const f0 = await call('fast_snapshot', { tabId: t.tabId, frame: 'logonbox' });
    check('framed: the sign-in frame is read with frame:"logonbox"', /Sign in/.test(labels(f0)), JSON.stringify(f0).slice(0, 300));
    await ev('go()', s);
    await sleep(600);
    const f1 = await call('fast_snapshot', { tabId: t.tabId, frame: 'logonbox' });
    check('framed: the now-empty frame read says the controls are in the page itself', /Get a text/.test(f1.hint || '') && /without frame/.test(f1.hint || ''), JSON.stringify(f1).slice(0, 500));
    const all = await call('fast_snapshot', { tabId: t.tabId });
    check('framed: without frame, "Get a text" is listed', /Get a text/.test(labels(all)), labels(all));
  }
  await scenario('live', 0);
  await scenario('idle', Number(process.env.IDLE_MS || 16000));   // past page.js IDLE_MS (15 s): the observer was idle-suspended
} catch (e) {
  check('run', false, e.stack || e);
} finally {
  chrome.kill('SIGKILL');
  const failed = results.filter(([, ok]) => !ok);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
