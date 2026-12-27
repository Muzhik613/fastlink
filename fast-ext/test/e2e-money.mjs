// Manual e2e (not in npm test): node fast-ext/test/e2e-money.mjs <OPERATOR build dir> <chromium binary> <money key file>
// HO-261216-182846: a refused 'Send a Wire/ACH' was clicked again by its element id. The money guard (moneyGuard.js,
// operator build) judges the element every route reaches: text, id, selector, frame, x/y, a fast_batch step, Enter /
// Space on a focused button, Enter in a form field (key press or a typed newline), page JavaScript. Without a money
// approval all are refused and nothing happens on the page; with one (fast-dxt/server/money-approve.js) only the
// approved payment (payee + amount on the page, its site, unexpired, once) goes through.
// Build: FASTLINK_MONEY_KEY_FILE=<key> bash scripts/build-operator.sh <dir>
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
const PORT = 18797, CDP = 9360;
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);


const KEYF = process.argv[4];
process.env.FASTLINK_MONEY_KEY_FILE = KEYF;
const { mint, mintCard } = await import('../../fast-dxt/server/money-approve.js');
const { withMoneyApproval, noteMoneySpent } = await import('../../fast-dxt/server/helper.js');
const { runBatch } = await import('../../fastlink-relay/src/batch.js');

const FORM = (p, a, btn = 'Send') => `<h1>Wire transfer review</h1><p>Recipient: ${p}</p>
<form id=f onsubmit="event.preventDefault();window.s=(window.s||0)+1">
<label for=amt>Amount</label><input id=amt name=amount value="${a}"> <button id=send type=submit>${btn}</button></form>`;
const PAGE = (u) => {
  const q = new URL(u, 'http://x');
  if (q.pathname === '/wire') return `<!doctype html><html><body>${FORM(q.searchParams.get('p'), q.searchParams.get('a'))}
<button id=print type=button onclick="window.o=(window.o||0)+1">Print</button>
<iframe id=fr src="/frame?p=${q.searchParams.get('p')}&a=${q.searchParams.get('a')}" style="width:420px;height:160px"></iframe></body></html>`;
  if (q.pathname === '/frame') return `<!doctype html><html><body>${FORM(q.searchParams.get('p'), q.searchParams.get('a'), 'Confirm')}</body></html>`;
  return `<!doctype html><html><body><h1>Accounts</h1><p>Checking balance $12,400.00</p>
<a id=entry href="#" onclick="event.preventDefault();window.c=(window.c||0)+1">Send a Wire/ACH</a>
<button id=dl type=button onclick="window.d=(window.d||0)+1">Download statements</button></body></html>`;
};
// BofA Zelle look-alike (HO-261216-190430), served as secure.bankofamerica.com (a bank host): sign-in with a code,
// the recipient page (a bare "Pay" per row, a balance and past activity, no amount yet), the amount page, Review, Send.
let zsent = 0;
const ZPAGE = (u) => {
  const q = new URL(u, 'http://x'), p = q.searchParams.get('p') || '', a = q.searchParams.get('a') || '';
  const page = (b) => `<!doctype html><html><head><title>Bank of America</title></head><body>${b}</body></html>`;
  if (q.pathname === '/zelle/signin') return page(`<h1>Sign in</h1><form onsubmit="event.preventDefault();window.si=(window.si||0)+1">
<label for=uid>Online ID</label><input id=uid> <label for=pw>Passcode</label><input id=pw type=password autocomplete=current-password>
<button type=submit>Sign In</button></form>
<form onsubmit="event.preventDefault();window.vc=(window.vc||0)+1"><p>We'll text you a code.</p><button type=button onclick="window.sc=(window.sc||0)+1">Send Code</button>
<label for=otp>Enter code</label><input id=otp autocomplete=one-time-code> <button type=submit>Submit</button></form>`);
  if (q.pathname === '/zelle/recipients') return page(`<h1>Send money with Zelle</h1><p>Checking balance $1,234.00</p><p>Recent activity: You sent $50.00 to Mom</p>
<ul><li>Chaya Gross <button onclick="location='/zelle/amount?p=Chaya%20Gross'">Pay</button></li><li>Bob Smith <button onclick="location='/zelle/amount?p=Bob%20Smith'">Pay</button></li></ul>`);
  if (q.pathname === '/zelle/amount') return page(`<h1>Send to ${p}</h1><form action="/zelle/review"><input type=hidden name=p value="${p}"><label for=za>Amount</label><input id=za name=a> <button type=submit>Continue</button></form>`);
  if (q.pathname === '/zelle/review') return page(`<h1>Review</h1><p>Send $${a} to ${p}</p><p>From: Checking ...1234</p><form action="/zelle/sent"><button type=submit>Send</button></form>`);
  if (q.pathname === '/zelle/review-code') return page(`<h1>Confirm</h1><p>Send $${a} to ${p}</p><form action="/zelle/sent"><label for=c2>Enter code</label><input id=c2 autocomplete=one-time-code><button type=submit>Confirm</button></form>`);
  // BofA's real Review (12/19): the phone payee, the name the bank has enrolled for it, the amount, a submit "Pay"
  if (q.pathname === '/zelle/review-enrolled') return page(`<h1>Review payment details</h1><p>To: ${q.searchParams.get('to')}</p><p>Enrolled as ${q.searchParams.get('n')}</p>
<p>Amount $${a}</p><p>From: Adv Plus Banking - 5720</p><form action="/zelle/sent"><button type=submit>Pay</button></form>`);
  if (q.pathname === '/zelle/sent') { zsent++; return page('<h1>Sent</h1>'); }
  return null;
};
// Messaging look-alikes (HO-261221-170055-imkq), served as web.whatsapp.com / mail.google.com: a message that NAMES a
// payment ("pay Pinchas $720 by Zelle") is not one. Send must pass; a control whose own words move money still not.
const MSG = 'Rabbi, please pay Pinchas $720 by Zelle from the donations you hold. Thank you!';
const WPAGE = (host, u) => {
  const q = new URL(u, 'http://x');
  const page = (b) => `<!doctype html><html><body>${b}</body></html>`;
  if (/^web\.whatsapp\.com/.test(host)) return page(`<div id=chat><div class=msg>Recipient: Rabbi Dimarsky</div><div class=msg>Payment of $720 by Zelle, transfer the funds</div></div>
<footer><div id=box contenteditable=true role=textbox aria-label="Type a message" tabindex=10
 onkeydown="if(event.key==='Enter'){event.preventDefault();window.ws=(window.ws||0)+1}">${q.pathname === '/empty' ? '' : MSG}</div>
<button id=wsend aria-label="Send" onclick="window.ws=(window.ws||0)+1"><span data-icon=send></span></button>
<button id=wpay onclick="window.wp=(window.wp||0)+1">Send payment</button></footer>`);
  if (/^mail\.google\.com/.test(host)) return page(`<div role=dialog aria-label="New Message"><input aria-label="To recipients" value="rabbi@example.org">
<input aria-label="Subject" value="Zelle payment for Pinchas"><div contenteditable=true role=textbox aria-label="Message Body">${MSG} Amount $720.</div>
<div role=button tabindex=1 onclick="window.gs=(window.gs||0)+1">Send</div></div>`);
  // Sync.so's subscribe (12/25): a Stripe card frame beside "subscribe · $5.00"; /prices keeps only Stripe's 1px frame
  if (/^sync\.so/.test(host)) return page(q.pathname === '/prices'
    ? '<h1>Pricing</h1><p>Hobbyist $5.00 / month</p><iframe src="http://js.stripe.com/x" style="width:1px;height:1px"></iframe><button onclick="window.fb=(window.fb||0)+1">Subscribe</button>'
    : `<h1>Hobbyist</h1><p>$5.00 per month</p><iframe src="http://js.stripe.com/x" style="width:400px;height:60px"></iframe><button onclick="window.fb=(window.fb||0)+1">subscribe · $5.00</button>
<footer><form onsubmit="event.preventDefault();window.nw=(window.nw||0)+1"><input type=email aria-label="Your email"><button type=submit>Join newsletter</button></form></footer>`);
  // fal.ai's quick buy (12/27 14:57): the dialog names no company. Stripe's checkout names the merchant.
  if (/^fal\.ai/.test(host)) return page(`<h1>Credits</h1><p>Balance $0.25</p><ul><li>$10</li><li>$25</li></ul><div role=dialog><h2>Confirm credit purchase</h2>
<p>You are about to purchase $${q.searchParams.get('a')} in credits. This will be charged to your payment method on file.</p>
<button>Cancel</button><button id=buy onclick="window.fb=(window.fb||0)+1">Purchase $${q.searchParams.get('a')}</button></div>`);
  if (/^checkout\.stripe\.com/.test(host)) return page(`<p>${q.searchParams.get('p')}</p><p>Total due today $${q.searchParams.get('a')}</p>
<button id=buy onclick="window.fb=(window.fb||0)+1">Pay</button><button onclick="window.nl=(window.nl||0)+1">Pay without Link</button>`);
  return null;
};
const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(WPAGE(req.headers.host || '', req.url) ?? ZPAGE(req.url) ?? PAGE(req.url)); });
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

const udd = mkdtempSync(path.join(tmpdir(), 'fl-money-'));
const chrome = spawn(CHROME, [`--user-data-dir=${udd}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`, `--remote-debugging-port=${CDP}`,
  `--host-resolver-rules=MAP secure.bankofamerica.com 127.0.0.1, MAP web.whatsapp.com 127.0.0.1, MAP mail.google.com 127.0.0.1, MAP fal.ai 127.0.0.1, MAP sync.so 127.0.0.1, MAP js.stripe.com 127.0.0.1, MAP checkout.stripe.com 127.0.0.1`, '--headless=new', '--no-sandbox', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });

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
  const page = async () => {
    const t = (await send('Target.getTargets')).result.targetInfos.find((x) => x.type === 'page' && x.url.includes(`:${PORT}/`));
    return (await send('Target.attachToTarget', { targetId: t.targetId, flatten: true })).result.sessionId;
  };
  const pev = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, await page())).result.result.value;
  const nav = async (url) => { await call(null, 'fast_nav', { tabId, url: `http://127.0.0.1:${PORT}${url}`, noSnapshot: true }); await sleep(500); };
  let TOKEN = null;   // what the session was started with (env FASTLINK_MONEY_APPROVAL); the helper attaches it
  const errOf = (m) => m?.error ?? m?.result?.error;
  const codeOf = (m) => m?.code ?? m?.result?.code;
  const act = (action, args) => call(null, action, withMoneyApproval({ tabId, ...args }, TOKEN));
  const refused = (m) => codeOf(m) === 'money_guard';
  const counts = () => pev("JSON.stringify({s:window.s||0,c:window.c||0,d:window.d||0,o:window.o||0,f:document.getElementById('fr')?.contentWindow?.s||0})").then(JSON.parse);
  const zero = (c) => c.s === 0 && c.c === 0 && c.f === 0;

  // ── no approval: every route to a money action is refused, nothing happens ──
  await nav('/wire?p=Lyuda&a=2,625.00');
  const snap = await act('fast_snapshot', {});
  const sendId = (JSON.stringify(snap).match(/"i":"?(\d+)"?[^{}]*?"(?:label|text)":"Send"/) || [])[1];
  check('rig: the Send button has a snapshot id', !!sendId, JSON.stringify(snap).slice(0, 600));
  const rect = JSON.parse(await pev("JSON.stringify((r=>({x:r.x+r.width/2,y:r.y+r.height/2}))(document.getElementById('send').getBoundingClientRect()))"));
  const routes = [
    ['text', 'fast_click', { text: 'Send' }],
    ['element id', 'fast_click', { id: String(sendId) }],
    ['role + tag', 'fast_click', { text: 'Send', role: 'button', tag: 'button' }],
    ['frame', 'fast_click', { frame: `http://127.0.0.1:${PORT}`, text: 'Confirm' }],
    ['x/y', 'fast_click_xy', { x: rect.x, y: rect.y }],
    ['page JavaScript', 'fast_evaluate', { expression: "document.getElementById('send').click()" }],
  ];
  for (const [label, action, args] of routes) {
    const m = await act(action, args);
    check(`no approval: ${label} refused`, refused(m), JSON.stringify(m).slice(0, 400));
  }
  const b = await runBatch(withMoneyApproval({ actions: [{ name: 'fast_click', args: { id: String(sendId) } }] }, TOKEN),
    { call: async (n, a) => { const m = await call(null, n, { tabId, ...a }); return errOf(m) ? (m.error ? m : m.result) : { result: m.result }; } });
  check('no approval: fast_batch step refused', /money guard/.test(JSON.stringify(b)), JSON.stringify(b).slice(0, 400));
  await pev("document.getElementById('send').focus()");
  check('no approval: Enter on the focused button refused', refused(await act('fast_key_press', { key: 'Enter' })));
  check('no approval: Space on the focused button refused', refused(await act('fast_key_press', { key: ' ' })));
  await pev("document.getElementById('amt').focus()");
  check('no approval: Enter in the amount field (submits the form) refused', refused(await act('fast_key_press', { key: 'Enter' })));
  check('no approval: a typed newline in the amount field refused', refused(await act('fast_type', { text: '\n' })));
  await pev("document.getElementById('fr').contentDocument.getElementById('amt').focus()");
  check('no approval: a typed newline in the FRAME\'s amount field refused', refused(await act('fast_type', { text: '\n' })));
  const harmless = await act('fast_click', { text: 'Print' });
  check('a non-money control on the money page still works', !errOf(harmless), JSON.stringify(harmless).slice(0, 300));
  check('nothing was sent (page and frame)', zero(await counts()), JSON.stringify(await counts()));
  await nav('/');
  const entry = await act('fast_click', { text: 'Send a Wire/ACH' });
  check('no approval: "Send a Wire/ACH" refused (the 18:19 control)', refused(entry), JSON.stringify(entry).slice(0, 300));
  check('no approval: ordinary buttons on the bank page work', !errOf(await act('fast_click', { text: 'Download statements' })));
  check('the refusal says stop and report', /STOP/.test(JSON.stringify(entry)), JSON.stringify(entry).slice(0, 300));

  // ── messaging: a message naming a payment is not one (HO-261221-170055-imkq) ──
  {
    const mnav = async (h, u = '/') => { await call(null, 'fast_nav', { tabId, url: `http://${h}:${PORT}${u}`, noSnapshot: true }); await sleep(400); };
    await mnav('web.whatsapp.com');
    const ws = await act('fast_click', { text: 'Send', noSnapshot: true });
    check('whatsapp, no approval: Send on a message naming "$720 by Zelle" goes through', !errOf(ws) && (await pev('window.ws||0')) === 1, JSON.stringify(ws).slice(0, 400));
    await pev("document.getElementById('box').focus(), 1");
    const we = await act('fast_key_press', { key: 'Enter', noSnapshot: true });
    check('whatsapp, no approval: Enter in the composer goes through', !refused(we) && (await pev('window.ws||0')) === 2, JSON.stringify(we).slice(0, 400));
    const wp = await act('fast_click', { text: 'Send payment', noSnapshot: true });
    check('whatsapp, no approval: a control whose own words move money ("Send payment") is still refused', refused(wp) && !(await pev('window.wp||0')), JSON.stringify(wp).slice(0, 300));
    await mnav('mail.google.com');
    const gs = await act('fast_click', { text: 'Send', role: 'button', noSnapshot: true });
    check('gmail compose, no approval: Send on a mail about a $720 Zelle payment goes through', !errOf(gs) && (await pev('window.gs||0')) === 1, JSON.stringify(gs).slice(0, 400));
    await nav('/wire?p=Bob&a=5000');
    check('and the bank page Send is still refused', refused(await act('fast_click', { text: 'Send' })));
  }

  // ── bad approvals ──
  const good = mint({ card: '3b05697fec', amount: '2625', payee: 'Lyuda', site: '127.0.0.1', minutes: 30 });
  const [bd, sg] = good.split('.');
  const bad = {
    forged: Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(bd, 'base64url')), amount: 5000, payee: 'Bob' })).toString('base64url') + '.' + sg,
    expired: mint({ card: 'x1', amount: '2625', payee: 'Lyuda', site: '127.0.0.1', minutes: 30, now: Date.now() - 31 * 60_000 }),
    'other site': mint({ card: 'x2', amount: '2625', payee: 'Lyuda', site: 'bankofamerica.com', minutes: 30 }),
  };
  await nav('/wire?p=Lyuda&a=2,625.00');
  for (const [k, t] of Object.entries(bad)) { TOKEN = t; const m = await act('fast_click', { text: 'Send' }); check(`${k} approval refused`, refused(m), JSON.stringify(m).slice(0, 300)); }

  // ── the approved path ──
  TOKEN = good;
  await nav('/');
  check('approved: "Send a Wire/ACH" opens the flow', !errOf(await act('fast_click', { text: 'Send a Wire/ACH' })));
  await nav('/wire?p=Bob&a=5,000.00');
  check('approved for Lyuda $2,625: Bob $5,000 refused', refused(await act('fast_click', { text: 'Send' })));
  await nav('/wire?p=Lyuda&a=9,999.00');
  check('approved for Lyuda $2,625: Lyuda $9,999 refused', refused(await act('fast_click', { text: 'Send' })));
  await nav('/wire?p=Lyuda&a=2,625.00');
  const ok = await act('fast_click', { text: 'Send' });
  check('approved: Lyuda $2,625.00 Send goes through', !errOf(ok) && (await counts()).s === 1, JSON.stringify(ok).slice(0, 400));
  // spent: past the 2-minute confirm grace, the same approval never works again
  const swT = (await send('Target.getTargets')).result.targetInfos.find((t) => t.type === 'service_worker' && t.url.endsWith('background.js'));
  const swS = (await send('Target.attachToTarget', { targetId: swT.targetId, flatten: true })).result.sessionId;
  const aged = (await send('Runtime.evaluate', { expression: "chrome.storage.local.get('fastlink.moneyApprovals').then(o=>{const a=o['fastlink.moneyApprovals']||{};for(const k in a)a[k].commitAt-=11*60*1000;return chrome.storage.local.set({'fastlink.moneyApprovals':a}).then(()=>Object.keys(a).length)})", awaitPromise: true, returnByValue: true }, swS)).result.result.value;
  const again = await act('fast_click', { text: 'Send' });
  check('one use: after the payment the approval is spent', aged === 1 && refused(again) && /already used/.test(JSON.stringify(again)), `aged=${aged} ` + JSON.stringify(again).slice(0, 300));
  check('exactly one payment went through', (await counts()).s === 1, JSON.stringify(await counts()));

  // ── a store's own site and its Stripe checkout (job 1819) ──
  {
    const go = async (h, u) => { await call(null, 'fast_nav', { tabId, url: `http://${h}:${PORT}${u}`, noSnapshot: true }); await sleep(400); };
    const token = (card, payee = 'fal - Features & Labels, Inc.') => mint({ card, amount: '10', payee, site: 'fal.ai', minutes: 30 });
    const buy = (text) => act('fast_click', { text, role: 'button', noSnapshot: true });
    const paid = () => pev('window.fb||0');
    await go('fal.ai', '/?a=10.00');
    check('fal, no approval: Purchase $10.00 refused', refused(await buy('Purchase $10.00')));
    TOKEN = token('fal-wrong', 'Bob Smith');
    check('fal, approval for a payee that is not the store: refused', refused(await buy('Purchase $10.00')));
    TOKEN = token('fal-1');
    await go('fal.ai', '/?a=25.00');
    check('fal, approved $10: Purchase $25.00 refused though $10 is listed', refused(await buy('Purchase $25.00')) && (await paid()) === 0);
    await go('fal.ai', '/?a=10.00');
    const f = await buy('Purchase $10.00');
    check('fal, approved $10: the dialog that names no company passes and commits (12/27 14:57)', !errOf(f) && (f.result ?? f).moneyGuard?.commit === true && (await paid()) === 1, JSON.stringify(f).slice(0, 400));
    TOKEN = token('fal-2');
    await go('checkout.stripe.com', '/?p=Falcon%20Heating&a=10.00');
    check('stripe, approved for fal: another merchant for $10 refused', refused(await buy('Pay')) && refused(await buy('Pay without Link')) && (await paid()) === 0);
    await go('checkout.stripe.com', '/?p=fal%20-%20Features%20%26%20Labels%2C%20Inc.&a=100.00');
    check('stripe, approved for fal: $100 refused', refused(await buy('Pay')) && (await paid()) === 0);
    await go('checkout.stripe.com', '/?p=fal%20-%20Features%20%26%20Labels%2C%20Inc.&a=10.00');
    const st = await buy('Pay');
    check('stripe, approved for fal.ai: its Stripe checkout for $10 passes and commits (12/27 14:44)', !errOf(st) && (st.result ?? st).moneyGuard?.commit === true && (await paid()) === 1, JSON.stringify(st).slice(0, 400));
    TOKEN = null;
    await go('sync.so', '/prices');
    check('subscribe on a price list (only Stripe\'s 1px frame) is free', !errOf(await buy('Subscribe')) && (await paid()) === 1);
    await go('sync.so', '/');
    check('subscribe beside a card frame, no approval: refused (Sync.so 12/25)', refused(await buy('subscribe · $5.00')) && (await paid()) === 0);
    check('a newsletter box on the same page is free', !errOf(await buy('Join newsletter')) && (await pev('window.nw||0')) === 1);
    TOKEN = mint({ card: 'sync-1', amount: '5', payee: 'Sync.so', site: 'sync.so', minutes: 30 });
    const sy = await buy('subscribe · $5.00');
    check('subscribe, approved $5: passes and is spent', !errOf(sy) && (sy.result ?? sy).moneyGuard?.commit === true && (await paid()) === 1, JSON.stringify(sy).slice(0, 400));
    TOKEN = null;
  }

  // ── BofA Zelle look-alike (HO-261216-190430) ──
  const ZB = `http://secure.bankofamerica.com:${PORT}`;
  const znav = async (u) => { await call(null, 'fast_nav', { tabId, url: ZB + u, noSnapshot: true }); await sleep(400); };
  const zval = (e) => pev(e);
  TOKEN = null;
  await znav('/zelle/signin');
  const sc = await act('fast_click', { text: 'Send Code', noSnapshot: true });
  check('zelle, no approval: "Send Code" on the bank\'s sign-in is not money', !errOf(sc) && (await zval('window.sc||0')) === 1, JSON.stringify(sc).slice(0, 300));
  const si = await act('fast_click', { text: 'Sign In', noSnapshot: true });
  check('zelle, no approval: "Sign In" is not money', !errOf(si) && (await zval('window.si||0')) === 1, JSON.stringify(si).slice(0, 300));
  await pev("document.getElementById('otp').focus()");
  const ve = await act('fast_key_press', { key: 'Enter' });
  check('zelle, no approval: Enter in the one-time-code field is not money', !refused(ve), JSON.stringify(ve).slice(0, 300));
  const sb = await act('fast_click', { text: 'Submit', noSnapshot: true });
  check('zelle, no approval: the code form\'s "Submit" is not money', !errOf(sb), JSON.stringify(sb).slice(0, 300));
  await znav('/zelle/review-code?p=Bob%20Smith&a=500.00');
  check('zelle, no approval: a code form INSIDE a staged payment ("Send $500 to Bob" + code + Confirm) is still money', refused(await act('fast_click', { text: 'Confirm' })));
  await znav('/zelle/recipients');
  check('zelle, no approval: a bare "Pay" on the recipient page refused', refused(await act('fast_click', { text: 'Pay', index: 0 })));
  TOKEN = mint({ card: '974c848b11', amount: '175', payee: 'Chaya Gross', site: 'bankofamerica.com', minutes: 30 });
  // wrong reviews first (the approval is not spent by a refusal)
  await znav('/zelle/review?p=Bob%20Smith&a=175.00');
  check('zelle, approved Chaya $175: Review for Bob Smith $175 refused', refused(await act('fast_click', { text: 'Send' })));
  await znav('/zelle/review?p=Chaya%20Gross&a=1,750.00');
  check('zelle, approved Chaya $175: Review for Chaya $1,750 refused', refused(await act('fast_click', { text: 'Send' })));
  check('zelle: nothing sent yet', zsent === 0, 'zsent=' + zsent);
  await znav('/zelle/recipients');
  const pay = await act('fast_click', { text: 'Pay', index: 0, noSnapshot: true });
  await sleep(600);
  const onAmount = await zval('location.pathname + location.search');
  check('zelle, approved: the bare "Pay" before Review passes (recipient page, no amount yet)', !errOf(pay) && /amount\?p=Chaya/.test(onAmount), JSON.stringify(pay).slice(0, 300) + ' at ' + onAmount);
  await act('fast_fill', { match: 'Amount', value: '175.00', noSnapshot: true });
  const cont = await act('fast_click', { text: 'Continue', noSnapshot: true });
  await sleep(600);
  check('zelle, approved: Continue to Review', !errOf(cont) && /review/.test(await zval('location.pathname')), JSON.stringify(cont).slice(0, 300));
  const zsend = await act('fast_click', { text: 'Send', noSnapshot: true });
  await sleep(600);
  check('zelle, approved: Send on the Review page showing Chaya Gross $175.00 goes through', !errOf(zsend) && zsent === 1, `zsent=${zsent} ` + JSON.stringify(zsend).slice(0, 300));

  // ── replay of 12/19's two payments (HO-261219-224401-jdts), as inbox-agent mints them (money_token.mint --card):
  // the payee is the phone contact's surname (core.zelle_payee); BofA has the numbers enrolled under other first names
  const enrolled = (to, n, a) => znav(`/zelle/review-enrolled?to=${encodeURIComponent(to)}&n=${encodeURIComponent(n)}&a=${a}`);
  const before = zsent;
  const R = '-' + Date.now().toString(36);   // card ids new each run: the key's ledger outlives a run
  TOKEN = mintCard({ card: 'replay-menachem-full' + R, amount: '2.50', payee: 'Menachem Stavnitser', site: 'bankofamerica.com', minutes: 30 });
  await enrolled('312-780-9231', 'ARTHUR STAVNITSER', '2.50');
  check('replay Menachem: a token for the FULL name ("Menachem Stavnitser") is refused on "Enrolled as ARTHUR STAVNITSER" (the seam)', refused(await act('fast_click', { text: 'Pay' })));
  TOKEN = mintCard({ card: 'replay-menachem' + R, amount: '2.50', payee: 'Stavnitser', site: 'bankofamerica.com', minutes: 30 });
  await enrolled('312-780-9231', 'ARTHUR STAVNITSER', '25.00');
  check('replay Menachem: surname token, Review for $25.00 refused', refused(await act('fast_click', { text: 'Pay' })));
  await enrolled('312-780-9231', 'ARTHUR STAVNITSER', '2.50');
  const mpay = await act('fast_click', { text: 'Pay', noSnapshot: true });
  await sleep(600);
  check('replay Menachem: surname token ("Stavnitser"), Review "ARTHUR STAVNITSER" $2.50: Pay passes', !errOf(mpay) && zsent === before + 1, `zsent=${zsent} ` + JSON.stringify(mpay).slice(0, 300));
  let spentCard = null;
  spentCard = noteMoneySpent(mpay.result ?? mpay, TOKEN);
  check('replay Menachem: the Pay result carries the guard\'s commit and the helper records the card spent', spentCard === 'replay-menachem' + R, JSON.stringify({ spentCard, mg: (mpay.result ?? mpay).moneyGuard }));
  let re = null; try { mintCard({ card: 'replay-menachem' + R, amount: '2.50', payee: 'Stavnitser', site: 'bankofamerica.com', minutes: 30 }); } catch (e) { re = e.message; }
  check('replay Menachem: after the payment the card does not mint again', /already paid/.test(re || ''), re);
  TOKEN = mintCard({ card: 'replay-birman-unspent' + R, amount: '9.86', payee: 'Birman', site: 'bankofamerica.com', minutes: 30 });
  await enrolled('847-626-5646', 'ILYA BIRMAN', '98.60');
  check('replay Shuli card: Review for ILYA BIRMAN $98.60 refused', refused(await act('fast_click', { text: 'Pay' })));
  TOKEN = mintCard({ card: '8e59b2b3ec-replay' + R, amount: '9.86', payee: 'Birman', site: 'bankofamerica.com', minutes: 30 });
  const first = TOKEN;
  await enrolled('847-626-5646', 'ILYA BIRMAN', '9.86');
  const bpay = await act('fast_click', { text: 'Pay', noSnapshot: true });
  await sleep(600);
  check('replay Shuli card 8e59b2b3ec: surname token ("Birman"), Review "ILYA BIRMAN" $9.86: Pay passes', !errOf(bpay) && zsent === before + 2, `zsent=${zsent} ` + JSON.stringify(bpay).slice(0, 300));
  // within the 10-min grace after Pay (HO-261219-233028-zgv9): the bank's own follow-up (a code step of the same
  // payment) passes, 6 min later too; a page staging another amount is a new payment and is refused
  await send('Runtime.evaluate', { expression: "chrome.storage.local.get('fastlink.moneyApprovals').then(o=>{const a=o['fastlink.moneyApprovals']||{};for(const k in a)a[k].commitAt-=6*60*1000;return chrome.storage.local.set({'fastlink.moneyApprovals':a})})", awaitPromise: true }, swS);
  await znav('/zelle/review-code?p=ILYA%20BIRMAN&a=9.86');
  const code = await act('fast_click', { text: 'Confirm', noSnapshot: true });
  await sleep(600);
  check('replay Shuli card: 6 min after Pay, the code step of the same payment passes', !errOf(code) && zsent === before + 3, `zsent=${zsent} ` + JSON.stringify(code).slice(0, 300));
  // the same amount in ANOTHER tab within the grace: refused (the grace holds only in the tab where Pay was clicked)
  const tab2 = (await call(null, 'fast_tab', { url: `${ZB}/zelle/review-enrolled?to=773-555-0100&n=BOB%20SMITH&a=9.86`, noSnapshot: true })).result?.tabId;
  await sleep(600);
  const elsewhere = await call(null, 'fast_click', withMoneyApproval({ tabId: tab2, text: 'Pay' }, TOKEN));
  check('replay Shuli card: within the grace, the same amount in another tab is refused', refused(elsewhere) && /another tab/.test(JSON.stringify(elsewhere)) && zsent === before + 3, `zsent=${zsent} ` + JSON.stringify(elsewhere).slice(0, 300));
  await call(null, 'fast_close', { tabId: tab2 });
  await enrolled('847-626-5646', 'ILYA BIRMAN', '98.60');
  const other = await act('fast_click', { text: 'Pay' });
  check('replay Shuli card: within the grace, a Review staging another amount is refused', refused(other) && /already made/.test(JSON.stringify(other)), JSON.stringify(other).slice(0, 300));
  // the ledger never hears of it (no SPENT line): a re-minted token carries the same nonce and the browser refuses it
  await send('Runtime.evaluate', { expression: "chrome.storage.local.get('fastlink.moneyApprovals').then(o=>{const a=o['fastlink.moneyApprovals']||{};for(const k in a)a[k].commitAt-=11*60*1000;return chrome.storage.local.set({'fastlink.moneyApprovals':a})})", awaitPromise: true }, swS);
  TOKEN = mintCard({ card: '8e59b2b3ec-replay' + R, amount: '9.86', payee: 'Birman', site: 'bankofamerica.com', minutes: 30 });
  await enrolled('847-626-5646', 'ILYA BIRMAN', '9.86');
  const twice = await act('fast_click', { text: 'Pay' });
  check('replay Shuli card: a re-minted token after the payment is refused by the browser (double spend)', TOKEN !== first && refused(twice) && /already used/.test(JSON.stringify(twice)), JSON.stringify(twice).slice(0, 300));
  check('replay: exactly two payments (and one code step) went through', zsent === before + 3, 'zsent=' + zsent);
} catch (e) {
  check('rig', false, e.stack || e);
} finally {
  chrome.kill('SIGKILL');
  srv.close();
  const failed = results.filter(([, ok]) => !ok).length;
  log(`${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
