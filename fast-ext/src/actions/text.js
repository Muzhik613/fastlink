import { injectInTab } from '../util.js';

export async function getText(args = {}) {
  const r = await injectInTab({
    world: 'ISOLATED',
    tabId: args.tabId,
    func: extractText,
    args: [args.selector || null, args.offset ?? 0, args.maxLen ?? null, !!args.html, args.limit ?? null],
    masked: true,
  });
  // JSON string across executeScript (Chrome sorts returned object keys) so
  // `truncated` stays the first field.
  return r.error ? r : JSON.parse(r.result);
}

// Runs in the page (self-contained: executeScript serializes this function).
// Reads the window [offset, offset + maxLen) of the text (maxLen ≤ CHUNK_MAX, default
// CHUNK_MAX). While more remains, the full text stays cached in this extension's isolated
// world, so the next window (offset > 0, same selector/html) slices the same snapshot
// instead of re-reading a huge page; the last window frees it.
// A form control's text is its live VALUE, never its (empty) textContent: a
// selector matching input / textarea / select / [contenteditable] /
// role=combobox|textbox|searchbox returns the value as `text` plus
// field:{tag, label, value} (fields:[…] for several matches). A read whose text
// is empty says so (empty:true) — Maps run 61581163 read "" from the Destination
// <input> and took it as "nothing contradicts me".
// `limit` N (with a selector): the first N matches only, one entry each in `items` (a form
// control as its value), plus `matches` = how many there are. No offset windows: an items
// read is cut at CHUNK_MAX characters in all (truncated:true).
export function extractText(selector, offset, maxLen, html, first = null) {
  // The most characters one call returns. A result goes back in ONE relay WebSocket frame
  // (escaped again at each hop); a ~15 MB page in one frame dropped the browser's relay
  // socket and the caller's MCP connection (winshore 11-10). Bigger text: read in windows.
  const CHUNK_MAX = 2_000_000;
  const start = offset == null ? 0 : offset;
  if (!Number.isInteger(start) || start < 0) return JSON.stringify({ error: `offset must be a whole number ≥ 0 (got ${JSON.stringify(offset)})` });
  if (maxLen != null && !(Number.isInteger(maxLen) && maxLen > 0)) return JSON.stringify({ error: `maxLen must be a whole number > 0 (got ${JSON.stringify(maxLen)})` });
  if (maxLen > CHUNK_MAX) return JSON.stringify({ error: `maxLen ${maxLen} is over the ${CHUNK_MAX}-character limit for one call; read in pieces: offset 0, then each result's \`next\`` });
  const limit = maxLen || CHUNK_MAX;
  // card / password fields read as "[masked card field]" / "[masked password]" (cardMask.js)
  const CM = globalThis.__fastlinkCardMask;
  if (!CM) return JSON.stringify({ error: 'fast_text: the card mask did not load in this page; nothing was read' });
  const cacheKey = JSON.stringify([location.href, selector, !!html]);
  const cache = globalThis.__fastlinkTextCache;
  if (start > 0 && cache && cache.key === cacheKey) return JSON.stringify(windowOf(cache.text, cache.meta));
  globalThis.__fastlinkTextCache = null;
  const EMPTY_HINT = 'the element has no text; if it is a form field its value is in value (shown here) — an empty read is not confirmation';
  const MAX_FIELDS = 50;
  const CONTROL_ROLE = /^(combobox|textbox|searchbox)$/;
  const isControl = (el) => {
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    const ce = el.getAttribute('contenteditable');
    if (ce != null && ce.toLowerCase() !== 'false') return true;
    return CONTROL_ROLE.test(String(el.getAttribute('role') || '').trim().toLowerCase());
  };
  const readValue = (el) => {
    const tag = el.tagName;
    if (tag === 'SELECT') {
      const opts = Array.from(el.selectedOptions || []);
      const shown = opts.map(o => String(o.text || '').trim()).join(', ');
      if (CM.fieldKind(el)) return { value: CM.maskValue(el, shown), masked: CM.fieldKind(el) };
      return { value: shown, optionValue: el.multiple ? opts.map(o => o.value) : el.value };
    }
    if (tag === 'INPUT' && /^(checkbox|radio)$/i.test(el.type || '')) return { value: el.value, checked: !!el.checked };
    if (CM.fieldKind(el)) return { value: CM.maskValue(el, String(el.value ?? '')), masked: CM.fieldKind(el) };
    if (tag === 'INPUT' || tag === 'TEXTAREA') return { value: String(el.value ?? '') };
    // a role=combobox/textbox wrapper holds its real control inside; else its shown text
    const inner = el.querySelector && el.querySelector('input, textarea, select');
    if (inner) return readValue(inner);
    return { value: String(el.getAttribute('aria-valuetext') ?? (el.innerText || el.textContent || '')) };
  };
  const labelOf = (el) => {
    const aria = String(el.getAttribute('aria-label') || '').trim();
    if (aria) return aria;
    const by = String(el.getAttribute('aria-labelledby') || '').trim();
    if (by) {
      const t = by.split(/\s+/).map(id => { const n = document.getElementById(id); return n ? (n.innerText || n.textContent || '') : ''; }).join(' ').trim();
      if (t) return t;
    }
    // a <label> that WRAPS its control: only the label's own text, never the control's (a
    // wrapped <select> would add every option — selenium web-form)
    const l = el.labels && el.labels[0];
    const own = (n) => (typeof n.contains === 'function' && n.contains(el))
      ? Array.from(n.childNodes || []).filter(c => c !== el && !(typeof c.contains === 'function' && c.contains(el))).map(c => c.textContent || '').join(' ')
      : (n.innerText || n.textContent || '');
    const lt = l ? String(own(l)).replace(/\s+/g, ' ').trim() : '';
    if (lt) return lt;
    return String(el.getAttribute('placeholder') || el.getAttribute('name') || el.id || '');
  };
  // outerHTML with a card/password field's value attribute (and a card textarea's text) masked
  const htmlOf = (el) => {
    if (!CM.holdsCardField(el)) return el.outerHTML || '';
    const copy = el.cloneNode(true);
    const SEL = 'input,select,textarea';
    const orig = [el, ...el.querySelectorAll(SEL)], dup = [copy, ...copy.querySelectorAll(SEL)];
    orig.forEach((o, i) => {
      if (!o.matches(SEL) || !CM.fieldKind(o) || !dup[i]) return;
      if (dup[i].hasAttribute('value')) dup[i].setAttribute('value', CM.maskValue(o, dup[i].getAttribute('value')));
      if (o.tagName === 'TEXTAREA' && dup[i].textContent) dup[i].textContent = CM.maskValue(o, dup[i].textContent);
      if (o.tagName === 'SELECT') for (const op of dup[i].querySelectorAll('option[selected]')) op.removeAttribute('selected');
    });
    return copy.outerHTML || '';
  };
  const fieldOf = (el) => ({ tag: el.tagName.toLowerCase(), label: labelOf(el), ...readValue(el) });

  const roots = selector ? Array.from(document.querySelectorAll(selector)) : [document.body];
  if (!roots.length) return JSON.stringify({ error: `selector "${selector}" not found` });
  if (first != null) {
    if (!selector) return JSON.stringify({ error: 'limit needs a selector: the first N elements it matches' });
    if (!(Number.isInteger(first) && first > 0 && first <= 1000)) return JSON.stringify({ error: `limit must be a whole number 1-1000 (got ${JSON.stringify(first)})` });
    const items = [];
    let total = 0, cut = false;
    for (const el of roots.slice(0, first)) {
      const t = String(html ? htmlOf(el) : isControl(el) ? readValue(el).value : (el.innerText || el.textContent || ''));
      if (total + t.length > CHUNK_MAX) { cut = true; break; }
      total += t.length;
      items.push(t);
    }
    return JSON.stringify({ truncated: cut, items, matches: roots.length, from: selector, kind: html ? 'outerHTML' : 'innerText' });
  }
  const controls = !html && selector ? roots.filter(isControl) : [];
  let raw, kind, extra = {};
  if (controls.length) {
    // every match in document order: a control as its value, anything else as its text
    const fields = controls.slice(0, MAX_FIELDS).map(fieldOf);
    const one = roots.length === 1;
    raw = one ? fields[0].value : roots.slice(0, MAX_FIELDS).map(el => {
      if (!isControl(el)) return String(el.innerText || el.textContent || '');
      const f = fields[controls.indexOf(el)];
      return f ? `${f.label}: ${f.value}` : '';
    }).join('\n');
    kind = 'value';
    extra = one ? { field: fields[0] } : { fields, ...(roots.length > MAX_FIELDS ? { more: roots.length - MAX_FIELDS } : {}) };
  } else {
    const root = roots[0];
    raw = html ? htmlOf(root) : (root.innerText || root.textContent || '');
    kind = html ? 'outerHTML' : 'innerText';
  }
  const text = String(raw);
  const meta = { kind, from: selector || 'body', ...(roots.length > 1 ? { matches: roots.length } : {}), ...extra };
  if (!text.trim()) return JSON.stringify({ truncated: false, empty: true, hint: EMPTY_HINT, text, offset: 0, length: text.length, ...meta });
  return JSON.stringify(windowOf(text, meta));

  // One window of `text`. `truncated` comes FIRST: true means more text follows, at `next`.
  function windowOf(full, m) {
    if (start > full.length) return { error: `offset ${start} is past the end of the text (length ${full.length})` };
    let end = Math.min(full.length, start + limit);
    // never split a surrogate pair across two windows
    if (end < full.length && end > start + 1) { const c = full.charCodeAt(end - 1); if (c >= 0xd800 && c <= 0xdbff) end--; }
    const more = end < full.length;
    globalThis.__fastlinkTextCache = more ? { key: cacheKey, text: full, meta: m } : null;
    const body = { text: full.slice(start, end), offset: start, length: full.length, ...m };
    if (!more) return { truncated: false, ...body };
    return {
      truncated: true,
      next: end,
      hint: `characters ${start}-${end} of ${full.length} — call fast_text again with offset:${end} (same selector) for the rest, or narrow the selector, before relying on this text`,
      ...body,
    };
  }
}
