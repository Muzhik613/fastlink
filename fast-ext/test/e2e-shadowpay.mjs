// Manual e2e (not in npm test): node fast-ext/test/e2e-shadowpay.mjs <fast-ext dir | OPERATOR build dir> <chromium binary> [<money key file> for an operator build]
// Job 2349 (glassesusa.com/checkout, 12-29): Primer's card fields are cross-origin sdk.primer.io iframes inside nested
// open shadow roots. frameProbe looked in the light DOM only: fast_snapshot listed no frames, frame:"sdk.primer.io"
// said "no visible frame", and a field a coordinate click had focused was refused as "not under the pointer".
// /checkout: one frame per field, its own src; /same: every frame has the same src (named by window.name);
// /pay (operator): the same on a page with an amount, plus a pay button inside a shadow root.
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
if (!CHROME) { console.error('usage: node e2e-shadowpay.mjs <fast-ext dir> <chromium binary>'); process.exit(2); }
const PORT = Number(process.env.PORT || 18861), CDP = PORT + 1;
const OUT = process.env.OUT || tmpdir();
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

const OPERATOR = !!process.argv[4];
if (OPERATOR) process.env.FASTLINK_MONEY_KEY_FILE = process.argv[4];
const { mint } = await import('../../fast-dxt/server/money-approve.js');
const NAMES = { num: 'Card number', exp: 'Expiry date', cvv: 'Security code' };
// The hosted field: one input, spaced out as it is typed, copied to window.got (read by the test in that frame only).
const HOSTED = `<!doctype html><html><body style="margin:0"><div id=h></div><script>
const NAMES = ${JSON.stringify(NAMES)}; const f = new URLSearchParams(location.search).get('f') || window.name;
document.getElementById('h').innerHTML = '<input id=' + f + ' aria-label="' + NAMES[f] + '" style="width:280px;height:34px;box-sizing:border-box">' + (f === 'cvv' ? '<span id=ov style="position:absolute;left:0;top:0;width:280px;height:34px"></span>' : '');
document.getElementById('ov')?.addEventListener('mousedown', (e) => { e.preventDefault(); document.getElementById(f).focus(); });   // a placeholder drawn over the field
const i = document.getElementById(f); i.addEventListener('input', () => { window.got = i.value; }); window.field = f;
</script></body></html>`;
const PAGE = (same, pay) => `<!doctype html><html><body><h1>Checkout</h1><label>Email <input id=email></label>
${pay ? '<p>Payment method: card</p><p>Seller: Glasses Shop</p><p>Grand total $138.06</p>' : ''}<primer-checkout></primer-checkout><button id=other onclick="window.o=(window.o||0)+1">Edit cart</button>
<script>
class Field extends HTMLElement { connectedCallback() { const r = this.attachShadow({ mode: 'open' }), n = this.getAttribute('n');
  r.innerHTML = '<div style="height:50px"><iframe name=' + n + ' src="http://sdk.primer.io:${PORT}/hosted-input' + (${same} ? '' : '?f=' + n) + '" style="width:' + ({ num: 300, exp: 310, cvv: 320 })[n] + 'px;height:40px;border:0"></iframe></div>'; } }
class Checkout extends HTMLElement { connectedCallback() { const r = this.attachShadow({ mode: 'open' });
  setTimeout(() => { r.innerHTML = '<section>' + ['num','exp','cvv'].map((n) => '<primer-field n=' + n + '></primer-field>').join('') + '<button id=po>Place order</button></section>';
    r.getElementById('po').addEventListener('click', () => { window.paid = (window.paid || 0) + 1; }); }, 60); } }
customElements.define('primer-field', Field); customElements.define('primer-checkout', Checkout);
</script></body></html>`;
const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' });
  res.end(req.url.startsWith('/hosted-input') ? HOSTED : PAGE(req.url.startsWith('/same'), req.url.startsWith('/pay'))); });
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

const udd = mkdtempSync(path.join(tmpdir(), 'fl-shadowpay-'));
const chrome = spawn(CHROME, [`--user-data-dir=${udd}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`, `--remote-debugging-port=${CDP}`,
  ...(process.env.HEADFUL ? [] : ['--headless=new']), '--no-sandbox', '--host-resolver-rules=MAP sdk.primer.io 127.0.0.1', '--disable-features=LocalNetworkAccessChecks', '--no-first-run', '--no-default-browser-check', '--window-size=1280,900', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });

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



  // what each hosted field really holds, read in its own frame's page (never through FastLink)
  async function held() {
    const out = {};
    for (const t of (await send('Target.getTargets')).result.targetInfos.filter((x) => x.type === 'iframe' && x.url.includes('/hosted-input'))) {
      let s = sessions.get(t.targetId);
      if (!s) { s = (await send('Target.attachToTarget', { targetId: t.targetId, flatten: true })).result.sessionId; sessions.set(t.targetId, s); }
      const f = await ev('window.field', s);
      if (f) out[f] = await ev("document.querySelector('input').value", s);
    }
    return out;
  }
  const open = async (p) => { const t = await call('fast_tab', { url: `http://127.0.0.1:${PORT}${p}`, noSnapshot: true, background: false }); await sleep(1500); return { tabId: t.tabId, s: await pageSess(p) }; };
  const center = async (s, n) => JSON.parse(await ev(`JSON.stringify((r => ({ x: r.x + r.width / 2 - 20, y: r.y + 18 }))([...document.querySelector('primer-checkout').shadowRoot.querySelectorAll('primer-field')].find((e) => e.getAttribute('n') === '${n}').shadowRoot.querySelector('iframe').getBoundingClientRect()))`, s));
  const close = async (tabId, s) => { await call('fast_close', { tabId }); void s; };

  if (!OPERATOR) for (const p of ['/checkout?c', '/same?s']) {
    const { tabId, s } = await open(p);
    const snap = await call('fast_snapshot', { tabId });
    const fr = snap.frames || [];
    const labels = fr.flatMap((f) => (f.items || []).map((i) => i.label || i.text));
    check(`${p} fast_snapshot lists the three card frames`, fr.length === 3 && ['Card number', 'Expiry date', 'Security code'].every((l) => labels.some((x) => String(x).includes(l))), JSON.stringify(snap).slice(0, 1200));
    // the box each field is reported at is that field's own
    let boxes = true;
    for (const [n, l] of Object.entries(NAMES)) { const it = fr.flatMap((f) => f.items || []).find((i) => String(i.label || i.text).includes(l)), c = await center(s, n); if (!it || Math.abs(it.y + 17 - c.y) > 8) boxes = false; }
    check(`${p} each field is reported at its own place`, boxes, JSON.stringify(fr).slice(0, 900));
    const named = await call('fast_snapshot', { tabId, frame: `f${(fr[0] || {}).frameId}` });
    check(`${p} fast_snapshot {frame} reads one`, !named.error && (named.items || []).length === 1, JSON.stringify(named).slice(0, 500));
    const fill = await call('fast_fill', { tabId, fields: { 'Card number': '4111111111111111', 'Expiry date': '12/30', Email: 'a@b.test' }, noSnapshot: true });
    let h = await held();
    check(`${p} fast_fill reaches fields in the frames and the page`, !fill.error && fill.filled === 3 && h.num === '4111111111111111' && h.exp === '12/30' && (await ev("document.getElementById('email').value", s)) === 'a@b.test', JSON.stringify([fill, h]).slice(0, 900));
    check(`${p} the card number is masked in every answer`, !/4111/.test(JSON.stringify([fill, await call('fast_snapshot', { tabId, full: true }), await call('fast_frame_read', { tabId, frame: 'sdk.primer.io', fields: ['Card number'] })])), 'number shown');
    for (const [n, v] of [['cvv', '123'], ['num', '4000'], ['exp', '0131']]) {
      const c = await center(s, n);
      const x = await call('fast_click_xy', { tabId, ...c, noSnapshot: true });
      check(`${p} fast_click_xy on ${n}: that field has focus, no warning`, x.focused && x.focused.editable === true && x.focused.label === NAMES[n] && !x.hint, JSON.stringify(x).slice(0, 500));
      // the user's own mouse moves: hover leaves the frame, focus stays (job 2349's refusal)
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 600, y: 500 }, s);
      await sleep(150);
      const ty = await call('fast_type', { tabId, text: v, clear: true, force: true });
      h = await held();
      check(`${p} fast_type {force, clear} into ${n} after it`, !ty.error && h[n] === v, JSON.stringify([ty, h]).slice(0, 700));
    }
    check(`${p} the other fields kept their own values`, h.cvv === '123' && h.num === '4000' && h.exp === '0131', JSON.stringify(h));
    // still refused: the click hit something that takes no focus, focus is on another field
    const o = JSON.parse(await ev("JSON.stringify((r => ({ x: r.x + 5, y: r.y + 5 }))(document.querySelector('h1').getBoundingClientRect()))", s));
    await ev("document.querySelector('h1').addEventListener('mousedown', (e) => e.preventDefault())", s);
    await call('fast_click_xy', { tabId, ...o, noSnapshot: true });
    const bad = await call('fast_type', { tabId, text: '999', force: true });
    h = await held();
    check(`${p} a click beside the field, focus left in it: fast_type force still refuses`, bad.code === 'focus_not_on_clicked_target' && h.exp === '0131', JSON.stringify([bad, h]).slice(0, 600));
    await close(tabId, s);
  }
  if (OPERATOR) {
    const { tabId, s } = await open('/pay?p');
    const btn = JSON.parse(await ev("JSON.stringify((r => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 }))(document.querySelector('primer-checkout').shadowRoot.getElementById('po').getBoundingClientRect()))", s));
    const paid = () => ev('window.paid || 0', s);
    const a = await call('fast_click', { tabId, text: 'Place order', noSnapshot: true });
    check('/pay no approval: fast_click "Place order" in a shadow root refused', a.code === 'money_guard' && (await paid()) === 0, JSON.stringify(a).slice(0, 500));
    const b = await call('fast_click_xy', { tabId, ...btn, noSnapshot: true });
    check('/pay no approval: the same button by x/y refused', b.code === 'money_guard' && (await paid()) === 0, JSON.stringify([b, await paid()]).slice(0, 500));
    const c = await call('fast_click_xy', { tabId, ...(await center(s, 'num')), noSnapshot: true });
    check('/pay x/y on an embedded frame in a shadow root refused (as in the light DOM)', c.code === 'money_guard', JSON.stringify(c).slice(0, 500));
    const f = await call('fast_fill', { tabId, match: 'Card number', value: '4111111111111111', noSnapshot: true });
    let h = await held();
    check('/pay fast_fill reaches the hosted field, masked', !f.error && h.num === '4111111111111111' && !/4111/.test(JSON.stringify(f)), JSON.stringify([f, h]).slice(0, 700));
    const k = await call('fast_click', { tabId, text: 'Security code', noSnapshot: true });
    const ty = await call('fast_type', { tabId, text: '123' });
    h = await held();
    check('/pay fast_click on the field by name, then fast_type', !k.error && !ty.error && h.cvv === '123', JSON.stringify([k, ty, h]).slice(0, 900));
    const nl = await call('fast_type', { tabId, text: '\n' });
    check('/pay a typed newline inside the hosted field refused', nl.code === 'money_guard' && (await paid()) === 0, JSON.stringify(nl).slice(0, 500));
    const e = await call('fast_click', { tabId, text: 'Edit cart', noSnapshot: true });
    check('/pay an ordinary button still works', !e.error && (await ev('window.o', s)) === 1, JSON.stringify(e).slice(0, 400));
    // an approval of this exact payment opens the button, once; another amount does not
    const moneyApproval = (amount, card) => mint({ card, amount, payee: 'Glasses Shop', site: '127.0.0.1', minutes: 5 });
    const wrong = await call('fast_click_xy', { tabId, ...btn, noSnapshot: true, moneyApproval: moneyApproval('99', 'gl-0') });
    check('/pay approval for another amount: x/y still refused', wrong.code === 'money_guard' && (await paid()) === 0, JSON.stringify(wrong).slice(0, 500));
    const good = await call('fast_click_xy', { tabId, ...btn, noSnapshot: true, moneyApproval: moneyApproval('138.06', 'gl-1') });
    check('/pay the approved payment by x/y goes through', !good.error && (await paid()) === 1, JSON.stringify([good, await paid()]).slice(0, 500));
  }
} catch (e) {
  check('run', false, e.stack || e);
} finally {
  chrome.kill('SIGKILL');
  const failed = results.filter(([, ok]) => !ok);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
