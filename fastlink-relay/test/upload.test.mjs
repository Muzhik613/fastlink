// fast_upload on the relay: files checked before anything is sent, too-old extensions
// refused, never a batch step, refused in read-only consent like any write.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeRelay, fakeSocket, mcpCall, reply, tick } from './helpers.mjs';
import { checkUpload, UPLOAD_INLINE_MAX_BYTES } from '../src/upload.js';
import { TOOLS } from '../tools.js';

const b64 = (s) => Buffer.from(s).toString('base64');

test('fast_upload is listed with files required', () => {
  const t = TOOLS.find((x) => x.name === 'fast_upload');
  assert.ok(t);
  assert.deepEqual(t.inputSchema.required, ['files']);
  assert.ok(t.inputSchema.properties.tabId && t.inputSchema.properties.browser);
  assert.ok(t.description.length <= 300);
});

test('checkUpload: names, base64, count and size caps', () => {
  const ok = checkUpload({ files: [{ name: 'flyer.jpg', type: 'image/jpeg', data: b64('abc') }] });
  assert.deepEqual(ok.args.files, [{ name: 'flyer.jpg', type: 'image/jpeg', data: b64('abc') }]);
  assert.equal(checkUpload({ files: [{ name: 'x.bin', data: b64('a') }] }).args.files[0].type, 'application/octet-stream');
  assert.match(checkUpload({}).error, /needs `files`/);
  assert.match(checkUpload({ files: [{ name: '../etc/passwd', data: b64('a') }] }).error, /bad file name/);
  assert.match(checkUpload({ files: [{ name: 'a', data: 'not base64!' }] }).error, /base64/);
  assert.match(checkUpload({ files: Array.from({ length: 11 }, () => ({ name: 'a', data: b64('a') })) }).error, /at most 10 files/);
  const big = Buffer.alloc(UPLOAD_INLINE_MAX_BYTES + 3).toString('base64');
  assert.match(checkUpload({ files: [{ name: 'big.mp4', data: big }] }).error, /at most 10 MB of file data inside one call.*up to 100 MB.*helper/);
  const exact = Buffer.alloc(UPLOAD_INLINE_MAX_BYTES).toString('base64');
  assert.ok(checkUpload({ files: [{ name: 'ok.mp4', data: exact }] }).args);
});

test('a valid upload reaches the browser with the files; a bad one sends nothing', async () => {
  const a = fakeSocket('tokA', Date.now(), '0.4.31');
  const { r } = await makeRelay({ devices: [{ name: 'mac', token: 'tokA' }], sockets: [a] });
  const bad = await mcpCall(r, 'fast_upload', { tabId: 7, files: [{ name: 'a/b', data: b64('x') }] });
  assert.match(JSON.stringify(bad), /bad file name/);
  assert.equal(a.sent.filter((m) => m.type === 'call').length, 0);

  const p = mcpCall(r, 'fast_upload', { tabId: 7, match: 'photo', files: [{ name: 'f.png', type: 'image/png', data: b64('PNG') }] });
  for (let i = 0; i < 200 && !a.lastCall(); i++) await tick();
  const call = a.lastCall();
  assert.equal(call.action, 'fast_upload');
  assert.equal(call.args.match, 'photo');
  assert.deepEqual(call.args.files, [{ name: 'f.png', type: 'image/png', data: b64('PNG') }]);
  await reply(r, a, call.id, { result: { uploaded: [{ name: 'f.png' }] }, origin: 'https://web.whatsapp.com', tabId: 7 });
  const out = await p;
  assert.equal(out.data.uploaded[0].name, 'f.png');
});

test('an extension older than 0.4.31 gets "update FastLink", never the call', async () => {
  const { versionAtLeast } = await import('../src/userRelay.js');
  assert.equal(versionAtLeast('0.4.31', '0.4.31'), true);
  assert.equal(versionAtLeast('0.4.30', '0.4.31'), false);
  const a = fakeSocket('tokA', Date.now(), '0.4.30');
  const { r } = await makeRelay({ devices: [{ name: 'mac', token: 'tokA' }], sockets: [a] });
  const out = await mcpCall(r, 'fast_upload', { tabId: 7, files: [{ name: 'f.png', data: b64('PNG') }] });
  assert.match(JSON.stringify(out), /needs 0\.4\.31 or newer/);
  assert.equal(a.sent.filter((m) => m.type === 'call').length, 0);
});

test('fast_upload is not a batch step', async () => {
  const a = fakeSocket('tokA', Date.now(), '0.4.31');
  const { r } = await makeRelay({ devices: [{ name: 'mac', token: 'tokA' }], sockets: [a] });
  const out = await mcpCall(r, 'fast_batch', { actions: [{ name: 'fast_upload', args: { files: [{ name: 'f.png', data: b64('x') }] } }] });
  assert.match(JSON.stringify(out), /fast_upload.*not allowed as a batch step/);
  assert.equal(a.sent.filter((m) => m.type === 'call' && m.action === 'fast_upload').length, 0);
});

// fb#47: the type a file reaches the page with comes from its bytes, then its name.
test('sniffType / checkUpload: bytes win, then the name; never octet-stream for a known file', async () => {
  const { sniffType } = await import('../src/upload.js');
  const ftyp = (brand) => Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftyp' + brand), Buffer.alloc(8)]).toString('base64');
  assert.equal(sniffType('clip', ftyp('isom')), 'video/mp4');
  assert.equal(sniffType('clip.mov', ftyp('qt  ')), 'video/quicktime');
  assert.equal(sniffType('IMG.HEIC', ftyp('heic')), 'image/heic');
  assert.equal(sniffType('x', Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64')), 'image/jpeg');
  assert.equal(sniffType('notes.txt', Buffer.from('hello').toString('base64')), 'text/plain');
  assert.equal(sniffType('blob', Buffer.from('hello').toString('base64')), null);
  const out = checkUpload({ files: [
    { name: 'a.mp4', data: ftyp('mp42') },
    { name: 'b.mp4', type: 'application/octet-stream', data: ftyp('isom') },
    { name: 'c.mp4', type: 'image/jpeg', data: ftyp('avc1') },
    { name: 'd.bin', type: 'application/x-thing', data: Buffer.from('zz').toString('base64') },
    { name: 'e', data: Buffer.from('zz').toString('base64') },
  ] });
  assert.deepEqual(out.args.files.map((f) => f.type), ['video/mp4', 'video/mp4', 'video/mp4', 'application/x-thing', 'application/octet-stream']);
});

// fb#48: phone videos at full quality. The helper sends a big file in parts (fast_upload_part),
// fast_upload names the stage, the browser downloads it (/upload → /__stage), the stage is dropped.
test('staged upload: parts in order, typed from the first bytes, streamed back whole, dropped after the call', async () => {
  const { stageRequest, UPLOAD_PART_MAX_BYTES } = await import('../src/upload.js');
  const a = fakeSocket('tokA', Date.now(), '0.4.65');
  const { r, storage } = await makeRelay({ devices: [{ name: 'mac', token: 'tokA' }], sockets: [a] });
  const size = UPLOAD_PART_MAX_BYTES + 1500000;                     // two parts; the 2nd starts mid-slice
  const file = Buffer.alloc(size, 7);
  Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom')]).copy(file);
  const p1 = (await mcpCall(r, 'fast_upload_part', { name: 'clip.mp4', size, data: file.subarray(0, UPLOAD_PART_MAX_BYTES).toString('base64') })).data;
  assert.equal(p1.received, UPLOAD_PART_MAX_BYTES);
  assert.equal(p1.complete, false);
  const skip = (await mcpCall(r, 'fast_upload_part', { stage: p1.stage, offset: 5, data: b64('x') })).data;
  assert.match(skip.error, /expected offset/);
  const p2 = (await mcpCall(r, 'fast_upload_part', { stage: p1.stage, offset: p1.received, data: file.subarray(UPLOAD_PART_MAX_BYTES).toString('base64') })).data;
  assert.equal(p2.complete, true);
  assert.equal(a.sent.filter((m) => m.type === 'call').length, 0, 'parts never touch the browser');

  const back = Buffer.from(await (await stageRequest(r, new Request('https://x/__stage?id=' + p1.stage))).arrayBuffer());
  assert.ok(back.equals(file), 'the bytes come back whole');

  const p = mcpCall(r, 'fast_upload', { tabId: 7, files: [{ name: 'clip.mp4', stage: p1.stage }] });
  for (let i = 0; i < 200 && !a.lastCall(); i++) await tick();
  const call = a.lastCall();
  assert.deepEqual(call.args.files, [{ name: 'clip.mp4', stage: p1.stage, size, type: 'video/mp4' }]);
  await reply(r, a, call.id, { result: { uploaded: [{ name: 'clip.mp4' }] }, origin: 'https://web.whatsapp.com', tabId: 7 });
  await p;
  assert.equal([...storage.m.keys()].filter((k) => k.startsWith('stage')).length, 0, 'stage dropped after the call');
  assert.equal((await stageRequest(r, new Request('https://x/__stage?id=' + p1.stage))).status, 404);
});

test('staged upload: over 100 MB is refused with a clear error; old extensions get "update"; incomplete is refused', async () => {
  const a = fakeSocket('tokA', Date.now(), '0.4.64');
  const { r } = await makeRelay({ devices: [{ name: 'mac', token: 'tokA' }], sockets: [a] });
  const huge = (await mcpCall(r, 'fast_upload_part', { name: 'long.mov', size: 101 * 1024 * 1024, data: b64('x') })).data;
  assert.match(huge.error, /101 MB; at most 100 MB per call/);
  const half = (await mcpCall(r, 'fast_upload_part', { name: 'a.mp4', size: 10, data: b64('12345') })).data;
  const inc = (await mcpCall(r, 'fast_upload', { tabId: 7, files: [{ name: 'a.mp4', stage: half.stage }] })).data;
  assert.match(inc.error, /only in part \(5 of 10 bytes\)/);
  const whole = (await mcpCall(r, 'fast_upload_part', { name: 'b.mp4', size: 3, data: b64('abc') })).data;
  const old = await mcpCall(r, 'fast_upload', { tabId: 7, files: [{ name: 'b.mp4', stage: whole.stage }] });
  assert.match(JSON.stringify(old), /needs 0\.4\.65 or newer/);
  assert.equal(a.sent.filter((m) => m.type === 'call').length, 0);
});
