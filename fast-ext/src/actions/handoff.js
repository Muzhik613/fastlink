// Human hand-off (fast_handoff, relay-driven). The relay's phone page shows a person ONLY the
// challenge region of one tab and turns their taps into real clicks there. Two actions:
//   handoff_frame {tabId, region?} → { dataUrl (jpeg of the region only), crop, found }
//   handoff_tap   {tabId, x, y}    → { clickedAt }
//   handoff_drag  {tabId, points}  → { dragged }   (hCaptcha's "drag the piece" puzzles)
// The crop is computed HERE, and the capture is clipped by Chrome, so pixels outside the
// challenge never leave the browser. Neither action is an MCP tool: only the relay's
// hand-off page calls them, for a tab an agent handed off.
import { cdp } from './input.js';
import { getInjectableTab } from '../util.js';
import { raiseWindow, bounded } from './tab.js';

// Challenge providers whose frames make up "the captcha" on a page: by frame src (third-party
// providers, and Akamai Bot Manager's same-origin /_sec/cp_challenge page), by the iframe's own
// id/name/title, or, for a same-origin frame, by its document (title, or a "not a robot" check).
// fb#46: vividseats.com's Akamai "I'm not a robot" frame is same-origin, so the src list alone
// never found it and the phone page waited forever.
export const CHALLENGE_SRC = /(^|\.)(google\.com|recaptcha\.net)\/recaptcha\/|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs\.com|funcaptcha\.com|\/_sec\/cp_challenge|captcha-delivery\.com|px-captcha/i;
export const CHALLENGE_NAME = /captcha|challenge|sec-cpt|not a robot|verify (that )?you('| a)re (a )?human|human verification/i;
const PAD = 6;

// Runs in the tab's top frame: visible challenge iframes (in viewport CSS px), grouped by the
// provider of the largest one, plus the viewport and scroll offset.
function readChallenge(srcRe, nameRe) {
  const re = new RegExp(srcRe, 'i'), nre = new RegExp(nameRe, 'i');
  const vw = innerWidth, vh = innerHeight;
  const isChallenge = (f, src) => {
    if (re.test(src)) return true;
    if (nre.test(`${f.id || ''} ${f.name || ''} ${f.title || ''} ${f.getAttribute('aria-label') || ''}`)) return true;
    let d = null;
    try { d = f.contentDocument; } catch { d = null; }   // cross-origin: null or throws
    if (!d) return false;
    if (nre.test(d.title || '')) return true;
    for (const c of d.querySelectorAll('input[type=checkbox], [role=checkbox]')) {
      const lab = `${c.getAttribute('aria-label') || ''} ${c.id ? (d.querySelector(`label[for="${CSS.escape(c.id)}"]`)?.textContent || '') : ''} ${c.closest('label')?.textContent || ''} ${c.textContent || ''} ${c.parentElement?.textContent || ''}`;
      if (nre.test(lab.slice(0, 400))) return true;
    }
    return false;
  };
  const boxes = [];
  const frames = [...document.querySelectorAll('iframe')];   // … and those inside open shadow roots
  const shadows = (root) => { for (const el of root.querySelectorAll('*')) if (el.shadowRoot) { frames.push(...el.shadowRoot.querySelectorAll('iframe')); shadows(el.shadowRoot); } };
  shadows(document);
  for (const f of frames) {
    const src = f.src || '';
    if (f.checkVisibility && !f.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const r = f.getBoundingClientRect();
    if (r.width < 20 || r.height < 20 || r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue;
    if (!isChallenge(f, src)) continue;
    let host = ''; try { host = new URL(src, location.href).hostname; } catch {}
    boxes.push({ x: r.left, y: r.top, w: r.width, h: r.height, host });
  }
  return { boxes, vw, vh, sx: scrollX, sy: scrollY };
}

function unionCrop(boxes, vw, vh) {
  if (!boxes.length) return null;
  const main = boxes.reduce((a, b) => (b.w * b.h > a.w * a.h ? b : a));
  const mine = boxes.filter((b) => b.host === main.host);
  const x0 = Math.max(0, Math.min(...mine.map((b) => b.x)) - PAD), y0 = Math.max(0, Math.min(...mine.map((b) => b.y)) - PAD);
  const x1 = Math.min(vw, Math.max(...mine.map((b) => b.x + b.w)) + PAD), y1 = Math.min(vh, Math.max(...mine.map((b) => b.y + b.h)) + PAD);
  return { x: Math.round(x0), y: Math.round(y0), w: Math.round(x1 - x0), h: Math.round(y1 - y0) };
}

// The caller's region in viewport CSS px, clamped to the viewport; null when unusable.
// Numbers may arrive as numeric strings from some clients.
export function regionCrop(region, vw, vh) {
  if (!region || typeof region !== 'object') return null;
  const [rx, ry, rw, rh] = [region.x, region.y, region.w, region.h].map((n) => (typeof n === 'string' && n.trim() !== '' ? Number(n) : n));
  if (![rx, ry, rw, rh].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  const x0 = Math.max(0, rx), y0 = Math.max(0, ry), x1 = Math.min(vw, rx + rw), y1 = Math.min(vh, ry + rh);
  const c = { x: Math.round(x0), y: Math.round(y0), w: Math.round(x1 - x0), h: Math.round(y1 - y0) };
  return c.w >= 10 && c.h >= 10 ? c : null;
}

async function handoffFrame({ tabId, region, quality, front }) {
  const got = await getInjectableTab(tabId);
  if (got.error) return got;
  const id = got.tab.id;
  if (front) await bringToFront(got.tab);
  const [{ result: page }] = await chrome.scripting.executeScript({
    target: { tabId: id, frameIds: [0] }, func: readChallenge, args: [CHALLENGE_SRC.source, CHALLENGE_NAME.source],
  });
  // An explicit region always wins (the agent saw the check where detection did not);
  // detection is the fallback only when the region is unusable (off-screen, not numbers).
  const asked = regionCrop(region, page.vw, page.vh);
  const byRegion = !!asked;
  const crop = asked || unionCrop(page.boxes, page.vw, page.vh);
  const found = byRegion || page.boxes.length > 0;
  if (!crop || crop.w < 10 || crop.h < 10) return { tabId: id, found: false, crop: null };
  // Clip in page coordinates (viewport + scroll); Chrome renders only that rectangle. The clip is
  // in zoomed pixels: at a browser zoom other than 100% a CSS-px clip showed the wrong part of the
  // page (taps, in CSS px, still landed right).
  const z = (await bounded(chrome.tabs.getZoom(id))) || 1;
  const res = await cdp(id, 'Page.captureScreenshot', {
    format: 'jpeg', quality: typeof quality === 'number' ? quality : 70, captureBeyondViewport: false,
    clip: { x: (crop.x + page.sx) * z, y: (crop.y + page.sy) * z, width: crop.w * z, height: crop.h * z, scale: 1 },
  });
  if (!res?.data) return { error: 'the browser returned no picture of the challenge' };
  return { tabId: id, found, ...(byRegion ? { byRegion: true } : {}), detected: page.boxes.length > 0, crop, dataUrl: `data:image/jpeg;base64,${res.data}` };   // dataUrl: card masking skips it
}

// The handed-off tab is in front while the person works on it (HO-261220-152002-fc2h, mac-2: the
// eBay tab was in the background and the person's taps never ticked hCaptcha's checkbox). Chrome
// holds every input event to a hidden tab until it times out (~5 s for one tap here), and a
// hidden page's own timers and animation frames are throttled, which the challenge widget runs on.
// So: on the first frame and before each tap/drag, the tab is made the active one in its window
// and, while its page is still hidden (a minimized or covered window), the window is raised.
// Frames in between do not touch focus, so the person at the computer can still look elsewhere.
async function pageHidden(tabId) {
  const r = await bounded(chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: () => document.visibilityState === 'hidden' }));
  return r?.[0]?.result === true;
}
export async function bringToFront(tab) {
  if (!tab.active) await bounded(chrome.tabs.update(tab.id, { active: true }));
  if (!(await pageHidden(tab.id))) return false;
  await raiseWindow(tab.windowId);
  for (let i = 0; i < 10 && (await pageHidden(tab.id)); i++) await new Promise((r) => setTimeout(r, 100));
  return true;
}

async function frontTab(tabId) {
  const got = await getInjectableTab(tabId);
  if (got.error) return got;
  await bringToFront(got.tab);
  return { id: got.tab.id };
}

// A plain trusted click (CDP), without fast_click_xy's focus probe across every frame,
// which takes seconds on challenge pages.
async function handoffTap({ tabId, x, y }) {
  if (![x, y].every((n) => typeof n === 'number' && Number.isFinite(n))) return { error: 'x and y must be numbers' };
  const t = await frontTab(tabId);
  if (t.error) return t;
  const { id } = t;
  await cdp(id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
  await cdp(id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await cdp(id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  return { tabId: id, clickedAt: { x, y } };
}

// The person's drag on the phone, replayed as a trusted press, moves and release along the same
// path (viewport CSS px). Long gaps are filled in so the page sees a smooth move.
const STEP_PX = 8, STEP_MS = 16, MAX_POINTS = 200;
async function handoffDrag({ tabId, points }) {
  if (!Array.isArray(points) || points.length < 2 || points.length > MAX_POINTS
    || !points.every((p) => p && [p.x, p.y].every((n) => typeof n === 'number' && Number.isFinite(n)))) {
    return { error: `points must be 2-${MAX_POINTS} {x, y} numbers` };
  }
  const t = await frontTab(tabId);
  if (t.error) return t;
  const { id } = t;
  const path = [points[0]];
  for (const p of points.slice(1)) {
    const a = path[path.length - 1], n = Math.min(40, Math.ceil(Math.hypot(p.x - a.x, p.y - a.y) / STEP_PX));
    for (let i = 1; i <= n; i++) path.push({ x: a.x + ((p.x - a.x) * i) / n, y: a.y + ((p.y - a.y) * i) / n });
  }
  const pt = (p) => ({ x: Math.round(p.x), y: Math.round(p.y) });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const first = pt(path[0]), last = pt(path[path.length - 1]);
  await cdp(id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...first, button: 'none', buttons: 0 });
  await cdp(id, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...first, button: 'left', buttons: 1, clickCount: 1 });
  try {
    for (const p of path.slice(1)) {
      await sleep(STEP_MS);
      await cdp(id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...pt(p), button: 'left', buttons: 1 });
    }
    await sleep(STEP_MS);
  } finally {
    // never leave the button held down in the person's tab
    await cdp(id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...last, button: 'left', buttons: 0, clickCount: 1 });
  }
  return { tabId: id, dragged: { from: first, to: last, steps: path.length } };
}

export const handoffActions = { handoff_frame: handoffFrame, handoff_tap: handoffTap, handoff_drag: handoffDrag };
