// Manual e2e (not in npm test): node fast-ext/test/e2e-names.mjs <fast-ext dir> <chromium binary>
// HO-261217-111255: Monticello's sign-in frame (same-origin, Prototype.js page) read its <input type=button value=Next>
// as "" because page.js ran there without cardMask.js. Env:
//   PROTOTYPE_JS=<prototype-1.6.0.3.js>  load Prototype.js in the frame (it patches built-ins, adds Array#toJSON)
//   PAGEJS_ONLY=1                         put page.js alone in the frame first (aliya's state) and read through it directly
//   SECURE_CERT/SECURE_KEY=<pem>          run against a secure build (locked, sealed calls) on https://snl.monticelloam.com
import { createRequire } from 'node:module';
import http from 'node:http';
import https from 'node:https';
import { seal, unseal, deriveKeys, newLockCode } from '../secure-only/src/secure/sealed.js';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(new URL('../../fastlink-relay/package.json', import.meta.url));
const { WebSocketServer } = require('ws');

const EXT = path.resolve(process.argv[2] || new URL('..', import.meta.url).pathname);
const CHROME = process.argv[3];
if (!CHROME) { console.error('usage: node --import ./fastlink-relay/test/register.mjs e2e-select.mjs <fast-ext dir> <chromium binary>'); process.exit(2); }
const PORT = 18791, CDP = 9357, HTTPS_PORT = 18443;
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

const SECURE = !!process.env.SECURE_CERT;
const handler = (req, res) => { if (req.url === '/prototype.js' && process.env.PROTOTYPE_JS) { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(readFileSync(process.env.PROTOTYPE_JS)); return; }
  res.writeHead(200, { 'content-type': 'text/html' }); res.end(req.url.startsWith('/frame') ? FRAME : PAGE); };
const srv = http.createServer(handler);
const FRAME = '<!doctype html><script src="/prototype.js"></script><script>String.prototype.trim = function(){ return this.replace(/^\\s*|\\s*$/g,"") }</script><body><input id="txtAcct" name="txtAcct" type="text" style="width: 100px" autocomplete="off"><input name="txtAcctHold" type="hidden" id="txtAcctHold"><input id="txtUser" name="txtUser" type="text" style="width: 100px" autocomplete="off"><input id="btnNext" type="button" value="Next" onclick="void 0"><input name="loginbtn" type="button" id="loginbtn" value="Logon"></body>';
const DIAG = '(()=>{const w=document.querySelector("iframe").contentWindow;const names=["CM","GATE","gateRefusal","MONEY","moneyRefusal","keyTarget","SELECTOR","SKIP_SUBTREE","MAX_INDEX","SLICE_MS","SNAP_SLICE_MS","MAX_WALK","HUGE_INDEX","CONTROL_TAGS","CONTROL_ROLES","CONTROL_BONUS","Q_EXACT","FIELD_WEIGHT","isControlItem","visible","labelProxyRect","CHECK_ROLES","checkedOf","WIDGET_INPUT_SEL","hiddenInputBox","shownValueOf","showsValue","CONTROL_ANCESTOR_SEL","pointerContent","byIdIn","lookupId","resolveIdRefs","implicitRoleOf","cleanLabel","labelFor","containerLabel","ownedFrameDoc","WALK_MAX_NODES","WALK_MAX_ROOTS","WALK_MAX_MS","walkDeep","offsetFor","INDEX","isOptionEntry","collapseRepeat","liveKindOf","refreshLiveEntry","clickInnerText","refreshText","makeClickEntry","makeContentEntry","classifyElement","indexElement","unindexElement","INIT","ensureInitStack","stepInitWalk","buildIndexAsync","INIT_FLOOR","INIT_CHUNK","populateIndexAsync","PENDING","nowMs","yieldControl","nextWork","stepCursor","hasPending","drainSteps","drainPendingSync","scheduleDrain","STORM_WINDOW_MS","STORM_RATE","IDLE_MS","isOwnMutation","ACTIVITY_MS","pageActivity","settleDom","disconnectObserver","STORM_RETRY_MS","REACT_OPENER_MS","setupObserver","armObserver","observerLive","maybeIdleSuspend","initIndex","OVERLAY_CONTAINERS","OVERLAY_MAX_ELS","OVERLAY_BUDGET_MS","collectOverlayEls","servedLabel","itemKind","noteServedDeep","DIALOG_SEL","activeDialogRoot","BACKDROP_HINT","modalLayers","dialogLabel","serializeSnapshot","KEY_CODES","keyInit","ARIA_PANEL_HOSTS","ariaPanelIds","outlineTitles","distinguishingSections","CREATE_WORD","NOT_CREATE_WORD","rankCreateButtons","explainedMiss","missHead","SCROLL_OVERLAP_PX","scrollDest","scrollOutcome","commitGate","rollUpFill","NON_FILL_TYPES","isEmptyFillable","ITEM_CAP_DEFAULT","CONTENT_CAP_DEFAULT","AUTO_ITEM_CAP","AUTO_CONTENT_CAP","RANK_INTERACTIVE_TAGS","RANK_INTERACTIVE_ROLES","rankItemScore","noteDropped","nearPenalty","capSnapshot","markTruncated","offscreenHint","explicitHint","autoHint","AUTO_SNAP_MAX_CHARS","AUTO_MIN_ITEMS","SETTLE_MAX_MS","SELECT_HOLD_MS","AUTO_WAIT_MS","AUTO_TEXT_TRIM","AUTO_ITEM_TEXT_TRIM","byteCapSnapshot","capAutoSnapshot","frontload","normMatch","elById","runPageAction","WROTE","MISS_KEEP","quoteList","closestNames","clickNames","nameOfCand","shortMiss","matchedNote","shortResult","WRITE_ACTIONS","FORM_STATE_MAX","formState","diffFormState","withChanged","PHASES","phase","withIdStale","ACTIVE_WAITS"];const own=names.filter(n=>Object.prototype.hasOwnProperty.call(w,n)).map(n=>n+":"+typeof w[n]);let cm;try{cm=w.eval("typeof CM===\\"undefined\\"?\\"undef\\":(CM===null?\\"null\\":(typeof CM+\\"/\\"+typeof CM.maskValue+\\"/\\"+(CM===window.__fastlinkCardMask)))")}catch(e){cm="THROW "+e.message}return {windowPropsThatCollide:own,lexicalCM:cm,hasFL:!!w.__fastlink,masks:w.__fastlink&&w.__fastlink.masksCards,globalCM:!!w.__fastlinkCardMask}})()';
const PAGE = '<!doctype html><title>Sign in</title><h1>Online Banking</h1><iframe src="/frame" width=600 height=200></iframe>\n<form id=f onsubmit="return false"><label for=u>User ID</label><input id=u name=userid autocomplete=username>\n<label for=p>Password</label><input id=p type=password name=pw autocomplete=current-password>\n<input type=submit value="SubmitVal" id=b1>\n<input type=button value="ButtonVal" id=b2>\n<button id=b3>ButtonText</button>\n<button id=b4><span>SpanText</span></button>\n<input type=image alt="ImageAlt" id=b5 src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">\n<a href="#" role=button id=b6>LinkText</a>\n<div role=button aria-label="AriaDiv" id=b7 tabindex=0></div>\n<x-btn id=b8></x-btn>\n<input type=submit value="AcSubmit" id=b9 autocomplete=current-password>\n\n\n</form>\n<script>customElements.define(\'x-btn\', class extends HTMLElement { constructor(){ super(); this.attachShadow({mode:\'open\'}).innerHTML=\'<button>ShadowBtn</button>\'; } });</script>';
const wss = new WebSocketServer({ noServer: true });
srv.on('upgrade', (req, sock, head) => wss.handleUpgrade(req, sock, head, (ws) => wss.emit('connection', ws, req)));
srv.listen(PORT);
let tsrv = null; if (SECURE) { tsrv = https.createServer({ cert: readFileSync(process.env.SECURE_CERT), key: readFileSync(process.env.SECURE_KEY) }, handler); tsrv.listen(HTTPS_PORT); }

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
let LOCK = null, sseq = Date.now();
const scall = async (action, args, ms = 25000) => {
  if (!LOCK) return call(null, action, args, ms);
  const seq = ++sseq;
  const frame = await seal(LOCK, 'req', { seq, ts: Date.now(), deadline: Date.now() + 29000, action, args });
  const r = await call(null, 'fast_sealed', frame, ms);
  const sf = r.result?.sealed || r.sealed;
  if (sf) return await unseal(LOCK, 'res', sf, seq);
  return r;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(100); } return false; };

let cdp, cid = 0;
const cpend = new Map();
const send = (method, params = {}, sessionId) => new Promise((r) => { const id = ++cid; cpend.set(id, r); cdp.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });
const results = [];
const check = (name, ok, detail = '') => { results.push([name, ok]); log(ok ? 'PASS' : 'FAIL', name, ok ? '' : String(detail).slice(0, 800)); };

const udd = mkdtempSync(path.join(tmpdir(), 'fl-raise-'));
const chrome = spawn(CHROME, [`--user-data-dir=${udd}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`, `--remote-debugging-port=${CDP}`,
  ...(SECURE ? [`--host-resolver-rules=MAP snl.monticelloam.com:443 127.0.0.1:${HTTPS_PORT}`, '--ignore-certificate-errors'] : []), '--headless=new', '--no-sandbox', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });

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


  const ORIGIN = SECURE ? 'https://snl.monticelloam.com' : `http://127.0.0.1:${PORT}`;
  if (SECURE) {
    const code = newLockCode();
    LOCK = await deriveKeys(code);
    await ev(`chrome.storage.local.set({ 'fastlink.lock': { code: ${JSON.stringify(code)}, allowlist: ['snl.monticelloam.com'] } }).then(() => 1)`, optSess);
    await sleep(800);
  }
  const t = await scall('fast_tab', { url: ORIGIN + '/', noSnapshot: true });
  console.log('TAB', JSON.stringify(t).slice(0, 300));
  await sleep(800);
  if (process.env.PAGEJS_ONLY) {
    const swT2 = (await send('Target.getTargets')).result.targetInfos.find((t) => t.type === 'service_worker' && t.url.endsWith('background.js'));
    const swS2 = (await send('Target.attachToTarget', { targetId: swT2.targetId, flatten: true })).result.sessionId;
    const tid = t.result?.tabId ?? t.tabId;
    const r = await send('Runtime.evaluate', { expression: `chrome.webNavigation.getAllFrames({tabId:${tid}}).then(async (fs) => { const f = fs.find((x) => x.frameId !== 0); await chrome.scripting.executeScript({ target: { tabId: ${tid}, frameIds: [f.frameId] }, world: 'MAIN', files: ['src/actions/page.js'] }); return f.frameId; })`, awaitPromise: true, returnByValue: true }, swS2);
    console.log('PAGEJS_ONLY into frame', JSON.stringify(r.result?.result?.value ?? r.result));
    // aliya's state: page.js in the frame, no mask there; read through page.js directly (no bridge re-inject)
    const pg = (await send('Target.getTargets')).result.targetInfos.find((x) => x.type === 'page' && x.url.startsWith(ORIGIN));
    const ps = (await send('Target.attachToTarget', { targetId: pg.targetId, flatten: true })).result.sessionId;
    const d = await send('Runtime.evaluate', { expression: `(async () => { const w = document.querySelector('iframe').contentWindow; const r = await w.__fastlink.run('fast_snapshot', { full: true }); const items = typeof r.items === 'string' ? JSON.parse(r.items) : (r.items || []); return { frameMask: !!w.__fastlinkCardMask, error: r.error || null, next: (items.find((i) => i.type === 'button' && /Next/.test(i.value || '')) || items.find((i) => i.type === 'button') || {}).text ?? null }; })()`, awaitPromise: true, returnByValue: true }, ps);
    const v = d.result?.result?.value || {};
    console.log('DIRECT', JSON.stringify(v));
    check('page.js without a mask in its frame still reads Next (same-origin parent mask)', v.frameMask === false && v.next === 'Next', JSON.stringify(v));
  }
  for (const opts of [{}, { frame: ORIGIN, full: true }]) {
    const snap = await scall('fast_snapshot', opts);
    const res = snap.result || snap;
    console.log('SNAP', JSON.stringify(opts), JSON.stringify(res.frames || res.items || res.error || res).slice(0, 1500));
    const its = opts.frame ? res.items : res.frames?.[0]?.items;
    check('snapshot items are an array ' + JSON.stringify(opts), Array.isArray(its), typeof its);
    if (Array.isArray(its)) check('Next reads as "Next" ' + JSON.stringify(opts), its.some((i) => i.text === 'Next'), JSON.stringify(its).slice(0, 300));
  }
  {
    const pg = (await send('Target.getTargets')).result.targetInfos.find((t) => t.type === 'page' && t.url.startsWith(ORIGIN));
    const ps = (await send('Target.attachToTarget', { targetId: pg.targetId, flatten: true })).result.sessionId;
    const d = await send('Runtime.evaluate', { expression: DIAG, returnByValue: true }, ps);
    console.log('DIAG', JSON.stringify(d.result?.result?.value ?? d.result));
  }
  for (const t of ['Next', 'Logon']) {
    const r = await scall('fast_click', { text: t, frame: ORIGIN, noSnapshot: true });
    check('click ' + t, !r.result?.error && !r.error, JSON.stringify(r.result?.error || r.error || '').slice(0, 200));
  }
} catch (e) {
  check('rig', false, e.stack || e);
} finally {
  chrome.kill('SIGKILL');
  srv.close(); tsrv?.close();
  const failed = results.filter(([, ok]) => !ok).length;
  log(`${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
