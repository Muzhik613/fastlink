// Manual e2e (not in npm test): node fast-ext/test/e2e-primer.mjs <fast-ext dir> <chromium binary>
// GlassesUSA checkout (job 2348, 12-29): the card fields are Primer hosted inputs, cross-origin iframes
// (sdk.primer.io/…/hosted-input.html#<name>) inside an OPEN SHADOW ROOT. fast_snapshot listed no frames,
// frame:"sdk.primer.io" said "no visible frame", and fast_type {force} after fast_click_xy refused with
// focus_not_on_clicked_target. Each frame also holds invisible autofill inputs for the OTHER card fields.
// PRIMER_HTML=<file>: serve Primer's real hosted-input.html instead of the copy of its markup below.
// HEADFUL=1: a real window (Xvfb).
import { createRequire } from 'node:module';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(new URL('../../fastlink-relay/package.json', import.meta.url));
const { WebSocketServer } = require('ws');
const EXT = path.resolve(process.argv[2] || new URL('..', import.meta.url).pathname);
const CHROME = process.argv[3];
if (!CHROME) { console.error('usage: node e2e-primer.mjs <fast-ext dir> <chromium binary>'); process.exit(2); }
const PORT = Number(process.env.PORT || 18841), CDP = PORT + 1;
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const NAMES = ['cardNumber', 'expiryDate', 'cvv'];
const LABEL = { cardNumber: 'Card number', expiryDate: 'Expiry date', cvv: 'CVV' };

const COPY = `<!doctype html><html><head><style>*{margin:0;padding:0;box-sizing:border-box;border:none}body{overflow:hidden}body,form,html,input{display:block;height:100%}input{width:100%;outline:0}.primer-dummy-input{position:absolute;left:-100%;bottom:0;opacity:0;height:2px;width:2px}</style></head><body><script>
const name = JSON.parse(atob(location.hash.slice(1))).name, form = document.createElement('form'); document.body.appendChild(form);
const main = document.createElement('input'); main.id = main.name = name; main.type = 'tel'; main.setAttribute('aria-label', ${JSON.stringify(LABEL)}[name]); form.appendChild(main);
for (const n of ${JSON.stringify(NAMES)}) if (n !== name) { const d = document.createElement('input'); d.id = 'primer-autofill-' + n; d.name = n; d.tabIndex = -1; d.setAttribute('aria-hidden', 'true'); d.className = 'primer-dummy-input'; form.appendChild(d); }
</script></body></html>`;
const HOSTED = process.env.PRIMER_HTML ? readFileSync(process.env.PRIMER_HTML, 'utf8') : COPY;
const PAGE = `<!doctype html><html><body><h1>Payment</h1><label>Coupon <input id=coupon style="width:200px;height:30px"></label>
<primer-card></primer-card><button id=go type=button>Subscribe</button><script>
class PC extends HTMLElement { connectedCallback() { const r = this.attachShadow({ mode: 'open' });
  r.innerHTML = '<primer-inner></primer-inner>'; } }
class PI extends HTMLElement { connectedCallback() { const r = this.attachShadow({ mode: 'open' });
  for (const n of ${JSON.stringify(NAMES)}) { const d = document.createElement('div'); d.style.cssText = 'width:320px;height:40px;margin:12px;border:1px solid #888';
    const f = document.createElement('iframe'); f.id = 'fr-' + n; f.tabIndex = 0; f.style.cssText = 'width:100%;height:36px;border:0';
    f.src = 'http://localhost:${PORT}/hosted-input.html#' + btoa(JSON.stringify({ sessionId: 's1', name: n }));
    f.addEventListener('load', () => f.contentWindow.postMessage(JSON.stringify({ __primer_web_sdk__: { type: 'LIFECYCLE.MOUNT', payload: { apiVersion: '2.4' }, meta: { source: 'x', destination: n, name: n, ariaLabel: ${JSON.stringify(LABEL)}[n], placeholder: '' } } }), '*'));
    d.appendChild(f); r.appendChild(d); } } }
customElements.define('primer-inner', PI); customElements.define('primer-card', PC);
</script></body></html>`;
const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(req.url.startsWith('/hosted-input') ? HOSTED : PAGE); });
const wss = new WebSocketServer({ noServer: true });
srv.on('upgrade', (req, sock, head) => wss.handleUpgrade(req, sock, head, (ws) => wss.emit('connection', ws, req)));
srv.listen(PORT);
let ws = null, seq = 0;
const pending = new Map(), hellos = [];
wss.on('connection', (s) => { ws = s; s.on('message', (raw) => {
  const m = JSON.parse(String(raw));
  if (m.ping) { s.send('{"pong":true}'); return; }
  if (m.type === 'hello') { hellos.push(m); return; }
  if (m.type === 'result') { pending.get(m.id)?.(m); pending.delete(m.id); }
}); });
const call = (action, args, ms = 25000) => new Promise((res, rej) => {
  const id = 'c' + (++seq); pending.set(id, (m) => res(m.result ?? m));
  ws.send(JSON.stringify({ type: 'call', id, action, args })); setTimeout(() => rej(new Error('timeout ' + action)), ms);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(100); } return false; };
let cdp, cid = 0;
const cpend = new Map(), results = [];
const send = (method, params = {}, sessionId) => new Promise((r) => { const id = ++cid; cpend.set(id, r); cdp.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });
const check = (name, ok, detail = '') => { results.push([name, ok]); log(ok ? 'PASS' : 'FAIL', name, ok ? '' : String(detail).slice(0, 1500)); };
const ev = async (expression, s) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, s)).result?.result?.value;
const udd = mkdtempSync(path.join(tmpdir(), 'fl-primer-'));
const chrome = spawn(CHROME, [`--user-data-dir=${udd}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`, `--remote-debugging-port=${CDP}`, '--site-per-process',
  ...(process.env.HEADFUL ? [] : ['--headless=new']), '--no-sandbox', '--no-first-run', '--no-default-browser-check', '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });
try {
  let sw;
  for (let i = 0; i < 100 && !sw; i++) {
    try { sw = (await (await fetch(`http://127.0.0.1:${CDP}/json`)).json()).find((x) => x.type === 'service_worker' && x.url.endsWith('background.js')); } catch {}
    if (!sw) await sleep(200);
  }
  if (!sw) throw new Error('no service worker target');
  const ver = await (await fetch(`http://127.0.0.1:${CDP}/json/version`)).json();
  cdp = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r) => cdp.addEventListener('open', r));
  cdp.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id) { cpend.get(m.id)?.(m); cpend.delete(m.id); } });
  const attach = async (targetId) => (await send('Target.attachToTarget', { targetId, flatten: true })).result.sessionId;
  const optSess = await attach((await send('Target.createTarget', { url: `chrome-extension://${new URL(sw.url).host}/options.html` })).result.targetId);
  await sleep(1500);
  await ev(`chrome.storage.local.set({ deviceToken: 'tok', relayWssUrl: 'ws://127.0.0.1:${PORT}/ext', relayEnabled: true }).then(() => 1)`, optSess);
  await ev("chrome.runtime.sendMessage({type:'fastlink:relay-paired'})", optSess);
  if (!(await until(() => ws && hellos.length, 45000))) throw new Error('extension never dialed');
  const targets = async () => (await send('Target.getTargets', { filter: [{}] })).result.targetInfos;

  const t = await call('fast_tab', { url: `http://127.0.0.1:${PORT}/pay`, noSnapshot: true, background: !!process.env.BACKGROUND });
  const tabId = t.tabId;
  await sleep(1200);
  // what each hosted input really holds, read over CDP (the page's own view, no FastLink)
  const held = {};
  const sess = {};
  for (const x of (await targets()).filter((x) => x.url.includes('/hosted-input'))) sess[JSON.parse(atob(new URL(x.url).hash.slice(1))).name] = await attach(x.targetId);
  const read = async () => { for (const n of NAMES) held[n] = await ev(`JSON.stringify(Object.fromEntries([...document.querySelectorAll('input')].map((i) => [i.id || i.name, i.value])))`, sess[n]); return held; };
  const main = async (n) => { const o = JSON.parse((await read())[n] || '{}'); return Object.entries(o).filter(([k]) => !k.startsWith('primer-autofill')).map(([, v]) => v).join('|').replace(/\D/g, ''); };
  const dummies = async () => { await read(); return NAMES.flatMap((n) => Object.entries(JSON.parse(held[n] || '{}')).filter(([k, v]) => k.startsWith('primer-autofill') && v)); };

  const snap = await call('fast_snapshot', { tabId });
  check('snapshot lists the three frames in the shadow root', (snap.frames || []).length === 3, JSON.stringify(snap));
  const one = await call('fast_snapshot', { tabId, frame: 'localhost' });
  check('frame:"localhost" names the frames', !/no visible frame/.test(one.error || ''), JSON.stringify(one));
  const box = (n) => (snap.frames || []).find((f) => f.items?.some((i) => JSON.stringify(i).includes(LABEL[n]) || JSON.stringify(i).includes(n)))?.box;
  // the frame's box from the page itself, so the click tests also run on a build that lists no frames
  const pageT = (await targets()).find((x) => x.type === 'page' && x.url.endsWith('/pay'));
  const ps = await attach(pageT.targetId);
  const at = async (n) => JSON.parse(await ev(`(() => { const r = document.querySelector('primer-card').shadowRoot.querySelector('primer-inner').shadowRoot.getElementById('fr-${n}').getBoundingClientRect(); return JSON.stringify({ x: r.x + 40, y: r.y + r.height / 2 }); })()`, ps));

  for (const [n, text] of [['cardNumber', '4111111111111111'], ['expiryDate', '1230'], ['cvv', '123']]) {
    const c = await call('fast_click_xy', { tabId, ...(await at(n)) });
    check(`${n}: a coordinate click focuses it, no wrong-field hint`, c.focused?.editable === true && !c.hint, JSON.stringify(c));
    const r = await call('fast_type', { tabId, text, force: true });
    check(`${n}: fast_type force types there`, (await main(n)) === text && !r.error, JSON.stringify({ r, held: await read() }));
  }
  check('typing: the invisible autofill inputs stay empty', (await dummies()).length === 0, JSON.stringify(await dummies()));

  // the pointer is over something else by now, the clicked field still has focus (the refusal seen at GlassesUSA)
  await call('fast_nav', { tabId, url: `http://127.0.0.1:${PORT}/pay?hover`, noSnapshot: true });
  await sleep(1200);
  for (const k of NAMES) delete sess[k];
  for (const x of (await targets()).filter((x) => x.url.includes('/hosted-input'))) sess[JSON.parse(atob(new URL(x.url).hash.slice(1))).name] = await attach(x.targetId);
  await call('fast_click_xy', { tabId, ...(await at('cardNumber')) });
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 900, y: 600, button: 'none', buttons: 0 }, ps);
  await sleep(200);
  const hov = await call('fast_type', { tabId, text: '4111111111111111', force: true });
  check('no hover in the frame, focus on the clicked field: typed', !hov.error && (await main('cardNumber')) === '4111111111111111', JSON.stringify(hov));

  // the guard still stands: focus moved to another field after the click → nothing typed
  const before = await main('cardNumber');
  await call('fast_click_xy', { tabId, ...(await at('cardNumber')) });
  await ev(`document.getElementById('coupon').focus()`, ps);
  const wrong = await call('fast_type', { tabId, text: '999', force: true });
  check('focus elsewhere than the clicked field: refused, nothing typed', wrong.code === 'focus_not_on_clicked_target' && (await main('cardNumber')) === before && (await ev(`document.getElementById('coupon').value`, ps)) === '', JSON.stringify(wrong));
  await call('fast_click_xy', { tabId, ...(await at('cardNumber')) });
  await ev(`document.querySelector('input').focus()`, sess.cvv);
  const cvvBefore = await main('cvv');
  const sib = await call('fast_type', { tabId, text: '9', force: true });
  check('focus in a sibling frame: refused, nothing typed', !!sib.error && (await main('cvv')) === cvvBefore && (await main('cardNumber')) === before, JSON.stringify(sib));

  // the normal route: fast_fill by label, in one call
  await call('fast_nav', { tabId, url: `http://127.0.0.1:${PORT}/pay?fill`, noSnapshot: true });
  await sleep(1200);
  for (const k of NAMES) delete sess[k];
  for (const x of (await targets()).filter((x) => x.url.includes('/hosted-input'))) sess[JSON.parse(atob(new URL(x.url).hash.slice(1))).name] = await attach(x.targetId);
  const fields = process.env.PRIMER_HTML ? { cardNumber: '4111111111111111', expiryDate: '1230', cvv: '123' } : { 'Card number': '4111111111111111', 'Expiry date': '1230', CVV: '123' };
  const fill = await call('fast_fill', { tabId, fields });
  const got = [await main('cardNumber'), await main('expiryDate'), await main('cvv')];
  check('fast_fill reaches all three frames by label', got.join() === '4111111111111111,1230,123', JSON.stringify({ got, fill }));
  check('fast_fill: the invisible autofill inputs stay empty', (await dummies()).length === 0, JSON.stringify(await dummies()));
  const after = JSON.stringify(await call('fast_snapshot', { tabId }));
  check('the card number is not readable in a snapshot', !/4111\D?1111/.test(after), after);
} catch (e) {
  check('run', false, e.stack || e);
} finally {
  chrome.kill('SIGKILL');
  const failed = results.filter(([, ok]) => !ok);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
