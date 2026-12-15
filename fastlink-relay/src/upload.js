// fast_upload's files. Two ways in, one way to the page:
//   inline  {name, type?, data}  — base64 in the call (claude.ai / Grok connectors), ≤ 10 MB in all:
//                                  it rides the call frame to the browser.
//   staged  {name, stage}        — the Claude Code helper sends a file in parts first
//                                  (fast_upload_part, ≤ 6 MB each), kept in this user's DO
//                                  storage; the browser downloads it over HTTPS with its own
//                                  device token (GET /upload?stage=…, auth.js) — no socket cap.
// ≤ 100 MB per call in all (a phone video at full quality, fb#48). Every file is typed here
// from its first bytes, then its name (sniffType). A stage is deleted when its fast_upload
// ends, and any stage left over is swept after STAGE_TTL_MS.

export const UPLOAD_MAX_FILES = 10;
export const UPLOAD_INLINE_MAX_BYTES = 10 * 1024 * 1024;   // keeps the base64 call frame under the socket cap
export const UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
export const UPLOAD_PART_MAX_BYTES = 6 * 1024 * 1024;
export const UPLOAD_PART_TOOL = 'fast_upload_part';        // helper-only, never listed to a model
const SLICE = 1024 * 1024;                                  // DO storage values stay under 2 MiB
const STAGE_TTL_MS = 30 * 60 * 1000;
const STAGES_MAX_BYTES = 2 * UPLOAD_MAX_BYTES;              // all of a user's open stages together
const META = 'stage:';
const sliceKey = (id, k) => `stagedata:${id}:${String(k).padStart(5, '0')}`;
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const mb = (n) => Math.round(n / 1024 / 1024);
const b64len = (d) => d.length / 4 * 3 - (d.endsWith('==') ? 2 : d.endsWith('=') ? 1 : 0);

// A file's MIME type from its first bytes, else its name; null when neither says. Sites check
// File.type against their accept list (WhatsApp Web: "N files you tried adding are not
// supported" for an MP4 typed application/octet-stream or by a wrong caller-given type, fb#47),
// so the bytes win over whatever the caller sent. `head`: the first bytes (≥ 12), or base64.
const EXT_TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif',
  bmp: 'image/bmp', svg: 'image/svg+xml', avif: 'image/avif', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  '3gp': 'video/3gpp', mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', pdf: 'application/pdf',
  txt: 'text/plain', csv: 'text/csv', json: 'application/json', zip: 'application/zip',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
export function sniffType(name, head) {
  let b = [];
  if (typeof head === 'string') { try { b = [...atob(head.slice(0, 24))].map((c) => c.charCodeAt(0)); } catch { b = []; } }
  else if (head) b = [...new Uint8Array(head.buffer ? head.buffer.slice(head.byteOffset, head.byteOffset + Math.min(18, head.byteLength)) : head.slice(0, 18))];
  const at = (o, str) => [...str].every((ch, k) => b[o + k] === ch.charCodeAt(0));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (at(0, '\x89PNG')) return 'image/png';
  if (at(0, 'GIF8')) return 'image/gif';
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
  if (at(0, 'RIFF') && at(8, 'WAVE')) return 'audio/wav';
  if (at(0, '%PDF')) return 'application/pdf';
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  if (at(4, 'ftyp')) {
    const brand = String.fromCharCode(...b.slice(8, 12));
    if (/^(heic|heix|heim|heis|hevc|hevx)$/.test(brand)) return 'image/heic';
    if (brand === 'mif1' || brand === 'msf1') return /\.avif$/i.test(name) ? 'image/avif' : 'image/heif';
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand === 'qt  ') return 'video/quicktime';
    if (brand.startsWith('3gp') || brand.startsWith('3g2')) return 'video/3gpp';
    if (brand === 'M4A ' || brand === 'M4B ') return 'audio/mp4';
    return 'video/mp4';
  }
  const ext = (String(name).match(/\.([a-z0-9]+)$/i) || [])[1];
  return (ext && EXT_TYPES[ext.toLowerCase()]) || null;
}
const typeOf = (name, head, given) => {
  const g = typeof given === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(given) ? given.toLowerCase() : null;
  return sniffType(name, head) || (g !== 'application/octet-stream' && g) || 'application/octet-stream';
};
const badName = (n) => !n || n.length > 255 || /[\\/\u0000]/.test(n);

// The call's files, checked before anything is sent to the browser. Inline files are typed
// here; staged ones are checked against storage by resolveStaged.
export function checkUpload(args) {
  const files = args?.files;
  if (!Array.isArray(files) || !files.length) return { error: 'fast_upload needs `files`: [{name, type, data (base64)}].' };
  if (files.length > UPLOAD_MAX_FILES) return { error: `fast_upload takes at most ${UPLOAD_MAX_FILES} files per call (got ${files.length}).` };
  let inline = 0;
  const out = [];
  for (const f of files) {
    const name = typeof f?.name === 'string' ? f.name.trim() : '';
    if (badName(name)) return { error: `fast_upload: bad file name ${JSON.stringify(f?.name ?? null)} (a plain name like "flyer.jpg").` };
    if (typeof f.stage === 'string' && f.stage) { out.push({ name, stage: f.stage }); continue; }
    const data = typeof f.data === 'string' ? f.data.replace(/\s+/g, '') : '';
    if (!data || data.length % 4 !== 0 || !B64_RE.test(data)) return { error: `fast_upload: ${name} has no base64 \`data\`.` };
    inline += b64len(data);
    if (inline > UPLOAD_INLINE_MAX_BYTES) return { error: `fast_upload carries at most ${mb(UPLOAD_INLINE_MAX_BYTES)} MB of file data inside one call. Larger files (up to ${mb(UPLOAD_MAX_BYTES)} MB) go through the Claude Code helper, which sends them in parts.` };
    out.push({ name, type: typeOf(name, data, f.type), data });
  }
  return { args: { ...args, files: out } };
}

// ---- staging (DO side) ---------------------------------------------------------------------

async function sweep(relay) {
  const now = Date.now();
  let open = 0;
  for (const [k, m] of await relay.ctx.storage.list({ prefix: META })) {
    if (now - m.created > STAGE_TTL_MS) await dropStage(relay, k.slice(META.length), m);
    else open += m.size;
  }
  return open;
}
async function dropStage(relay, id, m = null) {
  const meta = m || (await relay.ctx.storage.get(META + id));
  if (!meta) return;
  const keys = Array.from({ length: Math.ceil(meta.received / SLICE) }, (_, k) => sliceKey(id, k));
  for (let i = 0; i < keys.length; i += 128) await relay.ctx.storage.delete(keys.slice(i, i + 128));
  await relay.ctx.storage.delete(META + id);
}
export async function dropStages(relay, files) {
  for (const f of files || []) if (f && f.stage) { try { await dropStage(relay, f.stage); } catch { /* swept later */ } }
}

// fast_upload_part {name, size, data} starts a stage → {stage, received};
// {stage, offset, data} appends (offset must equal what was received so far).
export async function uploadPart(relay, args) {
  const data = typeof args?.data === 'string' ? args.data.replace(/\s+/g, '') : '';
  if (!data || data.length % 4 !== 0 || !B64_RE.test(data)) return { error: 'fast_upload_part: `data` must be base64.' };
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  if (bytes.length > UPLOAD_PART_MAX_BYTES) return { error: `fast_upload_part: at most ${mb(UPLOAD_PART_MAX_BYTES)} MB per part.` };
  let id = typeof args.stage === 'string' ? args.stage : null, meta;
  if (!id) {
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    const size = Number(args.size);
    if (badName(name)) return { error: `fast_upload_part: bad file name ${JSON.stringify(args.name ?? null)}.` };
    if (!Number.isInteger(size) || size <= 0) return { error: 'fast_upload_part: `size` (bytes) is required on the first part.' };
    if (size > UPLOAD_MAX_BYTES) return { error: `fast_upload: ${name} is ${mb(size)} MB; at most ${mb(UPLOAD_MAX_BYTES)} MB per call.`, tooLarge: true };
    const open = await sweep(relay);
    if (open + size > STAGES_MAX_BYTES) return { error: `fast_upload: ${mb(open)} MB of earlier uploads are still being held; finish or wait for them, then retry.` };
    id = crypto.randomUUID();
    meta = { name, size, received: 0, created: Date.now() };
  } else {
    meta = await relay.ctx.storage.get(META + id);
    if (!meta) return { error: `fast_upload_part: no upload "${id}" (it ended or expired). Start again.` };
    if (Number(args.offset) !== meta.received) return { error: `fast_upload_part: expected offset ${meta.received}, got ${args.offset}.`, received: meta.received };
  }
  if (meta.received + bytes.length > meta.size) return { error: `fast_upload_part: more data than the ${meta.size} bytes announced.` };
  // Append: fill the open last slice, then whole slices.
  let off = 0, pos = meta.received;
  const puts = {};
  while (off < bytes.length) {
    const k = Math.floor(pos / SLICE), inSlice = pos % SLICE;
    const take = Math.min(SLICE - inSlice, bytes.length - off);
    let slice = bytes.subarray(off, off + take);
    if (inSlice) {
      const prev = puts[sliceKey(id, k)] || new Uint8Array(await relay.ctx.storage.get(sliceKey(id, k)));
      const joined = new Uint8Array(inSlice + take);
      joined.set(prev.subarray(0, inSlice)); joined.set(slice, inSlice);
      slice = joined;
    }
    puts[sliceKey(id, k)] = slice.slice();
    off += take; pos += take;
  }
  meta.received = pos;
  await relay.ctx.storage.put({ ...puts, [META + id]: meta });
  return { stage: id, received: meta.received, size: meta.size, complete: meta.received === meta.size };
}

// The call's staged files: complete, sized, typed from their first slice, ≤ 100 MB with the inline ones.
export async function resolveStaged(relay, args) {
  let total = 0;
  const out = [];
  for (const f of args.files) {
    if (!f.stage) { total += b64len(f.data); out.push(f); continue; }
    const meta = await relay.ctx.storage.get(META + f.stage);
    if (!meta) return { error: `fast_upload: the upload of ${f.name} ended or expired. Call fast_upload again.` };
    if (meta.received !== meta.size) return { error: `fast_upload: ${f.name} arrived only in part (${meta.received} of ${meta.size} bytes).` };
    total += meta.size;
    if (total > UPLOAD_MAX_BYTES) return { error: `fast_upload carries at most ${mb(UPLOAD_MAX_BYTES)} MB per call; these files are ${mb(total)} MB so far. Send fewer per call.`, tooLarge: true };
    const head = await relay.ctx.storage.get(sliceKey(f.stage, 0));
    out.push({ name: f.name, stage: f.stage, size: meta.size, type: typeOf(f.name, head ? new Uint8Array(head) : null, f.type) });
  }
  return { args: { ...args, files: out } };
}

// GET /__stage?id=… (reached only through auth.js /upload, which proved a device token of
// this user): the staged file's bytes, streamed slice by slice.
export async function stageRequest(relay, request) {
  const id = new URL(request.url).searchParams.get('id') || '';
  const meta = await relay.ctx.storage.get(META + id);
  if (!meta || meta.received !== meta.size) return new Response('no such upload', { status: 404 });
  const n = Math.ceil(meta.size / SLICE);
  let k = 0;
  const body = new ReadableStream({
    async pull(ctl) {
      if (k >= n) { ctl.close(); return; }
      const v = await relay.ctx.storage.get(sliceKey(id, k++));
      if (!v) { ctl.error(new Error('slice missing')); return; }
      ctl.enqueue(new Uint8Array(v));
    },
  });
  return new Response(body, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(meta.size), 'cache-control': 'no-store' } });
}
