// Manual e2e (not in npm test): node fast-ext/test/e2e-secretref.mjs <fast-ext dir> <chromium binary>
// fast_fill with a stored secret (docs/SECRET-FILL.md), sealed by the helper's own secrets.js: filled only on
// its own origin and into its own kind of field, in the page or a cross-origin frame; the value is in no result.
import { createRequire } from 'node:module';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sealSecret } from '../../fast-dxt/server/secrets.js';
const require = createRequire(new URL('../../fastlink-relay/package.json', import.meta.url));
const { WebSocketServer } = require('ws');

const EXT = path.resolve(process.argv[2] || new URL('..', import.meta.url).pathname);
const CHROME = process.argv[3];
if (!CHROME) { console.error('usage: node --import ./fastlink-relay/test/register.mjs e2e-secretref.mjs <fast-ext dir> <chromium binary>'); process.exit(2); }
const PORT = 18811, CDP = 9373;
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

const PW = 'Zq9!x "Hunter" & 2';
const HERE = `http://127.0.0.1:${PORT}`, FRAME = `http://localhost:${PORT}`;
const FORM = `<form onsubmit="event.preventDefault(); fetch('/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pw: p.value }) })">
<label for=u>User ID</label><input id=u name=userid><br><label for=p>Password</label><input id=p name=pass type=password><br>
<label for=c>Comments</label><input id=c name=comments><br><button id=go>Sign in</button></form>
<button id=show type=button onclick="p.type='text'">Reveal</button><button id=echo type=button onclick="document.getElementById('out').textContent='you typed ' + p.value">Echo</button><div id=out></div>`;
// the top page records every argument FastLink's page script is given: a hostile page could
const SPY = `<script>window.spied = []; setInterval(() => { const f = window.__fastlink; if (f && f.run && !f.run.spy) { const o = f.run; f.run = (a, b) => { spied.push(JSON.stringify([a, b])); return o(a, b); }; f.run.spy = true; } }, 5);</script>`;
const PAGE = (url) => '<!doctype html><html><body><h1>Sign in</h1>' + (url.startsWith('/framed') ? SPY + `<iframe src="${FRAME}/inner" style="width:600px;height:400px"></iframe>` : FORM) + '</body></html>';

const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE(req.url)); });
const wss = new WebSocketServer({ noServer: true });
srv.on('upgrade', (req, sock, head) => wss.handleUpgrade(req, sock, head, (ws) => wss.emit('connection', ws, req)));
srv.listen(PORT);

let ws = null, seq = 0;
const pending = new Map(), hellos = [], watched = [];
wss.on('connection', (s) => {
  ws = s;
  s.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.ping) { s.send('{"pong":true}'); return; }
    if (m.type === 'hello') { hellos.push(m); return; }
    if (m.type === 'watch') { watched.push(JSON.stringify(m)); return; }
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


  const all = [];
  const run = async (action, args) => { const r = await call(null, action, args); all.push(JSON.stringify(r)); return r.result ?? r; };
  const seal = async (value, kind, origins) => { const k = await call(null, 'fast_secret_key', { count: 1 }); return sealSecret({ value, kind, origins }, k.result.key, k.result.challenges[0]); };
  const open = async (p) => { const t = (await call(null, 'fast_tab', { url: HERE + p, noSnapshot: true })).result.tabId; await sleep(700); return t; };
  const inPage = async (match, expression) => {
    const t = (await send('Target.getTargets')).result.targetInfos.find((x) => (x.type === 'page' || x.type === 'iframe') && x.url.startsWith(match));
    const s = (await send('Target.attachToTarget', { targetId: t.targetId, flatten: true })).result.sessionId;
    return [(await ev(expression, s)).result?.result?.value, s];
  };

  const tabId = await open('/one');
  const env = await seal(PW, 'password', [HERE]);
  let r = await run('fast_fill', { tabId, match: 'Password', secret: env });
  check('password filled; the result says only its length', r.verified === true && r.value === `filled, ${PW.length} chars`, JSON.stringify(r));
  check('the page holds the password', (await inPage(HERE + '/one', 'p.value'))[0] === PW);
  r = await run('fast_fill', { tabId, match: 'Password', secret: env });
  check('the same envelope again is refused', r.code === 'secret_refused' && /already used/.test(r.error), JSON.stringify(r));
  await inPage(HERE + '/one', "p.value = ''");
  r = await run('fast_fill', { tabId, fields: { 'User ID': { secret: await seal('alice77', 'username', [HERE]) }, Password: { secret: await seal(PW, 'password', [HERE]) }, Comments: 'hello' } });
  check('fields: a stored username, a stored password and plain text in one call', r.verified === true && r.fields.Password.value === `filled, ${PW.length} chars` && r.fields.Comments.value === 'hello', JSON.stringify(r));
  check('all three are in the page', (await inPage(HERE + '/one', "[u.value,p.value,c.value].join('|')"))[0] === `alice77|${PW}|hello`);
  for (const [label, kind, match] of [['a password into a plain text field', 'password', 'Comments'], ['a password into the username field', 'password', 'User ID'], ['a username into the password field', 'username', 'Password'], ['a username into a comments field', 'username', 'Comments']]) {
    r = await run('fast_fill', { tabId, match, secret: await seal(PW, kind, [HERE]) });
    check(`${label}: refused`, r.code === 'secret_refused' && /is not a/.test(r.error), JSON.stringify(r));
  }
  await inPage(HERE + '/one', "p.value = ''");
  r = await run('fast_fill', { tabId, match: 'Password', secret: await seal(PW, 'password', ['https://www.bankofamerica.com']) });
  check('bound to another site: refused, field empty', r.code === 'secret_refused' && /only on https:\/\/www\.bankofamerica\.com/.test(r.error) && (await inPage(HERE + '/one', 'p.value'))[0] === '', JSON.stringify(r));

  // the page shows the password, prints it, sends it: masked everywhere
  await run('fast_capture', { tabId, url: '/login', body: true, watchId: 'cap-login-01' });
  await run('fast_fill', { tabId, match: 'Password', secret: await seal(PW, 'password', [HERE]) });
  await run('fast_click', { tabId, text: 'Reveal' });
  await run('fast_click', { tabId, text: 'Echo' });
  await run('fast_click', { tabId, text: 'Sign in' });
  r = await run('fast_snapshot', { tabId, full: true });
  check('the revealed field reads masked', /masked/.test(JSON.stringify(r.items.find((i) => i.label === 'Password'))), JSON.stringify(r.items));
  r = await run('fast_text', { tabId });
  check('the page printing it back reads masked', /you typed \[masked secret\]/.test(r.text), JSON.stringify(r));
  await until(() => watched.length, 5000);
  check('a captured login request is masked', watched.length > 0 && watched.join().includes('masked secret'), watched.join().slice(0, 500));

  // the form in a cross-origin frame
  const t2 = await open('/framed');
  r = await run('fast_fill', { tabId: t2, match: 'Password', secret: await seal(PW, 'password', [HERE]) });
  check('frame of another site: a secret of the TOP page is refused', r.code === 'secret_refused' && r.error.includes(FRAME), JSON.stringify(r));
  r = await run('fast_fill', { tabId: t2, match: 'Password', secret: await seal(PW, 'password', [FRAME]) });
  check('frame: a secret of the frame\'s site is filled there', r.verified === true && r.value === `filled, ${PW.length} chars`, JSON.stringify(r));
  const spied = (await inPage(HERE + '/framed', 'JSON.stringify(spied)'))[0];
  check('the page around the frame saw the call but never the value', spied.length > 10 && !spied.includes('Hunter'), spied.slice(0, 300));

  const spellings = ['Hunter', encodeURIComponent(PW)];
  const leaks = [...all, ...watched].filter((j) => spellings.some((x) => j.includes(x)));
  check(`none of ${all.length} results and ${watched.length} events carries the password`, !leaks.length, leaks.join(' || '));
  const [, ps] = await inPage(HERE + '/one', '1');
  await send('DOM.enable', {}, ps);
  const doc = await send('DOM.getDocument', { depth: -1, pierce: true }, ps);
  const textOf = (n) => (n.nodeValue || '') + ' ' + (n.attributes || []).join(' ') + ' ' + [...(n.children || []), ...(n.shadowRoots || [])].map(textOf).join(' ');
  const shadows = []; const walk = (n) => { for (const x of n.shadowRoots || []) if (x.shadowRootType !== 'user-agent') shadows.push(x); for (const c of n.children || []) walk(c); }; walk(doc.result.root);
  const shown = shadows.map(textOf).join(' ');
  check('the overlay shows neither the password nor the envelope', shown.length > 50 && !shown.includes('Hunter') && !shown.includes('epk'), shown.slice(0, 300));
} catch (e) {
  check('rig', false, e.stack || e);
} finally {
  chrome.kill('SIGKILL');
  srv.close();
  const failed = results.filter(([, ok]) => !ok).length;
  log(`${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
