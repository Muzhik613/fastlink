// Manual e2e (not in npm test): node fast-ext/test/e2e-cardmask.mjs <fast-ext dir> <chromium binary>
// Chromium (Chrome for Testing: branded Chrome ignores --load-extension) with the unpacked
// extension dials this fake relay. A checkout page holds "autofilled" card fields, a password,
// a Luhn-valid card number in its text, a card frame on js.stripe.com (mapped here) and posts
// card data. Every read path is called, and NO frame the extension sends (call results and
// watch events) may carry a card value: only "[masked card field]" / "[masked password]" /
// "[masked card number]".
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
const PORT = 18787, TLS = 18788, CDP = 9349;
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
</form>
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
  '--host-resolver-rules=MAP js.stripe.com 127.0.0.1,MAP api.stripe.com 127.0.0.1', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });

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

  // capture first, so the page's posts are recorded while the reads run
  const capPay = await call('fast_capture', { watchId: 'cap-pay-00001', tabId, url: '/api/pay' });
  const capTok = await call('fast_capture', { watchId: 'cap-tok-00001', tabId, url: '/v1/tokens' });
  check('captures started', capPay.result?.watchId && capTok.result?.watchId, JSON.stringify([capPay, capTok]));

  // fast_snapshot (+ the card frame)
  const snap = await call('fast_snapshot', { tabId });
  noLeak('fast_snapshot', snap);
  const v = (name) => findAll(snap.result, name).map((o) => o.value).find((x) => x != null);
  check('snapshot: card number / security code / exp year / name-heuristic field masked',
    v('Card number') === '[masked card field]' && v('Security code') === '[masked card field]' && v('Exp year') === '[masked card field]' && v('Verification') === '[masked card field]',
    JSON.stringify([v('Card number'), v('Security code'), v('Exp year'), v('Verification')]));
  check('snapshot: expiry month <select> masked', v('Exp month') === '[masked card field]', JSON.stringify(findAll(snap.result, 'Exp month')));
  check('snapshot: password masked', v('Password') === '[masked password]', JSON.stringify(findAll(snap.result, 'Password')));
  check('snapshot: email and cardholder name readable', v('Name on card') === 'Ann Smith' && JSON.stringify(snap).includes('ann@x.test'), JSON.stringify([v('Name on card')]));
  check('snapshot: the Stripe frame\'s fields are read and masked', v('Number') === '[masked card field]' && v('CVC') === '[masked card field]', JSON.stringify([findAll(snap.result, 'Number'), snap.result?.frames ?? snap.result?.frameNotice]).slice(0, 1500));
  check('snapshot: card number in page text redacted', JSON.stringify(snap).includes('[masked card number]') && JSON.stringify(snap).includes('1234567890123'));

  // fast_text: page text, one field, outerHTML
  const body = await call('fast_text', { tabId });
  noLeak('fast_text body', body);
  check('fast_text: card number in text redacted, other numbers kept', /\[masked card number\]/.test(body.result?.text) && /1234567890123/.test(body.result?.text), body.result?.text);
  const one = await call('fast_text', { tabId, selector: '#csc' });
  noLeak('fast_text field', one);
  check('fast_text: a card field reads as the mask', one.result?.text === '[masked card field]', JSON.stringify(one.result));
  const html = await call('fast_text', { tabId, selector: '#f', html: true });
  noLeak('fast_text html', html);
  check('fast_text html: a card field\'s value attribute is masked', /value="\[masked card field\]"/.test(html.result?.text || ''), (html.result?.text || '').slice(0, 600));

  // fast_frame_read in the card frame
  const fr = await call('fast_frame_read', { tabId, frame: 'js.stripe.com', fields: ['Number', 'CVC'] });
  noLeak('fast_frame_read', fr);
  check('fast_frame_read: frame fields masked', fr.result?.fields?.Number?.value === '[masked card field]' && fr.result?.fields?.CVC?.value === '[masked card field]' && fr.result.fields.Number.masked === 'card', JSON.stringify(fr));

  // fast_fill: read-back, the result snapshot and the changed lines
  const fill = await call('fast_fill', { tabId, fields: { Email: 'bob@x.test', 'Card number': SECRETS.filledPan } });
  noLeak('fast_fill', fill);
  const filled = fill.result?.fields || fill.result?.results || {};
  check('fast_fill: card field verified on its raw value, reported masked', JSON.stringify(fill).includes('[masked card field]') && fill.result?.verified === true, JSON.stringify(fill).slice(0, 1500));
  check('fast_fill: email read back as written', JSON.stringify(filled).includes('bob@x.test') || JSON.stringify(fill).includes('bob@x.test'));

  // fast_select_option on the expiry month
  const sel = await call('fast_select_option', { tabId, field: 'Exp month', option: '05' });
  noLeak('fast_select_option', sel);
  check('fast_select_option: card <select> verified, value masked', /"verified":true/.test(JSON.stringify(sel)) && JSON.stringify(sel).includes('[masked card field]'), JSON.stringify(sel).slice(0, 1200));

  // fast_click + fast_type into the security code: the read-back never shows it
  await call('fast_click', { tabId, text: 'Security code', noSnapshot: true });
  const typed = await call('fast_type', { tabId, text: SECRETS.typedCvc, clear: true });
  noLeak('fast_type', typed);
  check('fast_type: card field read-back masked', /card field: value masked/.test(JSON.stringify(typed)), JSON.stringify(typed).slice(0, 1200));

  // fast_watch: a card field's value attribute and the page's card text
  const w = await call('fast_watch', { watchId: 'w-card-000001', tabId, selector: '#f, p.onfile', fields: { csc: '#csc@value', text: '' } });
  noLeak('fast_watch start', w);
  check('fast_watch: items masked', JSON.stringify(w.result?.items).includes('[masked card field]') && JSON.stringify(w.result?.items).includes('[masked card number]'), JSON.stringify(w));
  await call('fast_fill', { tabId, match: 'Email', value: 'cat@x.test', noSnapshot: true });

  // capture events: card keys masked, the provider's request masked whole
  await until(() => eventsOf('cap-pay-00001').length >= 1 && eventsOf('cap-tok-00001').length >= 1, 8000);
  const pay = eventsOf('cap-pay-00001')[0] || {};
  const tok = eventsOf('cap-tok-00001')[0] || {};
  noLeak('fast_capture events', [pay, tok]);
  check('fast_capture: card keys masked in the posted JSON and the echoed response', /"number":"\[masked card field\]"/.test(pay.postData || '') && /"cvc":"\[masked card field\]"/.test(pay.body || '') && /ann@x\.test/.test(pay.postData || ''), JSON.stringify(pay).slice(0, 800));
  check('fast_capture: a request to the payment provider is masked whole', tok.postData === '[masked: payment provider request]' && tok.body === '[masked: payment provider request]', JSON.stringify(tok).slice(0, 800));

  // the whole wire: nothing the extension sent carried a card value
  await sleep(1500);
  const all = sent.join('\n');
  const l = leaks(all);
  check(`no frame sent by the extension (${sent.length} frames) carries a card value`, !l.length, `leaked: ${l.join(', ')}`);
} catch (e) {
  log('ERROR', e.stack || e);
  results.push(['run', false]);
} finally {
  chrome.kill('SIGKILL');
  const failed = results.filter(([, ok]) => !ok);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
