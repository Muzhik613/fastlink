// Manual e2e (not in npm test): node fast-ext/test/e2e-handoff.mjs <fast-ext dir> <chromium binary>
// HO-261220-152002-fc2h (mac-2, eBay sign-in): a hand-off on a tab in the BACKGROUND recorded two
// taps, but the hCaptcha checkbox (a cross-origin iframe) never ticked. This drives the real
// hCaptcha demo with hCaptcha's always-pass TEST sitekey (no challenge to solve: a tick on the
// checkbox passes), and taps the checkbox through handoff_frame / handoff_tap exactly as the
// phone page does, once with the tab in front and once with another tab in front.
// Pass = the page's h-captcha-response token is filled. Run headful (xvfb-run) for real
// background-tab behaviour: HEADFUL=1 xvfb-run -a node fast-ext/test/e2e-handoff.mjs ...
// MODES=front,back,min,drag picks runs; ZOOM=1.5 sets the browser zoom (look at the saved
// handoff-*-before.jpg in OUT: it must show the checkbox); REAL=1 uses the real sitekey.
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
const PORT = 18799, CDP = 9361;
// REAL=1: the demo's own (real) sitekey; a tap that lands opens hCaptcha's image challenge (a
// second, large hCaptcha frame). Nothing is solved: the run only looks for that frame.
const REAL = !!process.env.REAL;
const DEMO = REAL ? 'https://accounts.hcaptcha.com/demo?x=1' : 'https://accounts.hcaptcha.com/demo?sitekey=10000000-ffff-ffff-ffff-000000000001';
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
const srv = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  if (req.url.startsWith('/puzzle')) return res.end(PUZZLE);
  res.end(`<!doctype html><body><h1>Sign in</h1><iframe title="captcha challenge" src="http://localhost:${PORT}/puzzle" style="position:absolute;left:100px;top:150px;width:400px;height:200px;border:0"></iframe>
<script>window.dropped = null; addEventListener('message', (e) => { window.dropped = e.data; });</script></body>`);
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

const udd = mkdtempSync(path.join(tmpdir(), 'fl-handoff-'));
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

  for (const mode of (process.env.MODES || 'front,back,drag').split(',')) {
    const tag = `fl=${mode}`;
    if (mode === 'drag') {
      // a background tab again: the drag must bring it to the front and land inside the frame
      const t = await call('fast_tab', { url: `http://127.0.0.1:${PORT}/drag?${tag}`, noSnapshot: true, background: false });
      const s = await pageSess(tag);
      await sleep(1000);
      const o = await send('Target.createTarget', { url: 'about:blank#front2' });
      await send('Page.bringToFront', {}, (await send('Target.attachToTarget', { targetId: o.result.targetId, flatten: true })).result.sessionId);
      await sleep(1000);
      const f = await call('handoff_frame', { tabId: t.tabId });
      check('drag: the puzzle frame is found', f.found && f.crop, JSON.stringify(f).slice(0, 300));
      // piece centre (frame 120,170 + 40) → 200 px right, 100 px down, as the relay maps a phone path
      const pts = [[140, 190], [200, 220], [340, 290]].map(([x, y]) => ({ x, y }));
      const t0 = Date.now();
      const d = await call('handoff_drag', { tabId: t.tabId, points: pts });
      log('drag', Date.now() - t0, 'ms', JSON.stringify(d));
      const ok = await until(async () => !!(await ev('window.dropped && 1', s)), 5000);
      const dropped = await ev('window.dropped', s);
      check('drag: the piece is dropped where the person let go (cross-origin frame, tab was in the background)', ok && dropped.left === 220 && dropped.top === 120, JSON.stringify({ dropped, d }));
      check('drag: the tab is in front now', (await ev('document.visibilityState', s)) === 'visible');
      continue;
    }
    const t = await call('fast_tab', { url: `${DEMO}&${tag}`, noSnapshot: true, background: false });
    const tabId = t.tabId;
    const s = await pageSess(tag);
    await until(async () => (await ev(`!!document.querySelector('iframe[src*="hcaptcha"]') && document.querySelector('iframe[src*="hcaptcha"]').getBoundingClientRect().height > 50`, s)), 20000);
    await sleep(2500);   // the checkbox frame renders its widget
    if (mode === 'min') {
      const pt = (await send('Target.getTargets')).result.targetInfos.find((x) => x.type === 'page' && x.url.includes(tag));
      const w = (await send('Browser.getWindowForTarget', { targetId: pt.targetId })).result.windowId;
      await send('Browser.setWindowBounds', { windowId: w, bounds: { windowState: 'minimized' } });
      await sleep(1500);
    }
    if (mode === 'back') {
      // another tab in front of it in the same window, the way the person was on another tab
      const o = await send('Target.createTarget', { url: 'about:blank#front' });
      const os = (await send('Target.attachToTarget', { targetId: o.result.targetId, flatten: true })).result.sessionId;
      await send('Page.bringToFront', {}, os);
      await sleep(1500);
    }
    if (process.env.ZOOM) { await ev(`chrome.tabs.setZoom(${tabId}, ${Number(process.env.ZOOM)}).then(() => 1)`, optSess); await sleep(1500); }
    log(mode, 'visibility', await ev('document.visibilityState', s));
    const f = await call('handoff_frame', { tabId });
    if (f.dataUrl) writeFileSync(path.join(OUT, `handoff-${mode}-before.jpg`), Buffer.from(f.dataUrl.split(',')[1], 'base64'));
    log(mode, 'frame', JSON.stringify({ found: f.found, crop: f.crop, error: f.error }));
    if (!f.crop) { check(`${mode}: challenge found`, false, JSON.stringify(f)); continue; }
    // the checkbox sits ~30 px from the frame's left edge, vertically centred (the person taps it)
    const box = await ev(`(() => { const r = document.querySelector('iframe[src*="hcaptcha"]').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`, s);
    const fx = (box.x + 30 - f.crop.x) / f.crop.w, fy = (box.y + box.h / 2 - f.crop.y) / f.crop.h;
    const x = Math.round(f.crop.x + fx * f.crop.w), y = Math.round(f.crop.y + fy * f.crop.h);   // the relay's mapping
    const t0 = Date.now();
    const tap = await call('handoff_tap', { tabId, x, y });
    const ms = Date.now() - t0;
    log(mode, 'tap', ms, 'ms', JSON.stringify(tap));
    check(`${mode}: the tap brings the tab to the front and lands at once (${ms} ms)`, ms < 1500 && (await ev('document.visibilityState', s)) === 'visible', JSON.stringify(tap));
    const ok = await until(async () => REAL
      ? (await ev(`[...document.querySelectorAll('iframe[src*="hcaptcha"]')].some((f) => f.getBoundingClientRect().height > 200 && getComputedStyle(f.parentElement.parentElement).visibility !== 'hidden')`, s))
      : !!(await ev(`document.querySelector('[name="h-captcha-response"]')?.value || ''`, s)), 8000);
    const f2 = await call('handoff_frame', { tabId });
    if (f2.dataUrl) writeFileSync(path.join(OUT, `handoff-${mode}-after.jpg`), Buffer.from(f2.dataUrl.split(',')[1], 'base64'));
    check(`${mode}: a tap on the checkbox ticks it (token filled)`, ok, JSON.stringify({ tap, vis: await ev('document.visibilityState', s) }));
  }
} catch (e) {
  check('run', false, e.stack || e);
} finally {
  chrome.kill('SIGKILL');
  const failed = results.filter(([, ok]) => !ok);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
