// Frame reach: the ONE way FastLink looks inside every frame of a tab,
// cross-origin iframes included.
//
// The extension holds <all_urls>, so chrome.scripting.executeScript runs in any
// http(s) frame — all of them (allFrames:true) or exactly the ones named
// (frameIds, from webNavigation.getAllFrames below). The page's same-origin
// policy stops the TOP document from reaching into a cross-origin iframe; it
// does not stop the extension.
//
// Reach is deliberately narrow. Only the fixed functions in this codebase are
// injected (the focus probe in input.js, the field reader and the frame probe
// below). Callers pass DATA (a URL substring, label strings, a text), never code.
//
// Frames the extension may not inject into (another extension's page, the web
// store, possibly about:blank/srcdoc frames) simply do not answer; callers that
// care name them from the iframes the answering frames can see.
import { getInjectableTab, executeMasked } from '../util.js';

// Run `func(...args)` in every frame of the tab, the card mask loaded first. Returns
// [{ frameId, result }] for each frame that answered with a non-null result.
export async function inAllFrames(tabId, func, args = [], world = 'ISOLATED') {
  const injections = await executeMasked({
    target: { tabId, allFrames: true }, world, func, args,
  });
  return (injections || []).filter((r) => r && r.result != null).map((r) => ({ frameId: r.frameId, result: r.result }));
}

// ── Field read ───────────────────────────────────────────────────────────────
// Runs in every frame (ISOLATED world: the page cannot tamper with what it
// reads). A frame whose URL does not contain `frameSub` returns only its URL.
// A matching frame returns, per label, every VISIBLE control carrying that label:
//   lookup order <label for>/wrapping <label>, aria-labelledby, aria-label, then
//   the text of the field's form row — the first stage that finds anything wins.
// Values, exactly as the control holds them:
//   input/textarea → .value, NOT trimmed (appended junk must survive the read)
//   <select>       → the selected option's text
//   combobox/listbox/other → the text the closed control shows ("" when that
//                    text is its placeholder)
//   card / password field (cardMask.js) → "[masked card field]" / "[masked password]"
//                    ('' when empty), never the text
function readFieldsInFrame(frameSub, labels) {
  const url = location.href;
  if (!url.includes(frameSub)) return { url, matched: false };
  const CM = globalThis.__fastlinkCardMask;
  if (!CM) return { url, matched: false, error: 'card mask not loaded' };

  const FIELD = 'input:not([type=hidden]):not([type=button]):not([type=submit]):not([type=reset]):not([type=image]),'
    + 'textarea,select,[role=combobox],[role=listbox],[role=textbox],[role=spinbutton],[contenteditable=""],[contenteditable=true]';
  const SKIP_TEXT = 'button,[role=button],[role=tooltip],svg,script,style,template,noscript,[aria-hidden=true],[hidden]';
  const norm = (s) => String(s || '')
    .replace(/[\uE000-\uF8FF]/g, '')          // icon-font glyphs
    .replace(/\s+/g, ' ').trim()
    .replace(/\s*[*:]+$/, '').trim()           // "Name *", "Name:"
    .toLowerCase();
  const visible = (el) => {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n.hidden) return false;
      const cs = getComputedStyle(n);
      if (cs.display === 'none') return false;
      if (n === el && cs.visibility === 'hidden') return false;
    }
    return true;
  };
  // The text a label element shows, without its info buttons, icons, tooltips.
  const labelText = (el) => {
    let out = '';
    const walk = (n) => {
      for (let c = n.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) out += c.nodeValue;
        else if (c.nodeType === 1 && !c.matches(SKIP_TEXT) && !c.matches(FIELD) && c.tagName !== 'OPTION') { out += ' '; walk(c); out += ' '; }
      }
    };
    walk(el);
    return norm(out);
  };
  const isField = (el) => !!el && el.nodeType === 1 && el.matches(FIELD);
  // one control per widget: a combobox <div> wrapping its own <input> is one field
  const outermost = (els) => {
    const uniq = [...new Set(els)].filter((el) => isField(el) && visible(el));
    return uniq.filter((el) => !uniq.some((o) => o !== el && o.contains(el)));
  };

  const readValue = (el) => {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || '';
    const base = { tag, role };
    const kind = CM.fieldKind(el);
    if (kind) base.masked = kind;
    if (tag === 'input' || tag === 'textarea') {
      if (el.type === 'checkbox' || el.type === 'radio') return { ...base, value: String(!!el.checked) };
      return { ...base, value: CM.maskValue(el, el.value == null ? '' : String(el.value)) };
    }
    if (tag === 'select') {
      const o = el.selectedOptions && el.selectedOptions[0];
      return { ...base, value: CM.maskValue(el, o ? o.text : '') };
    }
    const inner = el.querySelector('input:not([type=hidden]),textarea');
    if (inner && visible(inner)) return { ...readValue(inner), tag, role };
    if (CM.holdsCardField(el)) return { ...base, masked: base.masked || 'card', value: CM.CARD_MASK };
    const shown = String(el.textContent || '').replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim();
    const ph = el.getAttribute('aria-placeholder') || el.getAttribute('placeholder');
    const isPlaceholder = (ph && shown === ph.trim())
      || [...el.querySelectorAll('[class*="placeholder" i]')].some((p) => String(p.textContent || '').replace(/\s+/g, ' ').trim() === shown);
    return { ...base, value: isPlaceholder ? '' : shown };
  };

  const fields = {};
  for (const raw of labels) {
    const want = norm(raw);
    let hits = [];
    // 1. <label for> / wrapping <label>
    if (!hits.length) {
      hits = outermost([...document.querySelectorAll('label')]
        .filter((l) => labelText(l) === want).map((l) => l.control).filter(Boolean));
    }
    // 2. aria-labelledby (the whole reference list, or any one element in it)
    if (!hits.length) {
      hits = outermost([...document.querySelectorAll('[aria-labelledby]')].filter((el) => {
        const refs = el.getAttribute('aria-labelledby').split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean);
        return refs.length && (norm(refs.map(labelText).join(' ')) === want || refs.some((r) => labelText(r) === want));
      }));
    }
    // 3. aria-label
    if (!hits.length) {
      hits = outermost([...document.querySelectorAll('[aria-label]')].filter((el) => norm(el.getAttribute('aria-label')) === want));
    }
    // 4. the text of the field's form row: the element showing exactly the label,
    //    then the nearest ancestor holding a field — all of that row's fields
    if (!hits.length && document.body) {
      const labelEls = new Set();
      const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let t = tw.nextNode(); t; t = tw.nextNode()) {
        const piece = norm(t.nodeValue);
        if (!piece || !want.includes(piece)) continue;
        for (let el = t.parentElement, i = 0; el && i < 4; el = el.parentElement, i++) {
          if (el.closest(SKIP_TEXT) || isField(el) || el.querySelector(FIELD)) break;
          if (labelText(el) === want) { labelEls.add(el); break; }
        }
      }
      const rows = [];
      for (const l of labelEls) {
        if (!visible(l)) continue;
        for (let a = l.parentElement, i = 0; a && i < 8; a = a.parentElement, i++) {
          const inRow = outermost([...a.querySelectorAll(FIELD)]);
          if (inRow.length) { rows.push(...inRow); break; }
        }
      }
      hits = outermost(rows);
    }
    fields[raw] = hits.map(readValue);
  }
  return { url, matched: true, fields };
}

// fast_frame_read { frame, fields } — the live values of labelled fields inside
// the frames whose URL contains `frame`, merged across every matching frame.
// Ambiguity is refused: count > 1 → value null.
export async function frameRead({ frame, fields, tabId } = {}) {
  if (typeof frame !== 'string' || !frame) return { error: 'fast_frame_read: frame (a substring of the frame URL) is required' };
  if (!Array.isArray(fields) || !fields.length || fields.some((f) => typeof f !== 'string' || !f.trim())) {
    return { error: 'fast_frame_read: fields must be a non-empty array of label texts' };
  }
  const got = await getInjectableTab(tabId);
  if (got.error) return got;
  const answers = (await inAllFrames(got.tab.id, readFieldsInFrame, [frame, fields])).map((a) => a.result);
  const matched = answers.filter((a) => a.matched);
  if (!matched.length) {
    return { error: `no frame URL contains ${JSON.stringify(frame)}`, frames: answers.map((a) => a.url) };
  }
  const out = {};
  for (const label of fields) {
    const all = matched.flatMap((a) => a.fields[label] || []);
    const first = all[0];
    out[label] = {
      found: all.length > 0,
      count: all.length,
      value: all.length === 1 ? first.value : null,
      ...(first ? { tag: first.tag, role: first.role } : {}),
      ...(all.length === 1 && first.masked ? { masked: first.masked } : {}),
    };
  }
  return { frames: matched.map((a) => a.url), fields: out };
}

// ── Frame tree ───────────────────────────────────────────────────────────────
// Which frame is which comes from chrome.webNavigation.getAllFrames: it runs in
// the browser process (no script in any page, 4ms for 4 frames, ~440ms for
// 1,000) and gives every frame, cross-origin included, with its parent. What
// the browser does NOT know is whether a frame is rendered; only its parent
// document does, so a parent lists its rendered <iframe>s by URL and those URLs
// are matched to that parent's child frames here.

// Map parentFrameId → [{ id, url }] in the browser's order. Empty map on failure.
export async function frameTree(tabId) {
  const byParent = new Map();
  let all = [];
  try { all = (await chrome.webNavigation.getAllFrames({ tabId })) || []; } catch {}
  for (const f of all) {
    if (f.parentFrameId < 0 || f.errorOccurred) continue;
    if (!byParent.has(f.parentFrameId)) byParent.set(f.parentFrameId, []);
    byParent.get(f.parentFrameId).push({ id: f.frameId, url: f.url });
  }
  return byParent;
}

// The child frames of one parent that its rendered <iframe> elements point at:
// each rendered element (`kids` from frameProbe, in the parent's priority order)
// takes one unclaimed child whose URL is exactly its src, else one of the same
// origin, else — a frame that REDIRECTED away from its src (fb#44, BigCommerce:
// src /checkout/payment/hosted-field → payments.bigcommerce.com/pay/hosted_forms)
// — the child at the same index of the parent's window.frames (`kid.idx`; each
// leftover child reports its own index, asked only when such a leftover exists).
// A child no rendered element claims is a hidden / zero-size / not-http frame
// and is not returned. Returns [{ id, url, kid }].
export async function matchChildFrames(tabId, children, kids) {
  const { out, free, left } = matchByUrl(children, kids);
  if (!left.length || !free.length) return out;
  const idx = await childIndexes(tabId, free.map((c) => c.id));
  for (const kid of left) {
    const i = free.findIndex((c) => kid.idx >= 0 && idx.get(c.id) === kid.idx);
    if (i >= 0) out.push({ ...free.splice(i, 1)[0], kid });
  }
  return out;
}

// The URL pass of matchChildFrames: exact src, then same origin. Returns the
// matches, the children left free and the kids left unclaimed. Pure.
// Elements claim in document order (`ord`), the browser's own order of the children: hosted card
// fields can share ONE src, and in priority order (largest first) each took a sibling's frame id.
export function matchByUrl(children, kids) {
  const free = [...(children || [])];
  const out = [], left = [];
  const claimed = new Map();
  for (const kid of [...(kids || [])].sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0))) { const c = claimChild(free, kid.src); if (c) claimed.set(kid, c); }
  for (const kid of kids || []) { const c = claimed.get(kid); if (c) out.push({ ...c, kid }); else left.push(kid); }
  return { out, free, left };
}

// Runs in ONE child frame: its index in the parent's window.frames, or -1.
// WindowProxy identity and indexed `frames` access are allowed cross-origin.
function frameIndexInParent() {
  try {
    const p = window.parent;
    if (p === window) return -1;
    for (let i = 0; i < p.frames.length && i < 1000; i++) if (p.frames[i] === window) return i;
  } catch {}
  return -1;
}

// Map frameId → index in its parent's window.frames, for exactly these frames.
async function childIndexes(tabId, ids) {
  const out = new Map();
  const run = async (frameIds) => {
    const res = await chrome.scripting.executeScript({ target: { tabId, frameIds }, world: 'ISOLATED', func: frameIndexInParent });
    for (const r of res || []) if (r && typeof r.result === 'number') out.set(r.frameId, r.result);
  };
  try { await run(ids); } catch {
    if (ids.length > 1) for (const id of ids) { try { await run([id]); } catch {} }
  }
  return out;
}

// ── Text wait across frames ──────────────────────────────────────────────────
// COST MODEL (measured, headless Chrome, a page of 5,000 iframes — Chrome
// loads at most ~1,000 sub-frames per page, the rest stay empty elements): ONE
// allFrames injection is ~1.2-2s cold / ~110ms warm, and every same-origin
// frame's script runs on the TOP document's main thread, so broadcasting a
// probe every 250ms made a top-frame text wait 13x slower (74ms → 966ms) and
// overran a 3s timeout by ~800ms. So the wait never broadcasts. It walks the
// frame tree from the top, injecting into a few NAMED frames per tick
// (target.frameIds):
//   • a frame is visited only when its parent renders it (a box of at least
//     10×10 px, not visibility:hidden — a 4px widget strip holds nothing to read) and it is http(s) — in-view first, then by area;
//   • at most FRAME_WALK.perTick frames per tick, FRAME_WALK.gapMs apart; a
//     finished pass backs off (firstMs → doubling → maxMs) before the next;
//   • the first tick waits FRAME_WALK.firstMs, so text already in the top
//     document resolves through page.js alone, with no frame work at all.

// Runs in ONE frame (ISOLATED world). Reports this frame's URL; when `needle`
// is given, whether its rendered text contains it (script/style/template/
// noscript text does not count); and, unless it was found, its rendered http(s)
// child frames as { src, origin, x, y, w, h, cx, cy, inView } in this frame's
// viewport (cx/cy = the content-box origin) — in-view first, then by area, at
// most `maxKids`, the element scan bounded to ~30ms.
// This is the ONE frame enumeration: the text wait, fast_snapshot, the DOM
// tools, the frame notice and framesAppeared all use it. ISOLATED world, so the
// page cannot patch the DOM APIs it reads, and it needs no page.js in the frame
// (a reloaded tab has none until the first page.js call re-injects it; fb#34,
// mac1 Stripe: the wait found the card frame, while snapshot/fill — then asking
// page.js with a 1.5s cap — said "no visible frame on this page").
function frameProbe(needle, maxKids) {
  const url = location.href;
  let found = false;
  if (needle && document.body) {
    const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let text = '';
    for (let t = tw.nextNode(); t; t = tw.nextNode()) {
      const p = t.parentElement;
      if (p && p.closest('script,style,template,noscript,[hidden]')) continue;
      text += t.nodeValue;
    }
    found = text.replace(/\s+/g, ' ').toLowerCase().includes(needle);
  }
  if (found) return { url, found, kids: [] };
  const kids = [];
  // The page's own frames, then those inside open shadow roots (GlassesUSA's Primer card
  // fields, 12-29: querySelectorAll does not enter a shadow root, so no frame was listed).
  const els = Array.from(document.querySelectorAll('iframe,frame'));
  const s0 = Date.now(), roots = [document];
  search: for (let r = 0; r < roots.length; r++) {
    const all = roots[r].querySelectorAll('*');
    for (let i = 0; i < all.length; i++) {
      if ((i & 1023) === 1023 && Date.now() - s0 > 40) break search;
      const sr = all[i].shadowRoot;
      if (sr) { roots.push(sr); els.push(...sr.querySelectorAll('iframe,frame')); }
    }
  }
  const vw = window.innerWidth || 0, vh = window.innerHeight || 0;
  // element → its index in window.frames: the identity of a frame that
  // redirected away from its src (matchChildFrames)
  const slot = new Map();
  try { for (let i = 0; i < window.frames.length && i < 1000; i++) slot.set(window.frames[i], i); } catch {}
  const t0 = Date.now();
  for (let i = 0; i < els.length; i++) {
    if ((i & 127) === 127 && Date.now() - t0 > 30) break;
    const el = els[i];
    // A frame the page writes itself (no src, about:, srcdoc: Amazon's apx-secure-iframe, fb#49)
    // whose document this one can reach is read by page.js here (ownedFrameDoc), so it is not a
    // kid. One it cannot reach (sandboxed: an opaque origin) is, under the URL the browser gives
    // it, so it is matched to its frame id and read like a cross-origin frame.
    const raw = (el.getAttribute('src') || '').trim();
    const written = el.hasAttribute('srcdoc') || !raw || /^about:/i.test(raw);
    let src = '';
    if (written) {
      let doc = null;
      try { doc = el.contentDocument; } catch {}
      if (doc) continue;
      src = el.hasAttribute('srcdoc') ? 'about:srcdoc' : 'about:blank';
    } else {
      try { src = new URL(raw, location.href).href; } catch {}
      if (!/^https?:/.test(src)) continue;
    }
    const r = el.getBoundingClientRect();
    if (!(r.width >= 10 && r.height >= 10)) continue;
    try { const cs = getComputedStyle(el); if (cs.visibility === 'hidden' || cs.display === 'none') continue; } catch {}
    const inView = r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
    let origin = '';
    try { origin = written ? location.origin : new URL(src).origin; } catch {}
    let idx = -1;
    try { idx = slot.has(el.contentWindow) ? slot.get(el.contentWindow) : -1; } catch {}
    kids.push({ src, origin, idx, ord: i, x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
      cx: r.left + (el.clientLeft || 0), cy: r.top + (el.clientTop || 0), inView });
  }
  kids.sort((a, b) => (b.inView - a.inView) || (b.w * b.h - a.w * a.h));
  return { url, found, kids: kids.slice(0, maxKids) };
}

const WAIT_GRACE_MS = 400;
export const FRAME_WALK = { firstMs: 300, gapMs: 60, maxMs: 2000, perTick: 12, maxKids: 200, depth: 4 };

const originOf = (u) => { try { return new URL(u).origin; } catch { return ''; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

// Inject frameProbe into exactly these frames. A frame that cannot be injected
// (another extension's page, a frame torn down since it was listed) fails the
// whole call, so a failed batch is retried one frame at a time. Returns
// Map frameId → result | null.
async function probeFrames(tabId, ids, needle, maxKids) {
  const out = new Map(ids.map((id) => [id, null]));
  const run = async (frameIds) => {
    const res = await chrome.scripting.executeScript({ target: { tabId, frameIds }, world: 'ISOLATED', func: frameProbe, args: [needle, maxKids] });
    for (const r of res || []) if (r && out.has(r.frameId)) out.set(r.frameId, r.result ?? null);
  };
  try { await run(ids); } catch {
    if (ids.length > 1) for (const id of ids) { try { await run([id]); } catch {} }
  }
  return out;
}

// The rendered child frames of one document (frameProbe's kids), or [] when the
// document did not answer.
export async function renderedFrames(tabId, frameId = 0) {
  const r = (await probeFrames(tabId, [frameId], null, FRAME_WALK.maxKids)).get(frameId);
  return (r && Array.isArray(r.kids)) ? r.kids : [];
}

// fast_wait {text} that can see inside frames. `topWait` is page.js's own
// top-frame wait (a promise-returning function); it runs untouched. Rendered
// sub-frames are walked in bounded ticks (FRAME_WALK above): text found inside
// one resolves the wait at once (inFrame:true + the frame URL), and `cancelTop`
// stops page.js's still-running wait so it does not poll on behind the answer.
// If the top wait times out, its result gains `frames: {searched, unsearched}`
// — the origins searched, and those of rendered frames that were not.
export async function waitTextAnyFrame(args, topWait, { cancelTop, walk = FRAME_WALK } = {}) {
  const text = String((args && args.text) || '');
  const needle = text.replace(/\s+/g, ' ').trim().toLowerCase();
  const got = await getInjectableTab(args && args.tabId);
  if (got.error || !needle) return topWait();
  const tabId = got.tab.id;
  const t0 = Date.now();
  const deadline = t0 + ((args && args.timeoutMs) || 5000);
  let settled = false;
  const top = Promise.resolve(topWait()).then((r) => { settled = true; return r; });
  const pause = (ms) => Promise.race([top, sleep(Math.min(ms, deadline - Date.now()))]);

  const searched = new Map();     // frameId → url
  const failed = new Map();       // frameId → url
  let pass = [], cursor = 0, backoff = walk.firstMs, tree = new Map();
  await pause(walk.firstMs);
  while (!settled && Date.now() < deadline) {
    if (cursor >= pass.length) {
      // a new pass: the frame tree as it is now, from the top document down
      tree = await frameTree(tabId);
      const topKids = tree.size ? await renderedFrames(tabId, 0) : [];
      pass = (await matchChildFrames(tabId, tree.get(0), topKids)).map((k) => ({ ...k, depth: 1 }));
      cursor = 0;
      if (!pass.length) { await pause(backoff); backoff = Math.min(backoff * 2, walk.maxMs); continue; }
    }
    if (settled) break;
    const batch = pass.slice(cursor, cursor + walk.perTick);
    cursor += batch.length;
    const res = await probeFrames(tabId, batch.map((f) => f.id), needle, walk.maxKids);
    if (settled) break;
    for (const f of batch) {
      const r = res.get(f.id);
      if (!r) { failed.set(f.id, f.url); continue; }
      searched.set(f.id, r.url);
      failed.delete(f.id);
      if (r.found) {
        if (cancelTop) { try { await cancelTop(); } catch {} }
        return {
          found: { text, frame: originOf(r.url), frameId: f.id }, inFrame: true,
        };
      }
      if (f.depth < walk.depth) for (const k of await matchChildFrames(tabId, tree.get(f.id), r.kids)) pass.push({ ...k, depth: f.depth + 1 });
    }
    if (cursor >= pass.length) { await pause(backoff); backoff = Math.min(backoff * 2, walk.maxMs); }
    else await pause(walk.gapMs);
  }
  // The wait answers at its timeoutMs whatever the page does: page.js checks its
  // deadline only between polls, and one poll on a heavy page (a 1,000-frame
  // test page) ran ~1s, so a 10000ms wait returned at 11.3s. Past the grace the
  // page's wait is cancelled and the timeout is answered from here.
  let r = await Promise.race([top, sleep(deadline + WAIT_GRACE_MS - Date.now()).then(() => null)]);
  if (r === null && !settled) {
    if (cancelTop) { try { await cancelTop(); } catch {} }
    r = { error: `Timed out waiting for "${text}"`, pageBusy: true, hint: 'the page was too busy to finish its own search in time — the text was not seen; read the page (fast_snapshot / fast_screenshot) before waiting again' };
  } else if (r === null) r = await top;
  if (!r || r.found || !r.error) return r;
  const answered = new Set([...searched.values()].map(originOf));
  const notReached = pass.slice(cursor).map((f) => f.url);
  const unsearched = [...new Set([...failed.values(), ...notReached].map(originOf))].filter((o) => o && !answered.has(o));
  if (!answered.size && !unsearched.length) return r;
  return {
    ...r,
    frames: { searched: [...answered], unsearched },
    ...(unsearched.length ? { framesHint: `not found in the top document or any searched frame; frames from ${unsearched.join(', ')} could not be searched, so the text may be there — their content is visible in fast_screenshot, but DOM tools cannot target it` } : {}),
  };
}

// ── DOM tools inside frames ──────────────────────────────────────────────────
// A frame with its own http(s) document — cross-origin, or same-origin (page.js
// reads only parent-written about:blank/srcdoc frames itself: ownedFrameDoc) — is
// read here. The top document cannot see into a cross-origin frame, and a same-origin
// frame's content is a live document of its own; the extension reaches both. So
// the REAL page.js (the same MAIN-world script the manifest runs in the top
// document) is run inside each visible such frame, and what it returns
// is translated into top-page space: every {x, y} gains the frame's content-box
// origin, every snapshot id `i` becomes "f<frameId>:<i>". One core for every
// tool; `ctx.run(frameId, action, args)` is index.js's page.js bridge
// (frameId 0 = the top document).
//
// Which frames: the ones frameProbe reports rendered in their parent (the same
// enumeration the text wait walks), mapped to extension frame ids through
// webNavigation (only asked when such a frame exists), nested to REACH.depth,
// at most REACH.maxFrames — in-view first, then the largest.
export const REACH = { maxFrames: 8, depth: 2, dryMs: 1500, snapMs: 2500, retryMs: 250 };

// The frames the user SEES that DOM tools did not read: rendered in the top
// document, on screen, at least NOTICE_MIN, and not in `readSrcs`. Named up
// front so the model does not wait for text it cannot reach (live Azure: a
// header-only snapshot, 56s of waits for text plainly on screen). Pure.
const NOTICE_MIN = { w: 100, h: 50 }, NOTICE_LIST = 4;
export function frameNoticeFor(kids, readSrcs = new Set()) {
  const left = (kids || []).filter((k) => k.inView && k.w >= NOTICE_MIN.w && k.h >= NOTICE_MIN.h && !readSrcs.has(k.src))
    .sort((a, b) => b.w * b.h - a.w * a.h);
  if (!left.length) return {};
  const shown = left.slice(0, NOTICE_LIST);
  const boxes = shown.map((k) => ({ origin: k.origin && k.origin !== 'null' ? k.origin : '(unknown origin)', x: k.x, y: k.y, w: k.w, h: k.h }));
  const more = left.length > shown.length ? ` and ${left.length - shown.length} more` : '';
  return {
    frameNotice: `${left.length} frame(s) DOM tools cannot read: ${boxes.map((b) => `${b.origin} at ${b.x},${b.y} ${b.w}x${b.h}`).join('; ')}${more} (visible in fast_screenshot only)`,
    opaqueFrames: boxes,
  };
}

const withTimeout = (p, ms) => Promise.race([Promise.resolve(p).catch(() => null), sleep(ms).then(() => null)]);
const claimChild = (free, src) => {
  let i = free.findIndex((c) => c.url === src);
  if (i < 0) i = free.findIndex((c) => originOf(c.url) && originOf(c.url) === originOf(src));
  return i >= 0 ? free.splice(i, 1)[0] : null;
};

// [{ frameId, origin, url, src, box:{x,y,w,h}, ox, oy }] in top-page space, plus
// `unmapped`: rendered frames that no extension frame id answers for.
// `topKids`: the top document's renderedFrames when the caller already has them.
export async function frameTargets(ctx, { topKids } = {}) {
  const targets = [], unmapped = [];
  let tree = null;
  let level = [{ frameId: 0, ox: 0, oy: 0, kids: topKids }];
  for (let d = 0; d < REACH.depth && level.length && targets.length < REACH.maxFrames; d++) {
    const next = [];
    for (const p of level) {
      const seen = p.kids || await renderedFrames(ctx.tabId, p.frameId);
      if (!seen.length) continue;
      if (!tree) tree = await frameTree(ctx.tabId);
      const matched = await matchChildFrames(ctx.tabId, tree.get(p.frameId), seen);
      const byKid = new Map(matched.map((m) => [m.kid, m]));
      for (const f of seen) {
        if (targets.length >= REACH.maxFrames) break;
        const child = byKid.get(f);
        if (!child) { unmapped.push({ parent: p.frameId, src: f.src }); continue; }
        const t = {
          frameId: child.id, origin: (originOf(child.url) !== 'null' && originOf(child.url)) || f.origin, url: child.url, src: f.src, parent: p.frameId,
          box: { x: Math.round(f.x + p.ox), y: Math.round(f.y + p.oy), w: f.w, h: f.h },
          ox: p.ox + f.cx, oy: p.oy + f.cy,
        };
        targets.push(t);
        next.push({ frameId: t.frameId, ox: t.ox, oy: t.oy });
      }
    }
    level = next;
  }
  return { targets, unmapped };
}

// A frame's result in top-page space: x/y shifted, snapshot ids namespaced. Pure.
export function toTopSpace(result, t) {
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = walk(x);
    if (typeof o.x === 'number' && typeof o.y === 'number') { o.x = Math.round(o.x + t.ox); o.y = Math.round(o.y + t.oy); }
    if (typeof o.i === 'number') o.i = `f${t.frameId}:${o.i}`;
    return o;
  };
  return walk(result);
}
// A frame is named by its origin and frame id — its URL (a portal blade's is ~250 chars
// with a session id) is never repeated to the caller.
const frameTag = (t) => ({ frame: t.origin, frameId: t.frameId });
const inFrame = (t, r) => {
  if (!r || typeof r !== 'object') return r;
  return { inFrame: frameTag(t), ...toTopSpace(r, t) };
};

// fast_snapshot: the top document's snapshot, plus `frames:[{frame, url,
// frameId, box, …that frame's snapshot in top-page space}]` for each visible
// frame read within REACH.snapMs. The frame notice then names only
// the frames that could not be read. `args.frame` (URL substring) reads just that frame.
export async function snapshotWithFrames(ctx, args) {
  if (args && args.frame) {
    const r = await inNamedFrame(ctx, 'fast_snapshot', args);
    // An empty frame read says where the controls are (fb#48 follow-up, HO-261221-145231-za3a:
    // Chase's sign-in was filled with frame:…, then "Confirm your identity" was read with the
    // same frame and came back count:0 while "Get a text" was on screen).
    if (r && !r.error && !(r.items && r.items.length)) {
      const { frame, ...rest } = args;
      const whole = await withTimeout(snapshotWithFrames(ctx, { ...rest, limit: 8 }), REACH.snapMs);
      if (whole && !whole.error) {
        const elsewhere = [];
        if (whole.items && whole.items.length) elsewhere.push(`the page itself has ${whole.count ?? whole.items.length} (${whole.items.slice(0, 4).map((i) => JSON.stringify(String(i.text || i.label || i.tag).slice(0, 40))).join(', ')})`);
        for (const f of whole.frames || []) if (f.items && f.items.length && !(r.inFrame && f.frameId === r.inFrame.frameId)) elsewhere.push(`frame ${f.frame} (f${f.frameId}) has ${f.count ?? f.items.length}`);
        if (elsewhere.length) r.hint = `frame:${JSON.stringify(String(frame))} has no controls now, but ${elsewhere.join('; ')}: call fast_snapshot without frame (the page moved out of that frame).`;
      }
    }
    return r;
  }
  const [top, kids] = await Promise.all([ctx.run(0, 'fast_snapshot', args), renderedFrames(ctx.tabId, 0)]);
  if (!top || top.error) return top;
  noteSeenFrames(ctx.tabId, kids.map((k) => k.src));
  if (!kids.length) return top;
  const { targets } = await frameTargets(ctx, { topKids: kids });
  if (!targets.length) return { ...frameNoticeFor(kids), ...top };
  const t0 = Date.now();
  const snaps = await Promise.all(targets.map((t) => withTimeout(ctx.run(t.frameId, 'fast_snapshot', { ...args }), REACH.snapMs - (Date.now() - t0))));
  const frames = [];
  const readTop = new Set();
  targets.forEach((t, k) => {
    const s = snaps[k];
    if (!s || s.error) return;
    const { url: _u, ...body } = s;
    frames.push({ frame: t.origin, frameId: t.frameId, box: t.box, ...toTopSpace(body, t) });
    if (t.parent === 0) readTop.add(t.src);
  });
  const notice = frameNoticeFor(kids, readTop);
  if (!frames.length) return { ...notice, ...top };
  const framesNote = `read ${frames.length} frame(s) into frames; act on their items by id or text`;
  // frames lead the top document's own items: on a framed app the top is chrome only
  const { url, title, ...others } = top;
  return { framesNote, ...notice, url, title, frames, ...others };
}

// The frames a call names (frame:"<origin|URL part|fN>"), enumerated fresh. An
// empty or missing match is enumerated ONCE more after REACH.retryMs: a frame
// replaced by a reload or a re-render (new frame id, fb#34) is found again
// instead of the call answering "no visible frame".
async function namedTargets(ctx, want) {
  const byId = /^f?(\d+)$/.exec(want);
  const pick = (targets) => targets.filter((t) => (byId ? t.frameId === Number(byId[1]) : (t.url.includes(want) || t.src.includes(want) || t.origin.includes(want))));
  let { targets } = await frameTargets(ctx);
  let hits = pick(targets);
  if (!hits.length) {
    await sleep(REACH.retryMs);
    ({ targets } = await frameTargets(ctx));
    hits = pick(targets);
  }
  return { targets, hits };
}

// Run `action` in the one visible frame whose URL contains args.frame. A value that
// names no frame (live OCI: the model passed the TOP page URL) lists the frame URLs
// that do exist.
export async function inNamedFrame(ctx, action, args, named) {
  const want = String(args.frame);
  const { targets, hits } = named || await namedTargets(ctx, want);
  if (hits.length !== 1) {
    const names = (hits.length ? hits : targets).map((t) => `${t.origin} (f${t.frameId})`).join(', ');
    return {
      error: hits.length
        ? `frame:${JSON.stringify(want)} matches ${hits.length} frames (nothing done); pass one frame id: ${names}`
        : targets.length
          ? `no frame matches ${JSON.stringify(want)} (nothing done); frames: ${names}${ctx.topUrl && ctx.topUrl.includes(want) ? '; that is the top page — omit frame' : ''}`
          : 'no visible frame on this page (nothing done); omit frame',
    };
  }
  const { frame, ...rest } = args;
  return inFrame(hits[0], await ctx.run(hits[0].frameId, action, { ...rest, idPrefix: `f${hits[0].frameId}:` }));
}

// fast_key_press: keys go to the focused element, in the frame that holds it (fb#49: focus in
// Amazon's card form, inside www.amazon.com's frame, left the top document's focus on the
// <iframe>, so the keys never reached the field). `frameId` comes from input.js focusedFrame.
export async function keyPressInFocus(ctx, args, frameId) {
  if (!frameId) return ctx.run(0, 'fast_key_press', args);
  const { targets } = await frameTargets(ctx);
  const t = targets.find((x) => x.frameId === frameId) || { frameId, origin: '', ox: 0, oy: 0 };
  return inFrame(t, await ctx.run(frameId, 'fast_key_press', { ...args, idPrefix: `f${frameId}:` }));
}

// fast_click / fast_fill / fast_select_option, frame-aware. With no visible
// cross-origin frame this is exactly the top-document call. With some, the top
// document and every frame are asked IN PARALLEL whether they hold the target
// (dryRun: one look, no auto-wait, nothing done), so a target that lives in a
// frame never pays the top document's auto-wait:
//   top has it, no frame does   → the normal top call
//   no document has it          → the normal top call (it auto-waits; the page may still be mounting)
//   exactly one frame, not top  → acted inside that frame, result in top-page space + inFrame
//   several documents have it   → refused, candidates from each; pass frame:"…" or an id
// {fields} / {selections} are planned per field the same way, and the results merged.
const MULTI = { fast_fill: 'fields', fast_select_option: 'selections' };
export async function actWithFrames(ctx, action, args = {}) {
  const idm = typeof args.id === 'string' && /^f(\d+):(\d+)$/.exec(args.id);
  if (idm) {
    const { targets } = await frameTargets(ctx);
    const t = targets.find((x) => x.frameId === Number(idm[1]));
    if (!t) return { error: `id ${args.id} points into frame ${idm[1]}, which is no longer a visible frame — nothing was done; take a fresh fast_snapshot`, idStale: true };
    return inFrame(t, await ctx.run(t.frameId, action, { ...args, id: Number(idm[2]), idPrefix: `f${t.frameId}:` }));
  }
  // frame:"…" naming several frames (Stripe renders the card AND the address form from
  // js.stripe.com, fb#34): the target is searched in those frames only, as below
  let scoped = null;
  if (args.frame) {
    const named = await namedTargets(ctx, String(args.frame));
    const noTarget = action === 'fast_click' && !(args.text != null && String(args.text).trim() !== '');
    if (named.hits.length <= 1 || noTarget) return inNamedFrame(ctx, action, args, named);
    scoped = named.hits;
    const { frame, ...rest } = args;
    args = rest;
  }
  if (!scoped && args.id != null && args.id !== '') return ctx.run(0, action, args);   // a top-document id
  const topKids = scoped ? [] : await renderedFrames(ctx.tabId, 0);
  if (!scoped && !topKids.length) return ctx.run(0, action, args);
  const { targets } = scoped ? { targets: scoped } : await frameTargets(ctx, { topKids });
  // a miss in the top document names the visible frames that could NOT be read
  // (the ones read were searched and did not hold the target either)
  const topCall = async (readSrcs) => {
    const r = await ctx.run(0, action, args);
    const missed = r && typeof r === 'object' && (r.error || (typeof r.missed === 'number' && r.missed > 0) || (typeof r.failed === 'number' && r.failed > 0));
    return missed ? { ...frameNoticeFor(topKids, readSrcs), ...r } : r;
  };
  if (!targets.length) return topCall(new Set());
  // no text and no id: page.js refuses it (an index is not an item id) — nothing to search frames for
  if (action === 'fast_click' && !(args.text != null && String(args.text).trim() !== '')) return ctx.run(0, action, args);

  const multiKey = MULTI[action];
  let entries = null;   // [[key, spec]] for the per-field forms
  if (multiKey === 'fields' && args.fields && typeof args.fields === 'object' && !Array.isArray(args.fields)) entries = Object.entries(args.fields);
  if (multiKey === 'selections' && args.selections && typeof args.selections === 'object' && !Array.isArray(args.selections)) {
    entries = Object.entries(args.selections);
    if (args.field != null && args.option != null && !(String(args.field) in args.selections)) entries.push([String(args.field), { option: args.option, index: args.index, section: args.section ?? args.near }]);
  }
  const keyOf = () => (action === 'fast_click' ? null : String(action === 'fast_fill' ? args.match : args.field));
  const dry = await Promise.all([scoped ? null : 0, ...targets.map((t) => t.frameId)].map((id) => (id == null ? null : withTimeout(ctx.run(id, action, { ...args, dryRun: true }), REACH.dryMs))));
  const readSrcs = new Set(targets.filter((t, k) => t.parent === 0 && dry[k + 1] && !dry[k + 1].error).map((t) => t.src));
  const statusIn = (d, key) => {
    if (!d || d.error) return 'missing';
    if (action === 'fast_click') return d.found ? 'found' : 'missing';
    return (d.fields && d.fields[key]) || 'missing';
  };
  const where = (key) => {
    const top = statusIn(dry[0], key);
    const hits = targets.map((t, k) => ({ t, s: statusIn(dry[k + 1], key), d: dry[k + 1] })).filter((h) => h.s !== 'missing');
    // found nowhere: the normal call (it auto-waits) in the top document, or in the first named frame
    if (!hits.length) return { in: scoped ? targets[0] : 'top' };
    if (top === 'missing' && hits.length === 1) return { in: hits[0].t };
    const label = key == null ? JSON.stringify(args.text ?? args.id) : JSON.stringify(key);
    return {
      refuse: {
        error: `${label} matches in ${top === 'missing' ? '' : 'the top document and in '}${hits.length} frame(s) — nothing was done`,
        candidates: [
          ...(top === 'missing' ? [] : [{ frame: 'top', ...(dry[0] && dry[0].best ? dry[0].best : {}) }]),
          ...hits.map((h) => ({ ...frameTag(h.t), box: h.t.box, ...(h.d && h.d.best ? toTopSpace(h.d.best, h.t) : {}) })),
        ],
        hint: 'pass frame:"<part of the frame URL>" to act inside one frame, or the item id from fast_snapshot',
      },
    };
  };

  if (!entries) {
    const w = where(keyOf());
    if (w.refuse) return w.refuse;
    if (w.in === 'top') return topCall(readSrcs);
    return inFrame(w.in, await ctx.run(w.in.frameId, action, { ...args, idPrefix: `f${w.in.frameId}:` }));
  }

  // per field: group by document, run each group, merge in the caller's order
  const groups = new Map();   // 'top' | frameId → { t, keys }
  const refused = new Map();
  for (const [key] of entries) {
    const w = where(key);
    if (w.refuse) { refused.set(key, w.refuse); continue; }
    const gk = w.in === 'top' ? 'top' : w.in.frameId;
    if (!groups.has(gk)) groups.set(gk, { t: w.in === 'top' ? null : w.in, keys: [] });
    groups.get(gk).keys.push(key);
  }
  if (!refused.size && groups.size === 1 && groups.has('top')) return topCall(readSrcs);
  const specOf = new Map(entries);
  const parts = [];
  for (const [gk, g] of groups) {
    const sub = { ...args, [multiKey]: Object.fromEntries(g.keys.map((k) => [k, specOf.get(k)])), ...(gk !== 'top' ? { idPrefix: `f${gk}:` } : {}) };
    if (multiKey === 'selections') { delete sub.field; delete sub.option; }
    const r = await ctx.run(gk === 'top' ? 0 : gk, action, sub);
    parts.push({ g, r: g.t ? inFrame(g.t, r) : r });
  }
  return mergeParts(action, entries.map(([k]) => k), parts, refused);
}

// One result for a per-field call that ran in several documents. The head is the
// AND / sum of the parts' own heads (each part rolled up its own fields); a
// refused field counts as missed/failed. Pure.
export function mergeParts(action, keys, parts, refused) {
  const bag = action === 'fast_fill' ? 'fields' : 'results';
  const byKey = {};
  for (const { g, r } of parts) {
    const own = (r && r[bag]) || {};
    for (const k of g.keys) {
      const v = own[k] || (r && r.error ? { error: r.error } : { error: 'not done' });
      byKey[k] = g.t ? { ...v, frame: g.t.origin } : v;
    }
  }
  for (const [k, ref] of refused) byKey[k] = ref;
  const out = {};
  const heads = parts.map((p) => p.r || {});
  const n = (v) => (typeof v === 'number' ? v : 0);
  const partOk = (h) => !h.error && h.verified === true;
  out.verified = !refused.size && heads.every(partOk);
  if (action === 'fast_fill') {
    out.filled = heads.reduce((a, h) => a + n(h.filled), 0);
    out.missed = heads.reduce((a, h) => a + n(h.missed), 0) + refused.size;
  } else {
    out.picked = heads.reduce((a, h) => a + n(h.picked), 0);
    out.failed = heads.reduce((a, h) => a + n(h.failed), 0) + refused.size;
  }
  out.total = keys.length;
  const summaries = heads.map((h) => h.summary || (h.error && !h[bag] ? h.error : null)).filter(Boolean);
  if (refused.size) summaries.push(`refused (matches in several documents): ${[...refused.keys()].join(', ')}`);
  if (summaries.length) out.summary = summaries.join(' | ');
  for (const k of ['uncommitted', 'reverted']) { const all = heads.flatMap((h) => h[k] || []); if (all.length) out[k] = all; }
  const hints = heads.map((h) => h.hint).filter(Boolean);
  if (hints.length) out.hint = hints.join(' | ');
  out[bag] = Object.fromEntries(keys.map((k) => [k, byKey[k]]));
  const snapPart = parts.find((p) => p.r && p.r.snapshot);
  if (snapPart) out.snapshot = snapPart.r.snapshot;
  return out;
}

// A selector wait that timed out in the top document names the rendered frames
// it could be in (a selector is matched in one document only).
export async function withSelectorFrameHint(ctx, r, selector) {
  if (!r || typeof r !== 'object' || !/^Timed out waiting for selector/.test(r.error || '')) return r;
  const { frameNotice } = frameNoticeFor(await renderedFrames(ctx.tabId, 0));
  if (!frameNotice) return r;
  const list = frameNotice.replace(/^\d+ frame\(s\) DOM tools cannot read: /, '').replace(/ \(visible in fast_screenshot only\)$/, '');
  return { ...r, error: `Timed out waiting for selector ${JSON.stringify(selector)} in this document — it may be inside a visible frame (${list}); pass frame:"<part of the frame URL>" to wait there` };
}

// ── Frames the model has not seen ────────────────────────────────────────────
// A text wait that hits inside a frame carries that frame's items (the bounded
// auto-snapshot an action carries), so the fields arrive with the hit: live Azure
// aef0c734 — the only snapshot ran during the login hop and saw nothing, the wait
// hit in the blade frame, and the model never read again (it guessed coordinates).
export async function withFrameHitSnapshot(ctx, r, args = {}) {
  if (!r || typeof r !== 'object' || !r.inFrame || !r.found || args.noSnapshot) return r;
  const { targets } = await frameTargets(ctx);
  const t = targets.find((x) => x.frameId === r.found.frameId) || targets.find((x) => x.url === r.found.frame);
  if (!t) return r;
  const s = await withTimeout(ctx.run(t.frameId, 'fast_snapshot', { autoCap: true, nearText: args.text, ...(args.full ? { full: true } : {}), ...(typeof args.limit === 'number' ? { limit: args.limit } : {}) }), REACH.snapMs);
  if (!s || s.error) return r;
  markSeen(ctx.tabId, [t.src]);
  const { url: _u, ...body } = s;
  return { ...r, snapshot: { frame: t.origin, frameId: t.frameId, box: t.box, ...toTopSpace(body, t) } };
}

// Per tab: the top-level frames (by src) that the last fast_snapshot listed. A later
// action or wait whose page now shows a frame outside that set says so in one line —
// the model's last read predates it (a snapshot taken mid-redirect, a frame that
// renders late). Only the top document's own frame scan runs per call; the frame
// tree is asked only when a new frame is on screen.
const SEEN = new Map();   // tabId → Set(src)
function noteSeenFrames(tabId, srcs) { if (tabId != null) SEEN.set(tabId, new Set(srcs)); }
function markSeen(tabId, srcs) { const s = SEEN.get(tabId); if (s) for (const x of srcs) s.add(x); }
export async function framesAppeared(ctx) {
  const seen = SEEN.get(ctx.tabId);
  if (!seen) return null;   // no snapshot yet: nothing the model could have missed
  const all = await renderedFrames(ctx.tabId, 0);
  // only a frame big enough to be named in a notice is worth a line (not a 4px widget strip)
  const fresh = all.filter((k) => !seen.has(k.src) && k.inView && k.w >= NOTICE_MIN.w && k.h >= NOTICE_MIN.h);
  if (!fresh.length) return null;
  const { targets } = await frameTargets(ctx, { topKids: fresh });
  for (const f of fresh) seen.add(f.src);
  if (!targets.length) return null;
  const counts = await Promise.all(targets.map((t) => withTimeout(ctx.run(t.frameId, 'fast_snapshot', { autoCap: true }), 1000)));
  return `new frame(s) since your last snapshot: ${targets.map((t, k) => `${t.origin} f${t.frameId} (${counts[k] && typeof counts[k].count === 'number' ? counts[k].count : '?'} items)`).join('; ')}`;
}


// ── Read size ────────────────────────────────────────────────────────────────
// A fast_snapshot result must stay a size the model digests quickly (live Oracle dd2cf71c:
// a default read of 80,136 chars — ~50k uncached tokens — took the model 43.6s and ended
// with no tool call). The page, its frames and any open dialog are ranked together:
// dialog / open-menu items, then on-screen controls, then other on-screen items, then
// offscreen items (first reduced to compact lines), content blocks last. Past `max`
// the lowest-ranked go, and the result leads with truncated:true, the counts, and how to
// get more. Pure.
export const READ_MAX = 16000, READ_MAX_FULL = 40000;
const INTERACTIVE_TAG = /^(input|select|textarea|button|a)$/;
const itemRank = (it) => (it.inDialog || it.inOverlay ? 4 : it.offscreen ? 1 : (INTERACTIVE_TAG.test(it.tag || '') || it.role) ? 3 : 2);
const compactItem = (it) => {
  const { x, y, w, h, innerText, describedBy, title, ...rest } = it;
  return rest;
};
export function capRead(result, max, { full = false } = {}) {
  if (!result || typeof result !== 'object' || result.error) return result;
  const size = () => JSON.stringify(result).length;
  if (size() <= max) return result;
  const limit = max - 300;   // room for the truncated / dropped / hint head
  const docs = [result, ...(Array.isArray(result.frames) ? result.frames : [])];
  // 1. offscreen items become compact lines
  for (const d of docs) if (Array.isArray(d.items)) d.items = d.items.map((it) => (it && it.offscreen ? compactItem(it) : it));
  let droppedItems = 0, droppedContent = 0;
  if (size() > limit) {
    // 2. drop from the bottom of the ranking, one batch at a time
    const pool = [];
    docs.forEach((d, di) => {
      (d.items || []).forEach((it, k) => pool.push({ d, list: 'items', ref: it, rank: itemRank(it), k: -k }));
      (d.content || []).forEach((c, k) => pool.push({ d, list: 'content', ref: c, rank: 0, k: -k }));
    });
    pool.sort((a, b) => (a.rank - b.rank) || (a.k - b.k));   // lowest rank first; within a rank, the last in document order first
    const gone = new Set();
    let i = 0;
    while (i < pool.length) {
      const over = size() - limit;
      if (over <= 0) break;
      const batch = pool.slice(i, i + (over > 4000 ? 10 : 1));
      i += batch.length;
      for (const p of batch) { gone.add(p.ref); if (p.list === 'items') droppedItems++; else droppedContent++; }
      for (const d of docs) {
        if (Array.isArray(d.items)) d.items = d.items.filter((x) => !gone.has(x));
        if (Array.isArray(d.content)) d.content = d.content.filter((x) => !gone.has(x));
        if (Array.isArray(d.items)) d.count = d.items.length;
        if (Array.isArray(d.content)) d.contentCount = d.content.length;
      }
    }
  }
  const more = full
    ? `limit:N, or frame:"fN" to read one frame`
    : `full:true (up to ${Math.round(READ_MAX_FULL / 1000)}k chars), limit:N, or frame:"fN" to read one frame`;
  const head = { truncated: true, dropped: { items: droppedItems, content: droppedContent }, hint: `read capped at ~${Math.round(max / 1000)}k chars: ${droppedItems} item(s) / ${droppedContent} content block(s) not shown (offscreen ones as short lines) — ${more}` };
  const { truncated, dropped, hint, ...rest } = result;
  return { ...head, ...rest };
}
