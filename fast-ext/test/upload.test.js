// fast_upload: picking the one file input, and setting files on it like a real pick.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pickInput, fileInputsInFrame, acceptFits } from '../src/actions/upload.js';

const frame = (frameId, url, inputs, extra = {}) => ({ frameId, result: { url, inputs, ...extra } });
const inp = (n, o = {}) => ({ n, name: '', id: '', accept: '', multiple: false, disabled: false, label: '', ...o });

test('the only file input on the page is used, even hidden in a frame', () => {
  const r = pickInput([frame(0, 'https://a.test/', []), frame(5, 'https://pay.test/x', [inp(0, { accept: 'image/*' })])]);
  assert.equal(r.pick.frameId, 5);
  assert.equal(r.pick.n, 0);
});

test('several inputs: ambiguous, listed with refs; match / ref / selector pick one', () => {
  const frames = [frame(0, 'https://web.whatsapp.test/', [
    inp(0, { accept: 'image/*,video/mp4,video/3gpp', multiple: true, label: 'Photos & videos' }),
    inp(1, { accept: '*', label: 'Document' }),
  ])];
  const amb = pickInput(frames);
  assert.equal(amb.code, 'ambiguous');
  assert.deepEqual(amb.inputs.map((i) => i.ref), ['0:0', '0:1']);
  assert.equal(pickInput(frames, { match: 'photos' }).pick.n, 0);
  assert.equal(pickInput(frames, { match: 'image/' }).pick.n, 0);
  assert.equal(pickInput(frames, { ref: '0:1' }).pick.n, 1);
  assert.match(pickInput(frames, { match: 'nope' }).error, /no file input matches "nope"/);
  assert.match(pickInput(frames, { ref: '3:0' }).error, /no file input with ref/);
  const sel = [frame(0, 'https://a.test/', [inp(0, { sel: false }), inp(1, { sel: true })])];
  assert.equal(pickInput(sel, { selector: '#up' }).pick.n, 1);
});

test('a selector that hits something that is not a file input is refused', () => {
  const r = pickInput([frame(0, 'https://a.test/', [], { nonFile: ['input[type=text]'] })], { selector: '#name' });
  assert.equal(r.code, 'not_file_input');
  assert.match(r.error, /not a file input .*input\[type=text\]/);
  const r2 = pickInput([frame(0, 'https://a.test/', [inp(0, { sel: false })], { nonFile: ['textarea'] })], { selector: 'textarea' });
  assert.equal(r2.code, 'not_file_input');
});

test('no file input: says to open the attach menu first; frame filter narrows', () => {
  assert.equal(pickInput([frame(0, 'https://a.test/', [])]).code, 'no_file_input');
  const frames = [frame(0, 'https://a.test/', [inp(0)]), frame(3, 'https://b.test/', [inp(0)])];
  assert.equal(pickInput(frames, { frame: 'b.test' }).pick.frameId, 3);
  assert.match(pickInput([frame(0, 'https://a.test/', [], { badSelector: 'bad' })], { selector: '##' }).error, /bad selector/);
});

test('a disabled input is not used', () => {
  assert.match(pickInput([frame(0, 'https://a.test/', [inp(0, { disabled: true })])]).error, /disabled/);
});

// ---- the in-page half, on a tiny fake DOM ----------------------------------
class FakeInput {
  constructor(o = {}) { Object.assign(this, { tagName: 'INPUT', type: 'file', name: '', id: '', accept: '', multiple: false, disabled: false, title: '', labels: [], isConnected: true, parentElement: null, shadowRoot: null, events: [] }, o); this._files = null; }
  get files() { return this._files; }
  set files(v) { this._files = v; }
  getAttribute() { return null; }
  dispatchEvent(e) { this.events.push({ type: e.type, bubbles: e.bubbles }); return true; }
}
class FakeDataTransfer {
  constructor() { const list = []; this.items = { add: (f) => list.push(f) }; this.files = list; }
}
function page(inputs) {
  globalThis.location = { href: 'https://a.test/' };
  globalThis.document = { querySelectorAll: (sel) => (sel === '*' ? inputs : inputs.filter((i) => `#${i.id}` === sel)) };
  globalThis.DataTransfer = FakeDataTransfer;
}
const b64 = (s) => Buffer.from(s).toString('base64');
// put each file's bytes (in two pieces), then name them by key, as uploadFiles does
let kseq = 0;
const staged = (files) => files.map((f) => {
  const key = 'k' + (++kseq), raw = Buffer.from(f.data, 'base64'), cut = raw.length >> 1;
  fileInputsInFrame('put', { key, b64: raw.subarray(0, cut).toString('base64') });
  fileInputsInFrame('put', { key, b64: raw.subarray(cut).toString('base64') });
  return { name: f.name, type: f.type, key };
});

test('set: files land on the input with input + change events, bytes intact', async () => {
  const el = new FakeInput({ id: 'up', accept: 'image/*', multiple: true });
  page([el]);
  const list = fileInputsInFrame('list', {});
  assert.deepEqual(list.inputs.map((i) => [i.n, i.id, i.accept, i.multiple]), [[0, 'up', 'image/*', true]]);
  const files = staged([{ name: 'a.png', type: 'image/png', data: b64('PNGDATA') }, { name: 'b.jpg', type: 'image/jpeg', data: b64('JPG') }]);
  const r = fileInputsInFrame('set', { n: 0, files, expect: { name: '', id: 'up' } });
  assert.equal(r.filesOnInput, 2);
  assert.equal(globalThis.__fastlinkUpload.size, 0, 'pieces dropped once set');
  assert.deepEqual(el.events, [{ type: 'input', bubbles: true }, { type: 'change', bubbles: true }]);
  assert.equal(el.files[0].name, 'a.png');
  assert.equal(el.files[0].type, 'image/png');
  assert.equal(Buffer.from(await el.files[0].arrayBuffer()).toString(), 'PNGDATA');
});

test('set: one-file input refuses several files; a re-rendered input or lost pieces are refused', () => {
  const el = new FakeInput({ accept: '.jpg,image/png' });
  page([el]);
  const one = () => staged([{ name: 'a.jpg', type: 'image/jpeg', data: b64('x') }]);
  assert.match(fileInputsInFrame('set', { n: 0, files: staged([{ name: 'a.png', type: 'image/png', data: b64('x') }, { name: 'b.png', type: 'image/png', data: b64('y') }]) }).error, /takes one file/);
  assert.match(fileInputsInFrame('set', { n: 0, files: one(), expect: { name: 'other', id: '' } }).error, /changed/);
  assert.match(fileInputsInFrame('set', { n: 4, files: one() }).error, /changed/);
  assert.match(fileInputsInFrame('set', { n: 0, files: [{ name: 'a.jpg', type: 'image/jpeg', key: 'never-put' }] }).error, /did not reach the page/);
  assert.equal(globalThis.__fastlinkUpload.size, 0, 'a refused set drops its pieces too');
});

test('list: a selector on a non-file element is reported as such', () => {
  const el = new FakeInput();
  const text = { tagName: 'INPUT', type: 'text', id: 'name', shadowRoot: null };
  page([el, text]);
  const r = fileInputsInFrame('list', { selector: '#name' });
  assert.deepEqual(r.nonFile, ['input[type=text]']);
  assert.equal(r.inputs[0].sel, false);
});

// fb#47: WhatsApp Web refused three MP4s ("3 files you tried adding are not supported").
const WA = () => [frame(0, 'https://web.whatsapp.com/', [
  inp(0, { accept: '*', multiple: true, label: 'Document' }),
  inp(1, { accept: 'image/*,video/mp4,video/3gpp,video/quicktime', multiple: true, label: 'Photos & videos' }),
  inp(2, { accept: 'image/*', label: 'New sticker' }),
])];
const MP4 = [{ name: 'a.mp4', type: 'video/mp4' }, { name: 'b.mp4', type: 'video/mp4' }, { name: 'c.mp4', type: 'video/mp4' }];

test('acceptFits: types, wildcards, extensions, anything', () => {
  assert.ok(acceptFits('image/*,video/mp4', { name: 'a.mp4', type: 'video/mp4' }));
  assert.ok(!acceptFits('image/*', { name: 'a.mp4', type: 'video/mp4' }));
  assert.ok(!acceptFits('image/*,video/mp4', { name: 'a.mp4', type: 'application/octet-stream' }));
  assert.ok(acceptFits('.MP4', { name: 'A.mp4', type: '' }));
  assert.ok(acceptFits('*', { name: 'x', type: 'application/octet-stream' }));
  assert.ok(acceptFits('', { name: 'x', type: '' }));
});

test('files narrow the choice: videos go to Photos & videos, not Document or the sticker input', () => {
  assert.equal(pickInput(WA(), {}, MP4).pick.n, 1);
  assert.equal(pickInput(WA(), { match: 'image/' }, MP4).pick.n, 1, 'image/ matched 2 inputs; only one takes video');
  const jpg = [{ name: 'a.jpg', type: 'image/jpeg' }, { name: 'b.jpg', type: 'image/jpeg' }];
  assert.equal(pickInput(WA(), {}, jpg).pick.n, 1, 'several images: the sticker input takes one file only');
  assert.equal(pickInput(WA(), {}, [{ name: 'r.pdf', type: 'application/pdf' }]).pick.n, 0);
});

test('a named input that refuses the files is not used: accept_mismatch names the inputs that fit', () => {
  const r = pickInput(WA(), { ref: '0:2' }, MP4);
  assert.equal(r.code, 'accept_mismatch');
  assert.match(r.error, /that file input \(accept="image\/\*", one file only\) does not take these files \(video\/mp4\)/);
  assert.deepEqual(r.fits.map((i) => i.ref), ['0:0', '0:1']);
  const octet = pickInput(WA(), { ref: '0:1' }, [{ name: 'v', type: 'application/octet-stream' }]);
  assert.equal(octet.code, 'accept_mismatch');
  assert.match(octet.error, /application\/octet-stream/);
  const none = pickInput([frame(0, 'https://a.test/', [inp(0, { accept: 'image/*' })])], {}, MP4);
  assert.equal(none.code, 'accept_mismatch');
  assert.equal(none.fits, undefined);
  assert.match(none.error, /Photos & videos/);
});
