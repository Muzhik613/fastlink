// upload.js — fast_upload's local half: read files from THIS machine's upload folder
// and turn them into the relay tool's `files` ([{name, type, data: base64}]).
//
// Only files inside the upload folder are read (default ~/.fastlink/uploads,
// FASTLINK_UPLOAD_DIR overrides), resolved through symlinks, so a page that talks a
// model into "uploading ~/.ssh/id_rsa" gets a refusal, not the file. Size-capped to
// what one relay call carries (base64 of 10 MB stays under the 16 MB frame cap).
import { mkdirSync, openSync, readSync, closeSync, fstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';

export const UPLOAD_MAX_FILES = 10;
export const UPLOAD_MAX_BYTES = 100 * 1024 * 1024; // all files together (the relay's cap)
export const UPLOAD_INLINE_MAX_BYTES = 10 * 1024 * 1024; // sealed calls carry files inline
const PART = 6 * 1024 * 1024; // the relay's fast_upload_part cap

export function uploadDir() {
  return resolve(process.env.FASTLINK_UPLOAD_DIR || join(homedir(), '.fastlink', 'uploads'));
}

// No type here: the relay types every file from its bytes and name (sniffType, one source).

const mb = (n) => (n / 1024 / 1024).toFixed(1);

// paths → { files } or { error }. A relative path is taken inside the upload folder.
export function readUploads(paths, dir = uploadDir()) {
  const list = typeof paths === 'string' ? [paths] : paths;
  if (!Array.isArray(list) || !list.length || list.some((p) => typeof p !== 'string' || !p.trim())) {
    return { error: 'fast_upload needs `paths`: one or more file paths (strings).' };
  }
  if (list.length > UPLOAD_MAX_FILES) return { error: `fast_upload takes at most ${UPLOAD_MAX_FILES} files per call (got ${list.length}).` };
  let root;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    root = realpathSync(dir);
  } catch (e) {
    return { error: `Can't open the upload folder ${dir}: ${e.message}` };
  }
  const where = `Only files in ${root} can be uploaded: copy the file there, then pass its name.`;
  const files = [];
  let total = 0;
  for (const p of list) {
    const asked = isAbsolute(p) ? p : join(root, p);
    let real;
    try { real = realpathSync(asked); } catch { return { error: `No file ${asked}. ${where}` }; }
    if (!real.startsWith(root + sep)) return { error: `${p} is outside the upload folder, so it was not read. ${where}` };
    let fd;
    try {
      fd = openSync(real, 'r');
      const st = fstatSync(fd);
      if (!st.isFile()) return { error: `${p} is not a file. ${where}` };
      total += st.size;
      if (total > UPLOAD_MAX_BYTES) return { error: `fast_upload carries at most ${mb(UPLOAD_MAX_BYTES)} MB per call; these files are over that (${mb(total)} MB so far).` };
      const buf = Buffer.alloc(st.size);
      let off = 0;
      while (off < st.size) {
        const n = readSync(fd, buf, off, st.size - off, off);
        if (n <= 0) break;
        off += n;
      }
      files.push({ name: basename(real), size: off, bytes: buf.subarray(0, off) });
    } catch (e) {
      return { error: `Can't read ${p}: ${e.message}` };
    } finally {
      if (fd != null) closeSync(fd);
    }
  }
  return { files };
}

// The relay's fast_upload takes file contents (`files`); a local caller names files
// (`paths`) and this side reads them.
export function withUploadPaths(tool) {
  if (tool.name !== 'fast_upload') return tool;
  const { files: _f, ...props } = tool.inputSchema?.properties || {};
  const required = (tool.inputSchema?.required || []).filter((k) => k !== 'files');
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        paths: {
          type: 'array', items: { type: 'string' },
          description: `Files on this machine to upload, inside ${uploadDir()} (a name there, or an absolute path inside it); up to ${UPLOAD_MAX_FILES} files, ${mb(UPLOAD_MAX_BYTES)} MB in all.`,
        },
        ...props,
      },
      required: [...required, 'paths'],
    },
  };
}

// A local fast_upload call's arguments for the relay: `paths` read, then each file sent in
// parts (fast_upload_part, ≤ 6 MB each) and named by its stage — so a phone video goes at full
// quality, up to 100 MB (fb#48). `part(args)` sends one part and resolves with the relay's
// answer object. Without `part` (a sealed call), files ride inline, ≤ 10 MB in all.
export async function uploadArgs(args, part = null) {
  const { paths, files: _ignored, ...rest } = args;
  const r = readUploads(paths);
  if (r.error) return r;
  if (!part) {
    const total = r.files.reduce((n, f) => n + f.size, 0);
    if (total > UPLOAD_INLINE_MAX_BYTES) return { error: `This browser is sealed: its uploads ride inside the call, at most ${mb(UPLOAD_INLINE_MAX_BYTES)} MB in all (these are ${mb(total)} MB).` };
    return { args: { ...rest, files: r.files.map(({ name, bytes }) => ({ name, data: bytes.toString('base64') })) } };
  }
  const files = [];
  for (const f of r.files) {
    if (!f.size) return { error: `${f.name} is empty.` };
    let stage = null;
    for (let off = 0; off < f.size; off += PART) {
      const a = await part(stage
        ? { stage, offset: off, data: f.bytes.subarray(off, off + PART).toString('base64') }
        : { name: f.name, size: f.size, data: f.bytes.subarray(0, PART).toString('base64') });
      if (!a || a.error) return { error: a?.error || `the relay did not take ${f.name}` };
      stage = a.stage;
    }
    files.push({ name: f.name, stage });
  }
  return { args: { ...rest, files } };
}
