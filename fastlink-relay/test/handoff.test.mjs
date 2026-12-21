// Human hand-off: fast_handoff makes a one-device, expiring link; the phone page sees only the
// challenge crop; taps and drags map into that crop on the bound tab; Done ends the link.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeSocket, makeRelay, mcpCall, reply, tick } from './helpers.mjs';
import { handleHandoffRoute } from '../src/handoff.js';

const JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
const CROP = { x: 10, y: 20, w: 100, h: 50 };

function fakeKV() {
  const m = new Map();
  return { m, async get(k) { return m.get(k) ?? null; }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}

// A browser that answers every call: handoff_frame/handoff_tap/fast_list, or `override(call)`.
function autoAnswer(r, ws, override = () => null) {
  const seen = new Set();
  const calls = [];
  let on = true;
  (async () => {
    while (on) {
      for (const c of ws.sent.filter((m) => m.type === 'call' && !seen.has(m.id))) {
        seen.add(c.id); calls.push(c);
        const o = override(c);
        const body = o || (c.action === 'handoff_frame' ? { result: { tabId: 7, found: true, crop: CROP, dataUrl: JPEG }, tabId: 7, origin: 'https://demo.test' }
          : c.action === 'handoff_tap' ? { result: { tabId: 7, clickedAt: { x: c.args.x, y: c.args.y } }, tabId: 7, origin: 'https://demo.test' }
          : c.action === 'handoff_drag' ? { result: { tabId: 7, dragged: {} }, tabId: 7, origin: 'https://demo.test' }
          : c.action === 'fast_list' ? { result: [{ id: 7, url: 'https://demo.test/page', active: true, targetTab: true }] }
          : { error: 'unexpected ' + c.action });
        await reply(r, ws, c.id, body);
      }
      await tick();
    }
  })();
  return { calls, stop() { on = false; } };
}

async function setup(override) {
  const ws = fakeSocket('tokB', Date.now(), '0.4.16');
  const kv = fakeKV();
  const { r, storage } = await makeRelay({ devices: [{ name: 'b', token: 'tokB' }], sockets: [ws], env: { OAUTH_KV: kv, RELAY_BASE: 'https://relay.test' } });
  const env = { OAUTH_KV: kv, USER_RELAY: { idFromName: (n) => n, get: () => ({ fetch: (req) => r.fetch(req) }) } };
  const bot = autoAnswer(r, ws, override);
  return { r, ws, kv, env, storage, bot };
}
const phone = (env, url, op = '', { method = 'GET', body, cookie } = {}) =>
  handleHandoffRoute(new Request(url + (op ? '/' + op : ''), { method, headers: cookie ? { cookie } : {}, body }), env);

test('fast_handoff returns a link; the first device to poll owns it; it sees only the crop; taps map into it; Done ends it', async () => {
  const { r, env, kv, bot } = await setup();
  const { data } = await mcpCall(r, 'fast_handoff', { browser: 'b', tabId: 7, minutes: 99 });
  assert.match(data.url, /^https:\/\/relay\.test\/h\/[A-Za-z0-9_-]{43}$/);
  assert.equal(data.tabId, 7);
  assert.equal(data.found, true);
  assert.equal(bot.calls.find((c) => c.action === 'handoff_frame').args.front, true, 'the first frame brings the tab to the front');
  assert.ok(Date.parse(data.expiresAt) - Date.now() <= 30 * 60000 + 1000, 'capped at 30 minutes');
  assert.ok(![...kv.m.keys()].some((k) => k.includes(data.url.split('/h/')[1])), 'the token itself is never stored');

  const pg = await phone(env, data.url);
  assert.equal(pg.status, 200);
  assert.match(pg.headers.get('content-security-policy'), /frame-ancestors 'none'/);

  const s1 = await phone(env, data.url, 'state');
  const cookie = s1.headers.get('set-cookie').split(';')[0];
  const st = await s1.json();
  assert.equal(st.status, 'pending'); assert.equal(st.live, true); assert.equal(st.seq, 1);

  const other = await phone(env, data.url, 'state');
  assert.equal(other.status, 403, 'a second device is refused');
  assert.equal((await other.json()).status, 'elsewhere');

  const fr = await phone(env, data.url, 'frame', { cookie });
  assert.equal(fr.headers.get('content-type'), 'image/jpeg');

  const tap = await phone(env, data.url, 'tap', { method: 'POST', cookie, body: JSON.stringify({ fx: 0.5, fy: 0.5, seq: 1 }) });
  assert.deepEqual(await tap.json(), { ok: true });
  const t = bot.calls.find((c) => c.action === 'handoff_tap');
  assert.deepEqual([t.args.tabId, t.args.x, t.args.y, t.args.expectOrigin], [7, 60, 45, 'https://demo.test']);

  const out = await phone(env, data.url, 'tap', { method: 'POST', cookie, body: JSON.stringify({ fx: 1.4, fy: 0.5, seq: 1 }) });
  assert.equal(out.status, 400, 'a tap outside the crop is refused');

  // a drag (hCaptcha's "drag the piece" puzzle): its whole path maps into the crop
  const drag = await phone(env, data.url, 'drag', { method: 'POST', cookie, body: JSON.stringify({ path: [[0, 0], [0.5, 0.5], [1, 1]], seq: 1 }) });
  assert.deepEqual(await drag.json(), { ok: true });
  const d = bot.calls.find((c) => c.action === 'handoff_drag');
  assert.deepEqual([d.args.tabId, d.args.points, d.args.expectOrigin], [7, [{ x: 10, y: 20 }, { x: 60, y: 45 }, { x: 110, y: 70 }], 'https://demo.test']);
  const dOut = await phone(env, data.url, 'drag', { method: 'POST', cookie, body: JSON.stringify({ path: [[0.2, 0.2], [0.5, 1.2]], seq: 1 }) });
  assert.equal(dOut.status, 400, 'a drag that leaves the crop is refused');
  const dOne = await phone(env, data.url, 'drag', { method: 'POST', cookie, body: JSON.stringify({ path: [[0.2, 0.2]], seq: 1 }) });
  assert.equal(dOne.status, 400, 'a drag needs a path');
  const dStale = await phone(env, data.url, 'drag', { method: 'POST', cookie, body: JSON.stringify({ path: [[0.2, 0.2], [0.3, 0.3]], seq: 99 }) });
  assert.equal(dStale.status, 409, 'a drag on a picture the relay no longer knows is stale');
  assert.equal(bot.calls.filter((c) => c.action === 'handoff_drag').length, 1, 'refused drags never reach the browser');

  const w1 = (await mcpCall(r, 'fast_handoff_wait', { handoffId: data.handoffId, waitSec: 0 })).data;
  assert.deepEqual([w1.status, w1.taps], ['pending', 2]);

  const done = await phone(env, data.url, 'done', { method: 'POST', cookie, body: '{}' });
  assert.equal((await done.json()).status, 'done');
  assert.equal((await mcpCall(r, 'fast_handoff_wait', { handoffId: data.handoffId, waitSec: 5 })).data.status, 'done');
  assert.equal((await phone(env, data.url)).status, 404, 'an ended link is gone');
  bot.stop();
});

test('an expired hand-off reports expired and its link stops working', async () => {
  const { r, env, storage, bot } = await setup();
  const { data } = await mcpCall(r, 'fast_handoff', { browser: 'b', tabId: 7, minutes: 1 });
  const k = 'handoff:' + data.handoffId;
  storage.m.set(k, { ...storage.m.get(k), exp: Date.now() - 1 });
  assert.equal((await mcpCall(r, 'fast_handoff_wait', { handoffId: data.handoffId, waitSec: 0 })).data.status, 'expired');
  assert.equal((await phone(env, data.url)).status, 404);
  bot.stop();
});

// HO-261221-135910-zqvg: a 10-min link opened 9 min after it was made died 48 s later, one tap in.
test('opening a link and each tap give the person more time, never past 30 min from creation; the cookie is Lax', async () => {
  const { r, env, storage, bot } = await setup();
  const { data } = await mcpCall(r, 'fast_handoff', { browser: 'b', tabId: 7, minutes: 10 });
  const k = 'handoff:' + data.handoffId;
  const rec0 = storage.m.get(k);
  // made 9 min ago, 1 min left
  storage.m.set(k, { ...rec0, created: Date.now() - 9 * 60000, exp: Date.now() + 60000 });
  const s1 = await phone(env, data.url, 'state');
  const sc = s1.headers.get('set-cookie');
  assert.match(sc, /SameSite=Lax/);
  const cookie = sc.split(';')[0];
  const st = await s1.json();
  assert.ok(st.left >= 9 * 60 && st.left <= 10 * 60, 'opening gives 10 min: ' + st.left);
  // 28 min after creation, 1 min left: a tap gives 5 min, but only up to the 30-min cap
  storage.m.set(k, { ...storage.m.get(k), created: Date.now() - 28 * 60000, exp: Date.now() + 60000 });
  await phone(env, data.url, 'state', { cookie });
  assert.deepEqual(await (await phone(env, data.url, 'tap', { method: 'POST', cookie, body: JSON.stringify({ fx: 0.5, fy: 0.5, seq: 1 }) })).json(), { ok: true });
  const left = storage.m.get(k).exp - Date.now();
  assert.ok(left > 110000 && left <= 120000, 'capped at 30 min from creation: ' + left);
  const w = (await mcpCall(r, 'fast_handoff_wait', { handoffId: data.handoffId, waitSec: 0 })).data;
  assert.equal(w.expiresAt, new Date(storage.m.get(k).exp).toISOString(), 'the agent sees the new end');
  // a second device is refused, and that is logged once
  assert.equal((await phone(env, data.url, 'state')).status, 403);
  assert.equal((await phone(env, data.url, 'state')).status, 403);
  assert.equal(storage.m.get(k).refused, 1);
  bot.stop();
});

test('a browser without hand-off support gets a clear update message and no link', async () => {
  const { r, bot } = await setup((c) => (c.action === 'handoff_frame' ? { error: 'Unknown action: handoff_frame' } : null));
  const { data } = await mcpCall(r, 'fast_handoff', { browser: 'b', tabId: 7 });
  assert.match(data.error, /needs 0\.4\.16/);
  assert.equal(data.url, undefined);
  bot.stop();
});

test('a bad or unknown token is a plain 404', async () => {
  const { env, bot } = await setup();
  for (const u of ['https://relay.test/h/short', 'https://relay.test/h/' + 'A'.repeat(43), 'https://relay.test/h/' + 'A'.repeat(43) + '/state']) {
    assert.equal((await phone(env, u)).status, 404, u);
  }
  bot.stop();
});

test('a snapshot that shows a captcha frame tells the agent to hand it off; a plain one does not', async () => {
  const frames = [{ frame: 'https://www.google.com', title: 'reCAPTCHA', box: CROP }];
  const { r, bot } = await setup((c) => (c.action === 'fast_snapshot' ? { result: { url: 'https://demo.test/', frames: c.args.tabId === 7 ? frames : [], items: [] }, tabId: c.args.tabId, origin: 'https://demo.test' } : null));
  assert.match((await mcpCall(r, 'fast_snapshot', { browser: 'b', tabId: 7 })).data.captcha, /fast_handoff/);
  assert.equal((await mcpCall(r, 'fast_snapshot', { browser: 'b', tabId: 8 })).data.captcha, undefined);
  bot.stop();
});

test('fast_update goes straight to the browser (no tab, no consent probe) and returns its answer', async () => {
  const { r, ws, bot } = await setup((c) => (c.action === 'fast_update' ? { result: { version: '0.4.17', installType: 'development', reloading: true } } : null));
  const { data } = await mcpCall(r, 'fast_update', { browser: 'b' });
  assert.equal(data.reloading, true);
  assert.deepEqual(bot.calls.map((c) => c.action), ['fast_update'], 'nothing else was sent');
  bot.stop();
});

test('fast_handoff_cancel ends the link at once; wait reports cancelled', async () => {
  const { r, env, bot } = await setup();
  const { data } = await mcpCall(r, 'fast_handoff', { browser: 'b', tabId: 7 });
  assert.equal((await mcpCall(r, 'fast_handoff_cancel', { handoffId: data.handoffId })).data.status, 'cancelled');
  assert.equal((await mcpCall(r, 'fast_handoff_wait', { handoffId: data.handoffId, waitSec: 0 })).data.status, 'cancelled');
  assert.equal((await phone(env, data.url)).status, 404);
  bot.stop();
});

test('fb#46: an explicit region is shown and reported found even when the browser detects nothing; string numbers work', async () => {
  // An older extension: the region crop comes back, but found:false (its detection missed a same-origin frame).
  const { r, bot } = await setup((c) => (c.action === 'handoff_frame'
    ? { result: { tabId: 7, found: false, crop: { x: 362, y: 294, w: 700, h: 265 }, dataUrl: JPEG }, tabId: 7, origin: 'https://demo.test' } : null));
  const { data } = await mcpCall(r, 'fast_handoff', { browser: 'b', tabId: 7, region: { x: '362', y: 294, w: 700, h: '265' } });
  assert.equal(data.found, true);
  assert.equal(data.region, 'shown');
  assert.doesNotMatch(data.hint, /No captcha frame/);
  const f = bot.calls.find((c) => c.action === 'handoff_frame');
  assert.deepEqual(f.args.region, { x: 362, y: 294, w: 700, h: 265 }, 'the browser gets numbers');
  bot.stop();
});

test('fb#46: a region that is not numbers is dropped, detection is used, and the result says so', async () => {
  const { r, bot } = await setup();
  const { data } = await mcpCall(r, 'fast_handoff', { browser: 'b', tabId: 7, region: { x: 'left', y: 1, w: 2, h: 3 } });
  assert.equal(data.found, true);
  assert.match(data.region, /unusable/);
  assert.equal(bot.calls.find((c) => c.action === 'handoff_frame').args.region, undefined);
  bot.stop();
});
