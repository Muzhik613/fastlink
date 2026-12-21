// Manual e2e (not in npm test): node fast-ext/test/e2e-blankframe.mjs <fast-ext dir> <chromium binary>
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
const PORT = 18803, CDP = 9365;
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
// fb#49 / HO-261221-161502-as9f: Amazon's "Add a credit or debit card" form lives in
// iframe.apx-secure-iframe, a frame WRITTEN BY SCRIPT (no src: about:blank / srcdoc), inside the
// www.amazon.com frame (f182). Variants, each opened by a button after the first read:
//   /blank   top → about:blank frame, form written into it with document.write
//   /dom     top → about:blank frame, form appended with DOM calls a moment later
//   /srcdoc  top → srcdoc frame set by script
//   /sandbox top → sandboxed srcdoc frame (allow-scripts allow-forms: opaque origin)
//   /nested  top → same-origin http frame (like f182) → script-written about:blank frame
const FORM = '<h3>Add a card</h3><label>Card number <input name=addCreditCardNumber autocomplete=cc-number></label><br><label>Name on card <input name=ppw-accountHolderName></label><br><button type=button>Add your card</button>';
const WRITE = (how) => `<script>
function open_() {
  const f = document.createElement('iframe'); f.className = 'apx-secure-iframe'; f.style.cssText = 'width:420px;height:200px;border:1px solid #999';
  ${how === 'sandbox' ? "f.setAttribute('sandbox', 'allow-scripts allow-forms');" : ''}
  document.getElementById('host').appendChild(f);
  ${how === 'srcdoc' || how === 'sandbox' ? `f.srcdoc = ${JSON.stringify('<!doctype html><body>' + FORM + '</body>')};`
    : how === 'dom' ? `setTimeout(() => { const d = f.contentDocument; d.body.innerHTML = ${JSON.stringify(FORM)}; }, 150);`
    : `const d = f.contentDocument; d.open(); d.write(${JSON.stringify('<!doctype html><body>' + FORM + '</body>')}); d.close();`}
}
</script>`;
const PAGE = (how) => `<!doctype html><body><h1>Your wallet</h1><button id=add onclick="open_()">Add a credit or debit card</button><div id=host></div>${WRITE(how)}</body>`;
const NESTED = `<!doctype html><body><h1>Your wallet</h1><iframe id=outer src="/inner" style="width:520px;height:320px;border:0"></iframe></body>`;
const srv = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  if (req.url.startsWith('/inner')) return res.end(PAGE('blank'));
  if (req.url.startsWith('/nested')) return res.end(NESTED);
  const how = req.url.slice(1).split('?')[0];
  res.end(PAGE(how));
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

const udd = mkdtempSync(path.join(tmpdir(), 'fl-blank-'));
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



  const labels = (snap) => JSON.stringify([snap, ...(snap.frames || [])].flatMap((s) => (s.items || []).map((i) => i.label || i.text || i.name || '')));
  for (const how of (process.env.ONLY || 'blank,dom,srcdoc,sandbox,nested').split(',')) {
    const t = await call('fast_tab', { url: `http://127.0.0.1:${PORT}/${how}?${how}`, noSnapshot: true, background: false });
    const tabId = t.tabId;
    await sleep(700);
    await call('fast_snapshot', { tabId });   // the first read walks the page before the card form exists
    const opener = await call('fast_click', { tabId, text: 'Add a credit or debit card', noSnapshot: true });
    await sleep(700);
    const s1 = await call('fast_snapshot', { tabId });
    const L = labels(s1);
    check(`${how}: the card form in the script-written frame is listed`, /Card number/.test(L) && /Name on card/.test(L), L.slice(0, 600) + ' ' + JSON.stringify(s1.frameNotice || '') + ' ' + JSON.stringify(opener).slice(0, 200));
    check(`${how}: listed once, and no "cannot read" notice`, (L.match(/Card number/g) || []).length === 1 && !s1.frameNotice, JSON.stringify(s1.frameNotice || '') + ' ' + L.slice(0, 300));
    const f = await call('fast_fill', { tabId, fields: { 'Name on card': 'Test Name' } });
    check(`${how}: fast_fill reaches a field in it`, !f.error && (f.filled === 1 || f.verified), JSON.stringify(f).slice(0, 500));
    // focus in the frame: fast_type types there, fast_key_press reaches the field (not the <iframe>)
    await call('fast_click', { tabId, text: 'Name on card', noSnapshot: true });
    const ty = await call('fast_type', { tabId, text: 'AB', clear: true });
    check(`${how}: fast_type into the focused field in it`, !ty.error && ty.verified !== false, JSON.stringify(ty).slice(0, 400));
    const kp = await call('fast_key_press', { tabId, key: 'Backspace', noSnapshot: true });
    check(`${how}: fast_key_press lands on the field in it`, !kp.error && kp.edited === true && !/iframe/i.test(JSON.stringify(kp.target || '')), JSON.stringify(kp).slice(0, 400));
    const c = await call('fast_fill', { tabId, fields: { 'Name on card': '' } });
    check(`${how}: and clears it`, !c.error && c.verified !== false, JSON.stringify(c).slice(0, 300));
  }
} catch (e) {
  check('run', false, e.stack || e);
} finally {
  chrome.kill('SIGKILL');
  const failed = results.filter(([, ok]) => !ok);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
