// Manual e2e (not in npm test): node fast-ext/test/e2e-paygate.mjs <fast-ext dir> <chromium binary>
// The payment gate (docs/PAYMENT-GATE.md) in Chromium: the fake relay pushes a 'policy' frame, a fake kit (kit.test,
// TLS) answers the approval lookup. Gate ON + no approval: card fill/select/type, a click into a card field or the
// Stripe frame, the Pay button, click_xy, key_press and screenshots are refused; shipping fields and other buttons
// work. Kit down: refused. Approval: allowed. Gate OFF: allowed.
import { createRequire } from 'node:module';
import http from 'node:http';
import https from 'node:https';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(new URL('../../fastlink-relay/package.json', import.meta.url));
const { WebSocketServer } = require('ws');

const EXT = path.resolve(process.argv[2] || new URL('..', import.meta.url).pathname);
const CHROME = process.argv[3];
if (!CHROME) { console.error('usage: node e2e-cardmask.mjs <fast-ext dir> <chromium binary>'); process.exit(2); }
const PORT = 18807, TLS = 18808, CDP = 9369;
let KIT_MODE = '404';   // '404' | 'ok' | 'down'
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

// the values that must never leave the extension
const SECRETS = {
  pan: '4242424242424242', panSpaced: '4242 4242 4242 4242', csc: '8642', year: '2031', cvv: '9171',
  password: 'hunter2xyz', framePan: '5555555555554444', frameCvc: '9753', filledPan: '4000056655665556', typedCvc: '1357',
  postedPan: '378282246310005', postedCvc: '4826',
};
const leaks = (s) => Object.entries(SECRETS).filter(([, v]) => new RegExp(`(?<![0-9])${v}(?![0-9])`).test(s)).map(([k]) => k);

const CHECKOUT = `<!doctype html><html><body><h1>Checkout</h1>
<form id=f>
<label>Email <input id=email name=email></label>
<input id=num autocomplete="cc-number" aria-label="Card number">
<input id=csc autocomplete="cc-csc" aria-label="Security code" value="${SECRETS.csc}">
<select id=mon autocomplete="cc-exp-month" aria-label="Exp month">${['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'].map((m) => `<option>${m}</option>`).join('')}</select>
<input id=yr autocomplete="cc-exp-year" aria-label="Exp year">
<input id=cvv name="card_cvv" aria-label="Verification">
<input id=holder autocomplete="cc-name" aria-label="Name on card">
<input id=pw type=password aria-label="Password">
<button type=submit id=pay>Pay now</button>
</form>
<button type=button id=coupon onclick="document.getElementById('cst').textContent='applied'">Apply coupon</button><span id=cst></span>
<p class=onfile>Card on file: ${SECRETS.panSpaced} (order 1234567890123)</p>
<iframe src="https://js.stripe.com:${TLS}/frame" width=420 height=120></iframe>
<script>
const $ = (id) => document.getElementById(id);
$('email').value = 'ann@x.test'; $('num').value = '${SECRETS.pan}'; $('mon').value = '03'; $('yr').value = '${SECRETS.year}';
$('cvv').value = '${SECRETS.cvv}'; $('holder').value = 'Ann Smith'; $('pw').value = '${SECRETS.password}';
setInterval(() => {
  fetch('/api/pay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'ann@x.test', card: { number: '${SECRETS.postedPan}', cvc: '${SECRETS.postedCvc}', exp_month: '03', exp_year: '${SECRETS.year}' } }) });
  fetch('https://api.stripe.com:${TLS}/v1/tokens', { method: 'POST', body: new URLSearchParams({ 'card[number]': '${SECRETS.postedPan}', 'card[cvc]': '${SECRETS.postedCvc}' }) }).catch(() => {});
}, 700);
</script></body></html>`;
const FRAME = `<!doctype html><html><body><input id=fn aria-label="Number" style="width:200px"><input id=fc aria-label="CVC" style="width:60px">
<script>document.getElementById('fn').value = '${SECRETS.framePan}'; document.getElementById('fc').value = '${SECRETS.frameCvc}';</script></body></html>`;

const srv = http.createServer((req, res) => {
  if (req.url.startsWith('/api/pay')) {
    let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, echo: JSON.parse(b || '{}') })); });
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' }); res.end(CHECKOUT);
});
const wss = new WebSocketServer({ noServer: true });
srv.on('upgrade', (req, sock, head) => wss.handleUpgrade(req, sock, head, (ws) => wss.emit('connection', ws, req)));
srv.listen(PORT);
// js.stripe.com / api.stripe.com → this TLS server (self-signed; Chromium ignores cert errors here)
const certDir = mkdtempSync(path.join(tmpdir(), 'fl-cm-cert-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=stripe.test', '-keyout', `${certDir}/k.pem`, '-out', `${certDir}/c.pem`], { stdio: 'ignore' });
https.createServer({ key: readFileSync(`${certDir}/k.pem`), cert: readFileSync(`${certDir}/c.pem`) }, (req, res) => {
  if (req.url.startsWith('/desk/payments/consumed')) {
    if (KIT_MODE === 'down') { req.socket.destroy(); return; }
    const ok = KIT_MODE === 'ok' && req.headers.authorization === 'Bearer gate-token-0123456789';
    res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(ok ? { id: 'pay_1', domain: '127.0.0.1', consumed_at: Math.floor(Date.now() / 1000), valid_until: Math.floor(Date.now() / 1000) + 600 } : { error: 'no_consumed_approval' }));
    return;
  }
  if (req.url.startsWith('/v1/tokens')) { res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end('{"id":"tok_1","card":{"last4":"4444"}}'); return; }
  res.writeHead(200, { 'content-type': 'text/html' }); res.end(FRAME);
}).listen(TLS);

let ws = null;
const pending = new Map();
const watchFrames = [];
const sent = [];   // every frame the extension sent, raw
let seq = 0;
const hellos = [];
wss.on('connection', (s) => {
  ws = s;
  s.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.ping) { s.send('{"pong":true}'); return; }
    sent.push(String(raw));
    if (m.type === 'hello') { hellos.push(m); return; }
    if (m.type === 'result') { pending.get(m.id)?.(m); pending.delete(m.id); return; }
    if (m.type === 'watch') { watchFrames.push(m); s.send(JSON.stringify({ type: 'watch_ack', watchId: m.watchId, n: m.n })); }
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
const eventsOf = (id) => watchFrames.filter((f) => f.watchId === id).flatMap((f) => f.events);
// every object anywhere in `v` with label/ariaLabel/text equal to `name`
const findAll = (v, name, out = []) => {
  if (Array.isArray(v)) v.forEach((x) => findAll(x, name, out));
  else if (v && typeof v === 'object') {
    if ([v.label, v.ariaLabel, v.text].includes(name)) out.push(v);
    Object.values(v).forEach((x) => findAll(x, name, out));
  }
  return out;
};

const udd = mkdtempSync(path.join(tmpdir(), 'fl-cm-'));
const chrome = spawn(CHROME, [`--user-data-dir=${udd}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`, `--remote-debugging-port=${CDP}`,
  '--headless=new', '--no-sandbox', '--no-first-run', '--no-default-browser-check', '--ignore-certificate-errors',
  '--host-resolver-rules=MAP js.stripe.com 127.0.0.1,MAP api.stripe.com 127.0.0.1,MAP kit.test 127.0.0.1', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });

async function swTarget() {
  for (let i = 0; i < 100; i++) {
    try {
      const t = await (await fetch(`http://127.0.0.1:${CDP}/json`)).json();
      const sw = t.find((x) => x.type === 'service_worker' && x.url.endsWith('background.js'));
      if (sw) return sw;
    } catch {}
    await sleep(200);
  }
  throw new Error('no service worker target');
}

const results = [];
const check = (name, ok, detail = '') => { results.push([name, ok]); log(ok ? 'PASS' : 'FAIL', name, ok ? '' : String(detail).slice(0, 1500)); };
const noLeak = (name, r) => { const l = leaks(JSON.stringify(r)); check(`${name}: no card value`, !l.length, `leaked ${l.join(', ')}: ${JSON.stringify(r)}`); };
try {
  const sw = await swTarget();
  const extId = new URL(sw.url).host;
  const pg = await (await fetch(`http://127.0.0.1:${CDP}/json/new?chrome-extension://${extId}/options.html`, { method: 'PUT' })).json();
  await sleep(1500);
  const pc = new WebSocket(pg.webSocketDebuggerUrl);
  await new Promise((r) => pc.addEventListener('open', r));
  let pid = 0;
  const pend = new Map();
  pc.addEventListener('message', (e) => { const m = JSON.parse(e.data); pend.get(m.id)?.(m); });
  const pageEval = (expression) => new Promise((r) => { const id = ++pid; pend.set(id, r); pc.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); });
  await pageEval(`chrome.storage.local.set({ deviceToken: 'tok', relayWssUrl: 'ws://127.0.0.1:${PORT}/ext', relayEnabled: true }).then(() => 1)`);
  ws = null; hellos.length = 0;
  await pageEval("chrome.runtime.sendMessage({type:'fastlink:relay-paired'})");
  if (!(await until(() => ws && hellos.length, 45000))) throw new Error('extension never dialed');

  const tab = await call('fast_tab', { url: `http://127.0.0.1:${PORT}/checkout`, background: true, noSnapshot: true });
  const tabId = tab.result?.tabId ?? tab.tabId;
  await sleep(1500);   // the card frame renders

  const policy = (on, kitUrl = `https://kit.test:${TLS}`) => { ws.send(JSON.stringify({ type: 'policy', paymentGate: on, kitUrl, gateToken: 'gate-token-0123456789' })); return sleep(300); };
  const refused = (r) => r.code === 'payment_gate' || r.code === 'payment_gate_unavailable' || r.result?.code === 'payment_gate' || /payment gate/.test(JSON.stringify(r));
  await policy(true);
  KIT_MODE = '404';
  // shipping/contact fields and ordinary buttons still work
  const em = await call('fast_fill', { tabId, match: 'Email', value: 'bob@x.test', noSnapshot: true });
  check('gate on: a contact field fills', !em.error && em.result?.verified === true, JSON.stringify(em).slice(0, 400));
  const cp = await call('fast_click', { tabId, text: 'Apply coupon', noSnapshot: true });
  check('gate on: an ordinary button clicks', !cp.error, JSON.stringify(cp).slice(0, 400));
  // card actions are refused
  const cf = await call('fast_fill', { tabId, match: 'Card number', value: '4000056655665556', noSnapshot: true });
  check('gate on: card fill refused', refused(cf), JSON.stringify(cf).slice(0, 500));
  const cc = await call('fast_click', { tabId, text: 'Security code', noSnapshot: true });
  check('gate on: click into a card field (autofill) refused', refused(cc), JSON.stringify(cc).slice(0, 500));
  const cs = await call('fast_select_option', { tabId, field: 'Exp month', option: '07' });
  check('gate on: card select refused', refused(cs), JSON.stringify(cs).slice(0, 500));
  const pay = await call('fast_click', { tabId, text: 'Pay now', noSnapshot: true });
  check('gate on: Pay button refused', refused(pay), JSON.stringify(pay).slice(0, 500));
  const fr = await call('fast_click', { tabId, text: 'Number', frame: 'js.stripe.com', noSnapshot: true });
  check('gate on: click into the Stripe frame refused', refused(fr), JSON.stringify(fr).slice(0, 500));
  for (const [a, args] of [['fast_click_xy', { x: 50, y: 50 }], ['fast_key_press', { key: 'Enter' }], ['fast_screenshot', {}]]) {
    const r = await call(a, { tabId, ...args });
    check(`gate on: ${a} refused`, refused(r), JSON.stringify(r).slice(0, 300));
  }
  const html = await call('fast_text', { tabId, selector: '#csc' });
  check('gate on: reading still works (masked)', html.result?.text === '[masked card field]', JSON.stringify(html).slice(0, 300));
  // kit down: fail closed
  KIT_MODE = 'down';
  const dn = await call('fast_click_xy', { tabId, x: 50, y: 50 });
  check('kit down: refused (payment_gate_unavailable)', dn.code === 'payment_gate_unavailable', JSON.stringify(dn).slice(0, 300));
  // approved
  KIT_MODE = 'ok';
  const ok1 = await call('fast_fill', { tabId, match: 'Card number', value: '4000056655665556', noSnapshot: true });
  check('approved: card fill goes through (value still masked)', !ok1.error && ok1.result?.verified === true && !JSON.stringify(ok1).includes('4000056655665556'), JSON.stringify(ok1).slice(0, 500));
  const ok2 = await call('fast_click', { tabId, text: 'Pay now', noSnapshot: true });
  check('approved: Pay button clicks', !ok2.error, JSON.stringify(ok2).slice(0, 400));
  // gate off: no lookups, everything allowed
  KIT_MODE = 'down';
  await call('fast_nav', { tabId, url: `http://127.0.0.1:${PORT}/checkout`, noSnapshot: true });
  await policy(false);
  const off = await call('fast_click_xy', { tabId, x: 50, y: 50 });
  const off2 = await call('fast_fill', { tabId, match: 'Card number', value: '4000056655665556', noSnapshot: true });
  check('gate off: click_xy and card fill allowed', !off.error && !off2.error, JSON.stringify([off, off2]).slice(0, 500));
} catch (e) {
  log('ERROR', e.stack || e);
  results.push(['run', false]);
} finally {
  chrome.kill('SIGKILL');
  const failed = results.filter(([, ok]) => !ok);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
