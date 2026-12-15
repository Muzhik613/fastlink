// Manual e2e (not in npm test):
//   node --import ./fastlink-relay/test/register.mjs fast-ext/test/e2e-upload.mjs <fast-ext dir> <chromium binary>
// fb#47: WhatsApp Web said "3 files you tried adding are not supported" for three H.264 MP4s that
// fast_upload put in. This page is built like WA's attach menu: Document (accept="*"),
// Photos & videos (image/*,video/mp4,video/3gpp,video/quicktime, multiple) and New sticker
// (image/*, one file). Its own MAIN-world change handler checks each File.type against the
// input's list, the way WA does, and says "N files you tried adding are not supported".
// Files go through the relay's checkUpload (the real typing), then the real extension.
// fb#48: a 50 MB H.264 MP4 goes through the relay's real staging (uploadPart in 6 MB parts,
// resolveStaged, stageRequest behind a device-token /upload), the extension downloads it and
// hands it to the page in pieces; the page hashes the File it got.
import { createRequire } from 'node:module';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { checkUpload, uploadPart, resolveStaged, stageRequest, UPLOAD_PART_MAX_BYTES } from '../../fastlink-relay/src/upload.js';
import { fakeStorage } from '../../fastlink-relay/test/helpers.mjs';
const require = createRequire(new URL('../../fastlink-relay/package.json', import.meta.url));
const { WebSocketServer } = require('ws');

const EXT = path.resolve(process.argv[2] || new URL('..', import.meta.url).pathname);
const CHROME = process.argv[3];
if (!CHROME) { console.error('usage: node --import ./fastlink-relay/test/register.mjs e2e-upload.mjs <fast-ext dir> <chromium binary>'); process.exit(2); }
const PORT = 18798, CDP = 9360;
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

const WA = `<!doctype html><html><body><h1>Chat</h1>
<ul id=menu>
 <li><span>Document</span><input type=file accept="*" multiple></li>
 <li><span>Photos &amp; videos</span><input type=file accept="image/*,video/mp4,video/3gpp,video/quicktime" multiple></li>
 <li><span>New sticker</span><input type=file accept="image/*"></li>
</ul><p id=out></p>
<script>
const ok = (accept, f) => accept === '*' || accept.split(',').some((a) => a.endsWith('/*') ? f.type.startsWith(a.slice(0, -1)) : f.type === a);
window.got = [];
const hex = async (f) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', await f.arrayBuffer()))].map((b) => b.toString(16).padStart(2, '0')).join('');
for (const el of document.querySelectorAll('input[type=file]')) el.addEventListener('change', async () => {
  const files = [...el.files];
  const bad = files.filter((f) => !ok(el.accept, f));
  window.got.push({ input: el.previousElementSibling.textContent, types: files.map((f) => f.type), sizes: files.map((f) => f.size), sha: await Promise.all(files.map(hex)), bad: bad.length });
  document.getElementById('out').textContent = bad.length ? bad.length + ' files you tried adding are not supported' : 'preview ' + files.length;
});
</script></body></html>`;

// The relay's staging, run for real on a fake DO storage; /upload checks the device token.
const stageRelay = { ctx: { storage: fakeStorage() } };
const uploadHits = [];
const srv = http.createServer(async (req, res) => {
  if (req.url.startsWith('/upload')) {
    uploadHits.push(req.headers.authorization || '');
    if (req.headers.authorization !== 'Bearer tok') { res.writeHead(401); return res.end(); }
    const r = await stageRequest(stageRelay, new Request('http://x/__stage?id=' + new URL(req.url, 'http://x').searchParams.get('stage')));
    res.writeHead(r.status, { 'content-type': 'application/octet-stream' });
    return res.end(Buffer.from(await r.arrayBuffer()));
  }
  res.writeHead(200, { 'content-type': 'text/html' }); res.end(WA);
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
const results = [];
const check = (name, ok, detail = '') => { results.push([name, ok]); log(ok ? 'PASS' : 'FAIL', name, ok ? '' : String(detail).slice(0, 800)); };

// Three real H.264 MP4s (and one JPEG), typed the way the relay types them.
const dir = mkdtempSync(path.join(tmpdir(), 'fl-up-'));
const media = (name, args) => { execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...args, path.join(dir, name)]); return { name, data: readFileSync(path.join(dir, name)).toString('base64') }; };
const mp4s = [1, 2, 3].map((n) => media(`clip${n}.mp4`, ['-f', 'lavfi', '-i', `testsrc=d=${n}:s=160x120`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p']));
const typed = (files) => checkUpload({ files }).args.files;

const udd = mkdtempSync(path.join(tmpdir(), 'fl-upload-'));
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

  const t = await call('fast_tab', { url: `http://127.0.0.1:${PORT}/wa`, background: true, noSnapshot: true });
  const tabId = t.result?.tabId;
  await sleep(500);
  const pt = (await send('Target.getTargets')).result.targetInfos.find((x) => x.type === 'page' && x.url.includes('/wa'));
  const ps = (await send('Target.attachToTarget', { targetId: pt.targetId, flatten: true })).result.sessionId;
  const page = async () => (await ev('({ got: window.got, out: document.getElementById("out").textContent })', ps)).result.result.value;
  // the page's change handler hashes what it got (async): wait for its report
  const pageAfter = async () => { for (let i = 0; i < 200; i++) { const v = await page(); if (v.got.length) return v; await sleep(50); } return page(); };
  const reset = () => ev('window.got = []; document.getElementById("out").textContent = ""; 1', ps);

  // 1. the relay types MP4s as video/mp4 whatever the caller sent (none, octet-stream, wrong)
  const ty = typed([{ ...mp4s[0] }, { ...mp4s[1], type: 'application/octet-stream' }, { ...mp4s[2], type: 'image/jpeg' }]);
  check('relay: three MP4s typed video/mp4', ty.every((f) => f.type === 'video/mp4'), JSON.stringify(ty.map((f) => f.type)));

  // 2. no selector: of three inputs, Photos & videos is the one picked; the page accepts all 3
  let r = await call('fast_upload', { tabId, files: ty });
  let p = await pageAfter();
  check('no selector: Photos & videos picked, page accepts the 3 videos',
    r.result?.input?.label === 'Photos & videos' && p.got.length === 1 && p.got[0].bad === 0 && p.got[0].types.join() === 'video/mp4,video/mp4,video/mp4' && p.out === 'preview 3',
    JSON.stringify([r.result || r.error, p]));
  await reset();

  // 3. the caller's selector names the sticker input: refused before the page sees anything
  r = await call('fast_upload', { tabId, files: ty, selector: 'li:nth-child(3) input' });
  p = await page();
  const e = r.result || r;
  check('selector on the sticker input: accept_mismatch, names the inputs that fit, page untouched',
    e.code === 'accept_mismatch' && (e.fits || []).some((i) => i.label === 'Photos & videos') && p.got.length === 0,
    JSON.stringify([e, p]));
  await reset();

  // 4. control (the fb#47 failure): untyped videos would have reached WA as octet-stream; the
  //    extension now refuses that instead of letting the site say "not supported"
  r = await call('fast_upload', { tabId, files: mp4s.map((f) => ({ ...f, type: 'application/octet-stream' })), selector: 'li:nth-child(2) input' });
  p = await page();
  check('control: octet-stream videos on Photos & videos refused before the page sees them', (r.result || r).code === 'accept_mismatch' && p.got.length === 0, JSON.stringify([r.result || r, p]));
  await reset();

  // 5. images: several JPEGs still go to Photos & videos (the sticker input takes one file)
  const jpgs = typed([1, 2].map((n) => media(`p${n}.jpg`, ['-f', 'lavfi', '-i', 'testsrc=s=64x64', '-frames:v', '1'])));
  r = await call('fast_upload', { tabId, files: jpgs });
  p = await pageAfter();
  check('two JPEGs: Photos & videos, accepted', r.result?.input?.label === 'Photos & videos' && p.out === 'preview 2', JSON.stringify([r.result || r, p]));
  await reset();

  // 6. fb#48: a 50 MB phone video at full quality, staged on the relay and downloaded
  const big = media('big.mp4', ['-f', 'lavfi', '-i', 'testsrc2=d=40:s=1280x720:r=30', '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-pix_fmt', 'yuv420p', '-fs', String(52 * 1024 * 1024)]);
  const bytes = Buffer.from(big.data, 'base64');
  const sha = createHash('sha256').update(bytes).digest('hex');
  let stage = null;
  for (let off = 0; off < bytes.length; off += UPLOAD_PART_MAX_BYTES) {
    const part = bytes.subarray(off, off + UPLOAD_PART_MAX_BYTES).toString('base64');
    const a = await uploadPart(stageRelay, stage ? { stage, offset: off, data: part } : { name: 'big.mp4', size: bytes.length, data: part });
    if (a.error) throw new Error(a.error);
    stage = a.stage;
  }
  const st = await resolveStaged(stageRelay, checkUpload({ files: [{ name: 'big.mp4', stage }] }).args);
  const t0 = Date.now();
  r = await call('fast_upload', { tabId, files: st.args.files }, 120000);
  const ms = Date.now() - t0;
  p = await pageAfter();
  log(`50 MB: ${(bytes.length / 1048576).toFixed(1)} MB, fast_upload ${ms} ms`);
  check('50 MB MP4: staged, downloaded with the device token, page gets the exact bytes as video/mp4 on Photos & videos',
    bytes.length >= 50 * 1024 * 1024 && r.result?.input?.label === 'Photos & videos' && p.got[0]?.types[0] === 'video/mp4' && p.got[0]?.sizes[0] === bytes.length && p.got[0]?.sha[0] === sha && uploadHits.at(-1) === 'Bearer tok',
    JSON.stringify([r.result || r, { ...p.got[0], sha: p.got[0]?.sha?.[0]?.slice(0, 12) }, sha.slice(0, 12), bytes.length, uploadHits]));
} catch (e) {
  check('rig', false, e.stack || e);
} finally {
  chrome.kill('SIGKILL');
  srv.close();
  const failed = results.filter(([, ok]) => !ok).length;
  log(`${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
