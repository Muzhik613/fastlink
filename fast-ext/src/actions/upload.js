// fast_upload: put files into a page's <input type=file> the way a real pick does:
// input.files = the files, then `input` and `change` events. No OS dialog, no focus, no
// CDP, so it works in a background tab and with the screen locked.
//
// Passes over the tab's frames (ISOLATED world: the page can't fake what is read):
//   1. list  — every frame lists its file inputs (hidden ones and open shadow roots too),
//              no file data sent; the service worker picks ONE input (pickInput).
//   2. put   — only the chosen frame gets the files' bytes, in pieces of ≤ 4 MB (a script
//              call's arguments can't carry 100 MB), kept in that frame's isolated world.
//   3. set   — the pieces become Files on that input; the pieces are dropped.
// A file comes in the call (inline base64, ≤ 10 MB in all) or staged on the relay (up to
// 100 MB, fb#48): downloaded here from <relay>/upload with this browser's device token.
// Nothing here reads from disk.
import { getInjectableTab } from '../util.js';

export const UPLOAD_MAX_FILES = 10;
export const UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
const PIECE = 4 * 1024 * 1024;

// Runs in a frame (ISOLATED world). Self-contained: chrome.scripting serializes it.
//   op 'list': { url, inputs: [{n, name, id, accept, multiple, disabled, label}], nonFile? }
//   op 'put':  appends a base64 piece to the bytes kept for `key` → {ok}
//   op 'set':  sets `files` [{name, type, key}] on file input #n (document order, as listed),
//              built from the kept pieces → result or {error}; op 'drop' forgets keys
export function fileInputsInFrame(op, opts) {
  const all = [];
  const walk = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'file') all.push(el);
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };
  walk(document);
  const clip = (s, n = 80) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
  // What a person would read as this input's name: its labels, aria, title, else the
  // text of the nearest ancestor that has some (an "Attach photo" button wrapping it).
  const labelOf = (el) => {
    const own = [...(el.labels || [])].map((l) => l.textContent).join(' ') || el.getAttribute('aria-label') || el.title || '';
    if (clip(own)) return clip(own);
    for (let p = el.parentElement, i = 0; p && i < 4; p = p.parentElement, i++) {
      const t = clip(p.getAttribute('aria-label') || p.title || p.textContent);
      if (t) return t;
    }
    return '';
  };
  if (op === 'list') {
    const sel = opts && opts.selector;
    let selHits = null, nonFile = [];
    if (sel) {
      try { selHits = new Set(document.querySelectorAll(sel)); } catch (e) { return { url: location.href, badSelector: String(e && e.message || e) }; }
      nonFile = [...selHits].filter((el) => !all.includes(el)).slice(0, 3)
        .map((el) => el.tagName.toLowerCase() + (el.type ? `[type=${el.type}]` : ''));
    }
    const inputs = all.map((el, n) => ({
      n, name: el.name || '', id: el.id || '', accept: el.accept || '', multiple: !!el.multiple, disabled: !!el.disabled,
      label: labelOf(el), ...(selHits ? { sel: selHits.has(el) } : {}),
    }));
    return { url: location.href, inputs, ...(nonFile.length ? { nonFile } : {}) };
  }
  const store = (globalThis.__fastlinkUpload ||= new Map());
  if (op === 'put') {
    const b64 = opts.b64;
    const bytes = typeof Uint8Array.fromBase64 === 'function' ? Uint8Array.fromBase64(b64) : Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    if (!store.has(opts.key)) store.set(opts.key, []);
    store.get(opts.key).push(bytes);
    return { ok: true };
  }
  if (op === 'drop') { for (const k of opts.keys || []) store.delete(k); return { ok: true }; }
  // op 'set'
  const { n, files, expect } = opts;
  const drop = () => { for (const f of files) store.delete(f.key); };
  const el = all[n];
  if (!el || (expect && (el.name || '') !== expect.name) || (expect && (el.id || '') !== expect.id)) {
    drop();
    return { error: 'The file input changed before the files were set (the page re-rendered). Call fast_upload again.' };
  }
  if (el.disabled) { drop(); return { error: 'That file input is disabled.' }; }
  if (files.length > 1 && !el.multiple) { drop(); return { error: `That file input takes one file; ${files.length} were given. Upload them one at a time, or pick an input with multiple:true.` }; }
  if (files.some((f) => !store.has(f.key))) { drop(); return { error: 'The file data did not reach the page (it reloaded). Call fast_upload again.' }; }
  const dt = new DataTransfer();
  for (const f of files) dt.items.add(new File(store.get(f.key), f.name, { type: f.type, lastModified: Date.now() }));
  drop();
  el.files = dt.files;
  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return {
    filesOnInput: el.files ? el.files.length : 0,
    ...(el.isConnected ? {} : { detached: true }),
  };
}

const describe = (c) => ({
  ref: `${c.frameId}:${c.n}`,
  ...(c.label ? { label: c.label } : {}), ...(c.name ? { name: c.name } : {}), ...(c.id ? { id: c.id } : {}),
  ...(c.accept ? { accept: c.accept } : {}), ...(c.multiple ? { multiple: true } : {}), ...(c.disabled ? { disabled: true } : {}),
  ...(c.frameId !== 0 ? { frame: c.url } : {}),
});

// accept="image/*,video/mp4,.pdf": would a real picker have offered this file? Pure.
export function acceptFits(accept, file) {
  const acc = String(accept || '').split(',').map((a) => a.trim().toLowerCase()).filter(Boolean);
  if (!acc.length) return true;
  const name = String(file?.name || '').toLowerCase(), type = String(file?.type || '').toLowerCase();
  return acc.some((a) => (a === '*' || a === '*/*') || (a.startsWith('.') ? name.endsWith(a)
    : a.endsWith('/*') ? type.startsWith(a.slice(0, -1)) : type === a));
}
// An input takes the whole set: every file fits its accept, and several files need multiple.
const takesAll = (c, files) => (files.length <= 1 || c.multiple) && files.every((f) => acceptFits(c.accept, f));
// A real list ("image/*,video/mp4") rather than anything ("*", none): WhatsApp's Photos & videos
// input over its Document one, which would send a video as a file attachment.
const specific = (c) => { const a = String(c.accept || '').trim(); return !!a && a !== '*' && a !== '*/*'; };

// Pure: the frames' lists → the one input to use, or an error listing the candidates.
// frames: [{frameId, result: {url, inputs, nonFile?, badSelector?}}]; files: [{name, type}] —
// with files, an input whose accept refuses them is never used (the site would say "not
// supported", fb#47) and several candidates are narrowed to the one that takes them.
export function pickInput(frames, { selector, match, ref, frame } = {}, files = []) {
  const inFrame = frames.filter((f) => !frame || String(f.result?.url || '').includes(frame));
  const bad = inFrame.find((f) => f.result?.badSelector);
  if (bad) return { error: `fast_upload: bad selector ${JSON.stringify(selector)}: ${bad.result.badSelector}` };
  const all = inFrame.flatMap((f) => (f.result?.inputs || []).map((i) => ({ ...i, frameId: f.frameId, url: f.result.url })));
  const listed = all.slice(0, 20).map(describe);
  if (!all.length) {
    const nonFile = inFrame.flatMap((f) => f.result?.nonFile || []);
    if (selector && nonFile.length) return { error: `fast_upload: ${JSON.stringify(selector)} is not a file input (it matches ${nonFile.join(', ')}). fast_upload only sets <input type=file>.`, code: 'not_file_input' };
    return { error: `fast_upload: no file input${frame ? ` in a frame matching "${frame}"` : ''} on this page. Many sites add it only when you open their attach/upload menu: click that first, then call fast_upload again.`, code: 'no_file_input' };
  }
  let hits = all;
  if (ref != null) {
    hits = all.filter((c) => `${c.frameId}:${c.n}` === String(ref));
    if (!hits.length) return { error: `fast_upload: no file input with ref "${ref}" now.`, inputs: listed };
  }
  if (selector) {
    hits = hits.filter((c) => c.sel);
    if (!hits.length) {
      const nonFile = inFrame.flatMap((f) => f.result?.nonFile || []);
      if (nonFile.length) return { error: `fast_upload: ${JSON.stringify(selector)} is not a file input (it matches ${nonFile.join(', ')}). fast_upload only sets <input type=file>.`, code: 'not_file_input', inputs: listed };
      return { error: `fast_upload: no file input matches ${JSON.stringify(selector)}.`, inputs: listed };
    }
  }
  if (match) {
    const m = String(match).toLowerCase();
    hits = hits.filter((c) => [c.label, c.name, c.id, c.accept].some((s) => String(s || '').toLowerCase().includes(m)));
    if (!hits.length) return { error: `fast_upload: no file input matches "${match}".`, inputs: listed };
  }
  let usable = hits.filter((c) => !c.disabled);
  if (!usable.length) return { error: 'fast_upload: the matching file input is disabled.', inputs: hits.slice(0, 20).map(describe) };
  if (files.length) {
    const fit = usable.filter((c) => takesAll(c, files));
    if (!fit.length) {
      const elsewhere = all.filter((c) => !c.disabled && takesAll(c, files)).map(describe);
      const kinds = [...new Set(files.map((f) => f.type || 'unknown type'))].join(', ');
      const one = usable.length === 1 ? usable[0] : null;
      return {
        error: `fast_upload: ${one ? `that file input (accept="${one.accept}"${files.length > 1 && !one.multiple ? ', one file only' : ''}) does not take` : `none of the ${usable.length} matching file inputs takes`} ${files.length > 1 ? 'these files' : 'this file'} (${kinds}); the site would refuse ${files.length > 1 ? 'them' : 'it'} as not supported.${elsewhere.length ? ' Use one of `fits` by ref.' : ' Open the site\'s menu for this kind of file (e.g. Photos & videos) first, then call fast_upload again.'}`,
        code: 'accept_mismatch', inputs: usable.slice(0, 20).map(describe), ...(elsewhere.length ? { fits: elsewhere.slice(0, 20) } : {}),
      };
    }
    usable = fit;
    if (usable.length > 1 && usable.filter(specific).length === 1) usable = usable.filter(specific);
  }
  if (usable.length > 1) {
    return { error: `fast_upload: ${usable.length} file inputs match; name one with ref (or a selector / match).`, code: 'ambiguous', inputs: usable.slice(0, 20).map(describe) };
  }
  return { pick: usable[0] };
}

// base64 of a byte range, without one giant string op.
function toB64(u8) {
  if (typeof u8.toBase64 === 'function') return u8.toBase64();
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
const b64Size = (d) => Math.floor(d.length * 3 / 4) - (d.endsWith('==') ? 2 : d.endsWith('=') ? 1 : 0);

// A staged file's bytes from the relay, with this browser's own device token.
async function downloadStaged(f) {
  const c = await chrome.storage.local.get(['relayBase', 'relayWssUrl', 'deviceToken']);
  if (!c.deviceToken) return { error: 'fast_upload: this browser is not paired, so it cannot fetch the file.' };
  let base = c.relayBase;
  if (!base && c.relayWssUrl) { const u = new URL(c.relayWssUrl); base = `${u.protocol === 'ws:' ? 'http:' : 'https:'}//${u.host}`; }
  base = String(base || 'https://relay.ytx.app').replace(/\/+$/, '');
  let res;
  try {
    res = await fetch(`${base}/upload?stage=${encodeURIComponent(f.stage)}`, { headers: { authorization: `Bearer ${c.deviceToken}` }, cache: 'no-store' });
  } catch (e) { return { error: `fast_upload: could not download ${f.name} from the relay (${e.message}).` }; }
  if (!res.ok) return { error: `fast_upload: the relay did not hand over ${f.name} (HTTP ${res.status}). Call fast_upload again.` };
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (typeof f.size === 'number' && bytes.length !== f.size) return { error: `fast_upload: ${f.name} arrived short (${bytes.length} of ${f.size} bytes). Call fast_upload again.` };
  return { bytes };
}

export async function uploadFiles({ tabId, files, selector, match, ref, frame } = {}) {
  if (!Array.isArray(files) || !files.length) return { error: 'fast_upload needs files.' };
  if (files.length > UPLOAD_MAX_FILES) return { error: `fast_upload takes at most ${UPLOAD_MAX_FILES} files.` };
  let total = 0;
  for (const f of files) {
    if (!f || typeof f.name !== 'string' || (typeof f.data !== 'string' && typeof f.stage !== 'string')) return { error: 'fast_upload: each file needs name and data (base64) or a staged upload.' };
    total += typeof f.data === 'string' ? b64Size(f.data) : Number(f.size) || 0;
  }
  if (total > UPLOAD_MAX_BYTES) return { error: `fast_upload carries at most ${UPLOAD_MAX_BYTES / 1024 / 1024} MB per call.` };
  const got = await getInjectableTab(tabId);
  if (got.error) return got;
  const id = got.tab.id;
  const listed = await chrome.scripting.executeScript({
    target: { tabId: id, allFrames: true }, world: 'ISOLATED', func: fileInputsInFrame, args: ['list', { selector: selector || null }],
  });
  const frames = (listed || []).filter((r) => r && r.result).map((r) => ({ frameId: r.frameId, result: r.result }));
  const meta = files.map((f) => ({ name: f.name, type: typeof f.type === 'string' && f.type ? f.type : 'application/octet-stream' }));
  const p = pickInput(frames, { selector, match, ref, frame }, meta);
  if (p.error) return p;
  const c = p.pick;
  const run = async (op, opts) => (await chrome.scripting.executeScript({
    target: { tabId: id, frameIds: [c.frameId] }, world: 'ISOLATED', func: fileInputsInFrame, args: [op, opts],
  }))?.[0]?.result;
  const keys = files.map(() => `u${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);
  const sizes = [];
  try {
    for (let k = 0; k < files.length; k++) {
      const f = files[k];
      let bytes;
      if (typeof f.data === 'string') bytes = Uint8Array.from(atob(f.data), (ch) => ch.charCodeAt(0));
      else { const d = await downloadStaged(f); if (d.error) return { ...d, input: describe(c) }; bytes = d.bytes; }
      sizes.push(bytes.length);
      for (let off = 0; off < bytes.length || off === 0; off += PIECE) {
        const r = await run('put', { key: keys[k], b64: toB64(bytes.subarray(off, off + PIECE)) });
        if (!r || r.error) return { error: r?.error || 'fast_upload: no answer from the page (it may have navigated).', input: describe(c) };
        if (!bytes.length) break;
      }
    }
    const r = await run('set', { n: c.n, files: meta.map((m, k) => ({ ...m, key: keys[k] })), expect: { name: c.name, id: c.id } });
    if (!r || typeof r !== 'object') return { error: 'fast_upload: no answer from the page (it may have navigated).' };
    if (r.error) return { ...r, input: describe(c) };
    return {
      uploaded: meta.map((m, k) => ({ name: m.name, type: m.type, size: sizes[k] })),
      input: describe(c),
      ...r,
      hint: 'The site now handles the files like a real pick (often a preview with a Send/Post button): read the page and continue.',
      tabId: id,
    };
  } finally {
    try { await run('drop', { keys }); } catch { /* the page went away */ }
  }
}
