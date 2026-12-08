// Manual e2e (not in npm test): node fast-ext/test/e2e-iframe.mjs <fast-ext dir> <chromium binary>
// fb#43 (Amazon customization form, mac-2 0.4.56): a modal dialog whose fields live in a
// same-origin iframe (www.amazon.com/customization/form), inputs labelled "Laptop Length (Max: 16.5
// inch)" with an aria-describedby char counter. fast_fill landed the values but verify threw
// "Cannot read properties of undefined (reading 'maskValue')" and the call said "nothing done";
// fast_type / fast_click_xy could not focus those inputs (focus stayed on the dialog's Close button).
// fb#44 (BigCommerce checkout, mac 0.4.57): the card fields' iframes have a same-origin src
// (/checkout/payment/hosted-field) that the server redirects to payments.bigcommerce.com, so no
// frame URL matched any rendered <iframe>: fast_snapshot listed no frames, frame:"hosted-field"
// said "no visible frame", fast_fill found nothing. /redir: the same, 127.0.0.1 → localhost.
// Variants: /dlg (http(s) same-origin iframe: page.js injected into the frame), /blank (a
// parent-written about:blank frame the top page.js reads itself).
import { createRequire } from 'node:module';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(new URL('../../fastlink-relay/package.json', import.meta.url));
const { WebSocketServer } = require('ws');

const EXT = path.resolve(process.argv[2] || new URL('..', import.meta.url).pathname);
const CHROME = process.argv[3];
if (!CHROME) { console.error('usage: node e2e-iframe.mjs <fast-ext dir> <chromium binary>'); process.exit(2); }
const PORT = 18798, CDP = 9360;
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

const FIELDS = `<div><label for=len>Laptop Length (Max: 16.5 inch)</label><br><input id=len maxlength=10 aria-describedby=len-c style="width:300px;height:40px"><div id=len-c>0/10</div></div>
<div><label for=wid>Laptop Width (Max: 11.5 inch)</label><br><input id=wid maxlength=10 aria-describedby=wid-c style="width:300px;height:40px"><div id=wid-c>0/10</div></div>
<script>for (const i of document.querySelectorAll('input')) i.addEventListener('input', () => { document.getElementById(i.id + '-c').textContent = i.value.length + '/10'; });</script>`;
const INNER = `<!doctype html><html><body style="margin:0">${FIELDS}</body></html>`;
// /dp: the frame's own scripts wrap Object.defineProperty and refuse a property on window (what
// left page.js without the card mask in a frame on 0.4.56: verify threw reading 'maskValue').
const INNER_DP = INNER.replace('<body', `<head><script>const dp = Object.defineProperty; Object.defineProperty = function (o, k, d) { if (o === window && String(k).startsWith('__')) throw new TypeError('no'); return dp.call(this, o, k, d); };</script></head><body`);
// /nx: the frame holds the name itself, so the mask can never load there: refused, nothing written.
const INNER_NX = INNER.replace('<body', `<head><script>Object.defineProperty(window, '__fastlinkCardMask', { get() { return undefined; }, set() {}, configurable: false });</script></head><body`);
// /pd: the frame cancels mousedown (a custom widget does this), so a click moves no focus.
const INNER_PD = INNER.replace('</body>', `<script>document.addEventListener('mousedown', (e) => e.preventDefault(), true);</script></body>`);
// The top dialog traps focus the way a modal does: it focuses Close on open and pulls focus back
// into the dialog when it leaves (the iframe element itself is inside the dialog).
const DIALOG = (frame) => `<!doctype html><html><body><h1>Product</h1>
<div role=dialog aria-modal=true id=dlg style="position:fixed;left:20px;top:80px;width:500px;height:400px;border:1px solid #888;background:#fff">
<button id=close style="width:80px;height:30px">Close</button>
${frame}
</div>
<script>
const dlg = document.getElementById('dlg'), close = document.getElementById('close');
close.focus();
document.addEventListener('focusin', (e) => { if (!dlg.contains(e.target)) close.focus(); });
</script>
${frame.includes('id=bf') ? `<script>const d = document.getElementById('bf').contentDocument; d.open(); d.write(${JSON.stringify(INNER).replace(/<\//g, "<\\/")}); d.close();</script>` : ''}
</body></html>`;

const srv = http.createServer((req, res) => {
  if (req.url.startsWith('/checkout/payment/hosted-field')) { res.writeHead(302, { location: `http://localhost:${PORT}/customization/${req.url.includes('card') ? 'card' : 'form'}` }); return res.end(); }
  if (req.url.startsWith('/customization/card')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(`<!doctype html><html><body style="margin:0"><label for=cc>Credit Card Number</label><input id=cc autocomplete=cc-number style="width:300px;height:30px">
<script>const cc = document.getElementById('cc'); cc.addEventListener('input', () => { cc.value = cc.value.replace(/\\D/g, '').replace(/(\\d{4})(?=\\d)/g, '$1 '); });</script></body></html>`); }
  res.writeHead(200, { 'content-type': 'text/html' });
  if (req.url.startsWith('/redir')) return res.end(`<!doctype html><html><body><h1>Payment</h1><label>Credit Card Number</label>
<div style="width:480px;height:300px"><iframe src="/checkout/payment/hosted-field?version=1" style="width:100%;height:100%;border:0"></iframe></div>
<div style="width:480px;height:60px"><iframe src="/checkout/payment/hosted-field?card=1" style="width:100%;height:100%;border:0"></iframe></div></body></html>`);
  if (req.url.startsWith('/customization/form')) return res.end(req.url.includes('dp') ? INNER_DP : req.url.includes('nx') ? INNER_NX : req.url.includes('pd') ? INNER_PD : INNER);
  if (req.url.startsWith('/dp')) return res.end(DIALOG('<iframe id=cf src="/customization/form?dp" style="width:480px;height:300px;border:0"></iframe>'));
  if (req.url.startsWith('/nx')) return res.end(DIALOG('<iframe id=cf src="/customization/form?nx" style="width:480px;height:300px;border:0"></iframe>'));
  if (req.url.startsWith('/pd')) return res.end(DIALOG('<iframe id=cf src="/customization/form?pd" style="width:480px;height:300px;border:0"></iframe>'));
  if (req.url.startsWith('/dlg')) return res.end(DIALOG('<iframe id=cf src="/customization/form" style="width:480px;height:300px;border:0"></iframe>'));
  if (req.url.startsWith('/sbx')) return res.end(DIALOG('<iframe id=cf sandbox="allow-scripts allow-same-origin allow-forms" src="/customization/form" style="width:480px;height:300px;border:0"></iframe>'));
  if (req.url.startsWith('/srcdoc')) return res.end(DIALOG(`<iframe id=sf srcdoc="${INNER.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}" style="width:480px;height:300px;border:0"></iframe>`));
  if (req.url.startsWith('/blank')) return res.end(DIALOG('<iframe id=bf style="width:480px;height:300px;border:0"></iframe>'));
  res.end('<!doctype html><p>elsewhere</p>');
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
  pending.set(id, res);
  ws.send(JSON.stringify({ type: 'call', id, action, args }));
  setTimeout(() => rej(new Error('timeout ' + action)), ms);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(100); } return false; };

let cdp, cid = 0;
const cpend = new Map();
const send = (method, params = {}, sessionId) => new Promise((r) => { const id = ++cid; cpend.set(id, r); cdp.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });
const sessions = new Map();
const results = [];
const check = (name, ok, detail = '') => { results.push([name, ok]); log(ok ? 'PASS' : 'FAIL', name, ok ? '' : String(detail).slice(0, 1200)); };

const udd = mkdtempSync(path.join(tmpdir(), 'fl-iframe-'));
const chrome = spawn(CHROME, [`--user-data-dir=${udd}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`, `--remote-debugging-port=${CDP}`,
  ...(process.env.HEADFUL ? [] : ['--headless=new']), '--no-sandbox', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });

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
  await send('Target.attachToTarget', { targetId: opt.result.targetId, flatten: true });
  await sleep(1500);
  const optSess = sessions.get(opt.result.targetId);
  const ev = (expression, s) => send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, s);
  await ev(`chrome.storage.local.set({ deviceToken: 'tok', relayWssUrl: 'ws://127.0.0.1:${PORT}/ext', relayEnabled: true }).then(() => 1)`, optSess);
  await ev("chrome.runtime.sendMessage({type:'fastlink:relay-paired'})", optSess);
  if (!(await until(() => ws && hellos.length, 45000))) throw new Error('extension never dialed');

  // the page's own view: values, counters, the focused element (through the frame)
  async function pageState(p) {
    const targets = (await send('Target.getTargets')).result.targetInfos;
    const pt = targets.find((x) => x.type === 'page' && x.url.includes(p));
    let s = sessions.get(pt.targetId);
    if (!s) { s = (await send('Target.attachToTarget', { targetId: pt.targetId, flatten: true })).result.sessionId; sessions.set(pt.targetId, s); }
    const r = await ev(`(() => { const f = document.querySelector('iframe'); const d = f.contentDocument; const a = document.activeElement;
      return { len: d.getElementById('len').value, lenC: d.getElementById('len-c').textContent, wid: d.getElementById('wid').value, widC: d.getElementById('wid-c').textContent,
        top: a && (a.id || a.tagName) && (a.tagName === 'IFRAME' ? 'cf' : (a.id || a.tagName)), inner: d.activeElement && (d.activeElement.id || d.activeElement.tagName), frameFocused: d.hasFocus() }; })()`, s);
    return r.result?.result?.value;
  }
  async function reset(p) {
    const st = await pageState(p);
    const targets = (await send('Target.getTargets')).result.targetInfos;
    const s = sessions.get(targets.find((x) => x.type === 'page' && x.url.includes(p)).targetId);
    await ev(`(() => { const d = document.querySelector('iframe').contentDocument; for (const i of d.querySelectorAll('input')) { i.value=''; i.dispatchEvent(new Event('input')); } document.getElementById('close').focus(); return 1; })()`, s);
    return st;
  }

  if (!process.env.ONLY || process.env.ONLY.includes('/nx')) {
    const p = '/nx?t';
    const t = await call('fast_tab', { url: `http://127.0.0.1:${PORT}${p}`, noSnapshot: true });
    await sleep(1000);
    const r = await call('fast_fill', { tabId: t.result?.tabId, match: 'Laptop Length (Max: 16.5 inch)', value: '14' });
    const st = await pageState(p);
    const res = r.result || r;
    check(`${p} mask cannot load: fails closed, nothing written`, st.len === '' && /card_mask_not_loaded|DOM tools cannot read/.test(JSON.stringify(res)), JSON.stringify([st, r]).slice(0, 1200));
  }
  if (!process.env.ONLY || process.env.ONLY.includes('/redir')) {
    const t = await call('fast_tab', { url: `http://127.0.0.1:${PORT}/redir?t`, noSnapshot: true });
    const tabId = t.result?.tabId;
    await sleep(1000);
    const snap = (await call('fast_snapshot', { tabId })).result || {};
    const fr = (snap.frames || [])[0];
    const wid = fr && (fr.items || []).find((i) => /Laptop Width/.test(i.label || ''));
    check('/redir fast_snapshot: the redirected frame is read', !!wid && /^f\d+:/.test(String(wid.i)), JSON.stringify(snap).slice(0, 1200));
    const named = (await call('fast_snapshot', { tabId, frame: 'hosted-field?version' })).result || {};
    check('/redir frame:"hosted-field?version" (the src) names it', !named.error && /Laptop Length/.test(JSON.stringify(named)), JSON.stringify(named).slice(0, 600));
    const r = (await call('fast_fill', { tabId, fields: { 'Laptop Length (Max: 16.5 inch)': '15', 'Laptop Width (Max: 11.5 inch)': '10' } })).result || {};
    const rd = (await call('fast_frame_read', { tabId, frame: 'customization/form', fields: ['Laptop Length (Max: 16.5 inch)', 'Laptop Width (Max: 11.5 inch)'] })).result || {};
    const v = (k) => JSON.stringify(rd.fields?.[k] || '');
    check('/redir fast_fill: lands in the frame + verified', !r.error && r.verified === true && r.filled === 2 && v('Laptop Length (Max: 16.5 inch)').includes('15') && v('Laptop Width (Max: 11.5 inch)').includes('10'), JSON.stringify([r, rd]).slice(0, 1200));
    const cf = (await call('fast_fill', { tabId, match: 'Credit Card Number', value: '4111111111111111', noSnapshot: true })).result || {};
    check('/redir card field the page spaces out: verified, masked', !cf.error && cf.verified === true && !/4111/.test(JSON.stringify(cf)), JSON.stringify(cf).slice(0, 800));
    if (wid) {
      const c = (await call('fast_fill', { tabId, match: 'Laptop Width (Max: 11.5 inch)', value: '' })).result;
      const x = (await call('fast_click_xy', { tabId, x: wid.x + 10, y: wid.y + 10, noSnapshot: true })).result || {};
      const ty = (await call('fast_type', { tabId, text: '9.5' })).result || {};
      const rd2 = (await call('fast_frame_read', { tabId, frame: 'customization/form', fields: ['Laptop Width (Max: 11.5 inch)'] })).result || {};
      check('/redir fast_click_xy + fast_type: text in the frame input', JSON.stringify(rd2.fields?.['Laptop Width (Max: 11.5 inch)'] || '').includes('9.5') && !ty.error, JSON.stringify([c, x, ty, rd2]).slice(0, 1200));
    }
  }
  for (const p of (process.env.ONLY ? process.env.ONLY.split(',') : ['/dlg?t', '/dp?t', '/pd?t', '/sbx?t', '/srcdoc?t']).filter((x) => x !== '/nx?t' && x !== '/redir?t')) {
    const t = await call('fast_tab', { url: `http://127.0.0.1:${PORT}${p}`, noSnapshot: true });
    const tabId = t.result?.tabId;
    await sleep(1000);
    // BG=1: another window in front, the way an agent drives Chrome while the user works elsewhere
    if (process.env.BG) {
      const o = await send('Target.createTarget', { url: 'about:blank#front', newWindow: true });
      const os = (await send('Target.attachToTarget', { targetId: o.result.targetId, flatten: true })).result.sessionId;
      await send('Page.bringToFront', {}, os);
      await sleep(500);
    }
    // 1. multi-field fill: lands AND reports it
    const r = await call('fast_fill', { tabId, fields: { 'Laptop Length (Max: 16.5 inch)': '15', 'Laptop Width (Max: 11.5 inch)': '10' } });
    const st = await pageState(p);
    const res = r.result || {};
    check(`${p} fast_fill multi: values landed`, st.len === '15' && st.wid === '10' && st.lenC === '2/10', JSON.stringify(st));
    check(`${p} fast_fill multi: reported filled + verified`, !res.error && res.verified === true && res.filled === 2, JSON.stringify(r).slice(0, 1200));
    await reset(p);
    // 2. single-field fill
    const r1 = await call('fast_fill', { tabId, match: 'Laptop Length (Max: 16.5 inch)', value: '14' });
    const st1 = await pageState(p);
    check(`${p} fast_fill single: landed + verified`, st1.len === '14' && !r1.result?.error && r1.result?.verified === true, JSON.stringify([st1, r1]).slice(0, 1200));
    await reset(p);
    // 3. fast_click_xy on the frame input, then fast_type: focus reaches it, text lands there
    const snap = await call('fast_snapshot', { tabId });
    const items = JSON.stringify(snap.result);
    // the input's center in top-page coordinates, from the page itself
    const targets = (await send('Target.getTargets')).result.targetInfos;
    const s = sessions.get(targets.find((x) => x.type === 'page' && x.url.includes(p)).targetId);
    const xy = (await ev(`(() => { const f = document.querySelector('iframe'); const fr = f.getBoundingClientRect(); const r = f.contentDocument.getElementById('wid').getBoundingClientRect(); return { x: fr.x + r.x + r.width / 2, y: fr.y + r.y + r.height / 2 }; })()`, s)).result.result.value;
    const c = await call('fast_click_xy', { tabId, x: xy.x, y: xy.y, noSnapshot: true });
    const st2 = await pageState(p);
    check(`${p} fast_click_xy: focus in the frame input`, st2.inner === 'wid' && st2.top === 'cf', JSON.stringify([st2, c]).slice(0, 1200));
    const ty = await call('fast_type', { tabId, text: '9.5' });
    const st3 = await pageState(p);
    check(`${p} fast_type after click_xy: text in the frame input`, st3.wid === '9.5' && st3.widC === '3/10', JSON.stringify([st3, ty]).slice(0, 1200));
    await reset(p);
    void items;
  }
} catch (e) {
  check('run', false, e.stack);
} finally {
  chrome.kill('SIGKILL');
  const failed = results.filter(([, ok]) => !ok);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
