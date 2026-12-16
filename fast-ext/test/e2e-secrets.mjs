// Manual e2e (not in npm test): node fast-ext/test/e2e-secrets.mjs <fast-ext dir> <chromium binary>
// HO-261216-040317: the in-page overlay showed a password fast_type typed. A typed/filled value never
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
const PORT = 18793, CDP = 9365;
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

const SECRET = 'Hunter2-Zq9!x';
const OTP = '493817';
const PAGE = () => `<!doctype html><html><body><h1>Sign in</h1>
<label for=u>Username</label><input id=u name=user autocomplete=username>
<label for=p>Account password</label><input id=p name=pass type=password autocomplete=current-password>
<label for=s>Visible pw</label><input id=s name=shown type=text autocomplete=current-password>
<label for=n>Choose new pw</label><input id=n name=newpw type=password autocomplete=new-password>
<label for=o>Login code</label><input id=o name=otp type=text inputmode=numeric autocomplete=one-time-code>
<button id=go>Sign in</button></body></html>`;

const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE()); });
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

const udd = mkdtempSync(path.join(tmpdir(), 'fl-secret-'));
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
  await sleep(600);
  const outs = [];
  const run = async (label, action, args) => { const r = await call(null, action, { tabId, ...args }); outs.push([label, JSON.stringify(r)]); return r; };
  await run('fill fields', 'fast_fill', { fields: { Username: 'alice', 'Account password': SECRET, 'Visible pw': SECRET, 'Choose new pw': SECRET, 'Login code': OTP } });
  await run('fill one', 'fast_fill', { match: 'Account password', value: SECRET });
  await run('click pw', 'fast_click', { selector: '#p', noSnapshot: true });
  await run('type pw', 'fast_type', { text: SECRET, clear: true });
  await run('click shown', 'fast_click', { selector: '#s', noSnapshot: true });
  await run('type shown', 'fast_type', { text: SECRET, clear: true });
  await run('click code', 'fast_click', { selector: '#o', noSnapshot: true });
  await run('type code', 'fast_type', { text: OTP, clear: true });
  await run('batch', 'fast_batch', { actions: [{ name: 'fast_fill', args: { match: 'Choose new pw', value: SECRET } }, { name: 'fast_click', args: { selector: '#p' } }, { name: 'fast_type', args: { text: SECRET, clear: true } }] });
  await run('snapshot', 'fast_snapshot', { full: true });
  await run('text', 'fast_text', {});
  const leaks = outs.filter(([, j]) => j.includes(SECRET) || j.includes(OTP));
  check('no result or snapshot carries the password or the code', leaks.length === 0, leaks.map(([l, j]) => l + ': ' + j.slice(0, 300)).join(' | '));
  const snap = outs.find(([l]) => l === 'snapshot')[1];
  check('snapshot reports the fields as filled, masked', (snap.match(/\[masked password\]/g) || []).length >= 4, snap.slice(0, 400));
  // the page really holds them (masking hides, it does not break filling)
  const pageT = (await send('Target.getTargets')).result.targetInfos.find((t) => t.type === 'page' && t.url.includes(String(PORT)));
  const ps = (await send('Target.attachToTarget', { targetId: pageT.targetId, flatten: true })).result.sessionId;
  const vals = (await send('Runtime.evaluate', { expression: "[p.value,s.value,n.value,o.value].join('|')", returnByValue: true }, ps)).result.result.value;
  check('the page fields really hold the secrets (masking hides, it does not block filling)', vals.split('|').every((v) => v === SECRET || v === OTP), vals.split('|').map((v) => v.length).join(','));
  // the overlay (a closed shadow root: CDP pierce reads it) never shows them
  await send('DOM.enable', {}, ps);
  const doc = await send('DOM.getDocument', { depth: -1, pierce: true }, ps);
  const textOf = (n) => (n.nodeValue || '') + ' ' + (n.attributes || []).join(' ') + ' ' + [...(n.children || []), ...(n.shadowRoots || [])].map(textOf).join(' ');
  // only what is inside shadow roots: the overlay (the page's own inputs hold the values, of course)
  const shadows = []; const walk = (n) => { for (const r of n.shadowRoots || []) if (r.shadowRootType !== 'user-agent') shadows.push(r); for (const c of n.children || []) walk(c); }; walk(doc.result.root);
  const all = shadows.map(textOf).join(' ');
  check('the overlay shows the actions', /Typing|Filling|characters/.test(all), all.slice(0, 200));
  const at = (x) => { const i = all.indexOf(x); return i < 0 ? '' : all.slice(Math.max(0, i - 160), i).replace(/\s+/g, ' ') + '<<HERE'; };
  check('the overlay never shows the password or the code', !all.includes(SECRET) && !all.includes(OTP), at(SECRET) + ' || ' + at(OTP));
} catch (e) {
  check('rig', false, e.stack || e);
} finally {
  chrome.kill('SIGKILL');
  srv.close();
  const failed = results.filter(([, ok]) => !ok).length;
  log(`${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
