// Manual e2e (not in npm test): node fast-ext/test/e2e-undrawn.mjs <fast-ext dir> <chromium binary>
// Job 2349 (GlassesUSA, 12-29 21:30): @primer-io/primer-js mounts its card iframes after one
// requestAnimationFrame, which never fires in a tab nobody sees; no read listed them until a fast_screenshot
// had drawn the tab (drawTab.js). Every tab here is opened in the background.
// /now: mounts at load; /late: the component arrives 2 s after the load; /two: needs two frames, one after the
// other; /plain: no web component. Each hosted frame also holds an off-page autofill copy of another field.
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
if (!CHROME) { console.error('usage: node e2e-undrawn.mjs <fast-ext dir> <chromium binary>'); process.exit(2); }
const PORT = Number(process.env.PORT || 18871), CDP = PORT + 1;
const OUT = process.env.OUT || tmpdir();
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);


const HOSTED = `<!doctype html><html><body style="margin:0;overflow:hidden"><script>
const f = new URLSearchParams(location.search).get('f'), L = { num: 'Card number', exp: 'Expiry date' };
document.body.innerHTML = '<span style="position:absolute;right:0">' + L[f] + '</span><input id=' + f + ' aria-label="' + L[f] + '" style="width:280px;height:34px">' +
  '<input name=cardSecurityCode autocomplete=cc-csc tabindex=-1 aria-hidden=true style="position:absolute;left:-1000%;width:100px;height:20px">';
const i = document.getElementById(f); if (f === 'exp') i.addEventListener('input', () => { const d = i.value.replace(/\\D/g, ''); i.value = d.length > 2 ? d.slice(0, 2) + ' / ' + d.slice(2) : d; });
</script></body></html>`;
const PAGE = (kind) => `<!doctype html><html><body><h1>Checkout ${kind}</h1><label>Email <input id=email></label><div id=slot></div>
<script>window.vis = []; document.addEventListener('visibilitychange', () => window.vis.push(document.visibilityState)); window.raf = 0;
(function tick() { requestAnimationFrame(() => { window.raf++; tick(); }); })();   // frames drawn so far
const mount = (r) => { r.innerHTML = ['num', 'exp'].map((n) => '<div style="height:50px"><iframe src="http://sdk.primer.io:${PORT}/hosted-input?f=' + n + '" style="width:300px;height:40px;border:0"></iframe></div>').join(''); };
customElements.define('primer-card', class extends HTMLElement { connectedCallback() { const r = this.attachShadow({ mode: 'open' });
  r.innerHTML = '<p>Card</p>';
  requestAnimationFrame(() => { if (${kind === 'two'}) { r.innerHTML = '<p>Card</p><i></i>'; setTimeout(() => requestAnimationFrame(() => mount(r)), 20); } else mount(r); }); } });
const add = () => { document.getElementById('slot').innerHTML = '<primer-card></primer-card>'; };
if (${kind === 'late'}) setTimeout(add, 2000); else if (${kind !== 'plain'}) add();
</script></body></html>`;
const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' });
  res.end(req.url.startsWith('/hosted-input') ? HOSTED : PAGE(req.url.slice(1).split('?')[0])); });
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

const udd = mkdtempSync(path.join(tmpdir(), 'fl-undrawn-'));
const chrome = spawn(CHROME, [`--user-data-dir=${udd}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`, `--remote-debugging-port=${CDP}`,
  ...(process.env.HEADFUL ? [] : ['--headless=new']), '--no-sandbox', '--host-resolver-rules=MAP sdk.primer.io 127.0.0.1, MAP web.whatsapp.com 127.0.0.1', '--disable-features=LocalNetworkAccessChecks', '--no-first-run', '--no-default-browser-check', '--window-size=1280,900', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });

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




  const labels = (snap) => (snap.frames || []).flatMap((f) => (f.items || []).map((i) => i.label || i.name || i.text || i.tag));
  let nTab = 0;
  const open = async (kind, args = {}, host = '127.0.0.1') => { const q = `bg${++nTab}x`, t0 = Date.now(); const t = await call('fast_tab', { url: `http://${host}:${PORT}/${kind}?${q}`, background: true, ...args }); const ms = Date.now() - t0; await sleep(300); return { t, ms, tabId: t.tabId, s: await pageSess(`/${kind}?${q}`) }; };
  // Chrome slows the timers of a hidden tab, so the late component is waited for, not timed
  const arrived = (s) => until(() => ev("!!document.querySelector('primer-card')", s));
  const active = async () => ev("chrome.tabs.query({ active: true }).then((t) => t.map((x) => x.id).join())", optSess);
  const before = await active();
  {
    const { t, ms, tabId, s } = await open('now');
    log('landing took', ms, 'ms; page saw', await ev('JSON.stringify([window.vis, window.raf, document.visibilityState])', s));
    check('rig: the tab is hidden', (await ev('document.visibilityState', s)) === 'hidden');
    check('/now: the landing read already lists both card frames', labels(t.snapshot || {}).join() === 'Card number,Expiry date', JSON.stringify(t).slice(0, 900));
    const snap = await call('fast_snapshot', { tabId });
    check('/now: fast_snapshot lists them, without the off-page autofill copies', labels(snap).join() === 'Card number,Expiry date', JSON.stringify(snap).slice(0, 900));
    const n = await ev('window.raf', s);
    await call('fast_snapshot', { tabId }); await call('fast_snapshot', { tabId });
    check('/now: an unchanged page is not drawn again', n > 0 && (await ev('window.raf', s)) === n, `${n} → ${await ev('window.raf', s)}`);
    const f = await call('fast_fill', { tabId, fields: { 'Card number': '4111111111111111', 'Expiry date': '1230' }, noSnapshot: true });
    check('/now: fast_fill, expiry "1230" shown as "12 / 30" is verified', f.verified === true && f.filled === 2 && !/4111/.test(JSON.stringify(f)), JSON.stringify(f).slice(0, 900));
  }
  {
    const { tabId, s } = await open('late');
    await arrived(s);
    const snap = await call('fast_snapshot', { tabId });
    check('/late: a component that came after the landing is drawn at the next read', labels(snap).length === 2, JSON.stringify(snap).slice(0, 700));
  }
  {
    const { tabId, s } = await open('late', { noSnapshot: true });
    await arrived(s);
    const f = await call('fast_fill', { tabId, match: 'Card number', value: '4111111111111111', noSnapshot: true });
    check('/late: fast_fill without a read first', !f.error && f.verified === true, JSON.stringify(f).slice(0, 700));
  }
  {
    const { tabId } = await open('two');
    const snap = await call('fast_snapshot', { tabId });
    check('/two: a component that needs two frames', labels(snap).length === 2, JSON.stringify(snap).slice(0, 700));
  }
  {
    const { tabId, s, ms } = await open('plain');
    log('plain landing took', ms, 'ms');
    const n = await ev('window.raf', s);
    await ev("document.getElementById('slot').innerHTML = '<p>one more line</p>'", s);
    await sleep(100);
    await call('fast_snapshot', { tabId });
    check('/plain: drawn once at the landing, not again for an ordinary change', n > 0 && (await ev('window.raf', s)) === n, `${n} → ${await ev('window.raf', s)}`);
  }
  {
    const { tabId } = await open('late', { noSnapshot: true });
    const w = await call('fast_wait', { tabId, text: 'Expiry date', timeoutMs: 6000 });
    const w2 = await call('fast_wait', { tabId, text: 'never there', timeoutMs: 1500 });
    check('/late: a wait for the card field finds it', !w.error && w.inFrame === true || /Expiry/.test(JSON.stringify(w.found || '')), JSON.stringify([w, w2]).slice(0, 700));
  }
  {
    const { tabId, s } = await open('now', {}, 'web.whatsapp.com');
    void s;
    const w = (await send('Target.getTargets')).result.targetInfos.find((x) => x.type === 'page' && x.url.includes('web.whatsapp.com'));
    const ws2 = (await send('Target.attachToTarget', { targetId: w.targetId, flatten: true })).result.sessionId;
    await call('fast_snapshot', { tabId }); await call('fast_snapshot', { tabId, frame: 'sdk.primer.io' });
    check('a chat site is never drawn: it never sees itself visible', (await ev('window.vis.length + window.raf', ws2)) === 0, await ev('JSON.stringify([window.vis, window.raf])', ws2));
  }
  check('the user\'s own tab stayed in front', (await active()) === before, `${before} → ${await active()}`);
} catch (e) {
  check('run', false, e.stack || e);
} finally {
  chrome.kill('SIGKILL');
  const failed = results.filter(([, ok]) => !ok);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
