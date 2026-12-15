// Manual e2e (not in npm test): node fast-ext/test/e2e-select.mjs <fast-ext dir> <chromium binary>
// fb#47 (Papa's mac, 12-15): fast_select_option on native selects in a Charidy (Vue) iframe said
// verified:true while the page kept MM/YYYY. A native pick now sends input+change (as fast_fill
// does) and is verified only if it still shows after a settle (SELECT_HOLD_MS).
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
const PORT = 18794, CDP = 9364;
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

// A Vue-like checkout in a cross-origin iframe (Charidy): each <select> shows its MODEL, and the
// framework re-renders the model back a tick after ANY event. The model listens to `input`
// (v-model style), so a change-only pick was undone; "locked" never takes a pick at all.
const FRAME = `<!doctype html><html><body>
<label for=m>Expiry month</label><select id=m name=cc_expire_month><option value="">MM</option>${Array.from({ length: 12 }, (_, i) => `<option>${String(i + 1).padStart(2, '0')}</option>`).join('')}</select>
<label for=y>Expiry year</label><select id=y name=cc_expire_year><option value="">YYYY</option><option>2027</option><option>2028</option></select>
<label for=l>Locked choice</label><select id=l name=locked><option value="">Pick</option><option>A</option><option>B</option></select>
<p id=out>model m= y=</p>
<script>
const model = { m: '', y: '', l: '' };
const show = () => { document.getElementById('out').textContent = 'model m=' + model.m + ' y=' + model.y; };
for (const el of document.querySelectorAll('select')) {
  el.addEventListener('input', () => { if (el.id !== 'l') model[el.id] = el.value; show(); });
  const rerender = () => setTimeout(() => { el.value = model[el.id]; }, 40);
  el.addEventListener('input', rerender); el.addEventListener('change', rerender);
}
window.model = model;
</script></body></html>`;
const PAGE = (port) => `<!doctype html><html><body><h1>Donate</h1><iframe src="http://localhost:${port}/frame" style="width:600px;height:300px"></iframe></body></html>`;

const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(req.url.startsWith('/frame') ? FRAME : PAGE(PORT)); });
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

const udd = mkdtempSync(path.join(tmpdir(), 'fl-select-'));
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
  await sleep(800);
  const sel = async (field, option) => { const r = await call(null, 'fast_select_option', { tabId, field, option, noSnapshot: true }); return r.result || r; };
  const shown = async () => (await call(null, 'fast_snapshot', { tabId, full: true })).result;

  let r = await sel('Expiry month', '05');
  check('month: verified', r.verified === true, JSON.stringify(r).slice(0, 400));
  r = await sel('Expiry year', '2028');
  check('year: verified', r.verified === true, JSON.stringify(r).slice(0, 400));
  await sleep(200);
  const snap = JSON.stringify(await shown());
  check('the page model holds 05 / 2028 (not MM / YYYY)', snap.includes('model m=05 y=2028'), (snap.match(/model m=[^"\\]*/) || [snap.slice(0, 300)])[0]);
  r = await sel('Locked choice', 'B');
  check('a pick the page reverts is verified:false with a reason', r.verified === false && /not "B"/.test(r.reason || ''), JSON.stringify(r).slice(0, 400));
  r = await call(null, 'fast_fill', { tabId, fields: { 'Expiry month': '07' }, noSnapshot: true });
  check('fast_fill on the same select still works', !r.error, JSON.stringify(r).slice(0, 300));
} catch (e) {
  check('rig', false, e.stack || e);
} finally {
  chrome.kill('SIGKILL');
  srv.close();
  const failed = results.filter(([, ok]) => !ok).length;
  log(`${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
