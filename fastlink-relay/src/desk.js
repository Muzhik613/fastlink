// src/desk.js — Frondesk desk pairing (contract: docs/DESK-PAIRING.md).
//
// The kit mints a token signed with RELAY_PAIR_SECRET:
//   t = b64u(JSON{deskId, exp, nonce, name?}) + "." + b64u(HMAC-SHA256(secret, first segment))
// The DESK is the relay account: users.user_id = 'desk:<deskId>'. Routes:
//   POST /pair/desk/claim {t}              — the extension: → {deviceToken, userId, wssUrl, name}
//   GET  /pair/desk?t=<token>              — page whose button hands t to FastLink (no consume)
//   GET  /pair/desk/<nonce>/agent?k=&name= — the engine: 202 pending → 200 {agentToken} once → 410
//        k = b64u(HMAC-SHA256(secret, 'agent:' + nonce)): the nonce alone (seen by the browser, the
//        page URL and the box policy file) never mints an agent token; only the kit can make k.
//   GET  /svc/desk/<deskId>/browsers       — the kit (Bearer RELAY_KIT_SECRET): {browsers:[…]}
// Single use: a claim inserts its nonce (migration 0014); a second claim of it conflicts (409).

import * as db from './db.js';
import {
  agentLabel, allowedExtIds, b64urlDecodeStr, b64urlToBytes, corsPreflight, escapeHtml, htmlPage,
  ipRateLimit, jsonResponse, randomToken, revokeDeviceAndClose, timingSafeEqual, userToolCaller, wssBase,
} from './auth.js';

const TOKEN_MAX_LEN = 2048;
const TOKEN_TTL_MAX_SEC = 600;          // exp is at most now + 600 …
const CLOCK_SKEW_SEC = 30;              // … give or take the kit's clock
const AGENT_WINDOW_MS = 15 * 60_000;    // the agent token is collectable for 15 min after the claim
const DEFAULT_NAME = 'assistant';
const RL_WINDOW_SEC = 3600;
const CLAIM_IP_LIMIT = 30;              // /pair/desk/claim per IP / hour
const AGENT_IP_LIMIT = 600;             // the engine polls the agent route every few seconds

const DESK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{22,128}$/;
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;   // the device-name rule (db.sanitizeDeviceName), exactly
// Names createDevice would not store as given: reserved words, and the always-numbered base.
const NAME_REFUSED = new Set([...db.RESERVED_DEVICE_NAMES, 'browser']);

const AGENT_PATH_RE = /^\/pair\/desk\/([^/]+)\/agent$/;
const SVC_PATH_RE = /^\/svc\/desk\/([^/]+)\/browsers$/;

export async function handleDeskRoute(request, env) {
  const path = new URL(request.url).pathname;
  if (path === '/pair/desk') return handleDeskPage(request, env);
  if (path === '/pair/desk/claim') return handleDeskClaim(request, env);
  let m = path.match(AGENT_PATH_RE);
  if (m) return handleDeskAgent(request, env, m[1]);
  m = path.match(SVC_PATH_RE);
  if (m) return handleDeskBrowsers(request, env, m[1]);
  return new Response('not found', { status: 404 });
}

// ---------------------------------------------------------------------------
// Token verification. Returns { payload:{deskId, exp, nonce, name} } or { status, error }.
// ---------------------------------------------------------------------------
async function hmacVerify(secret, sigBytes, data) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  // subtle.verify compares in constant time.
  return crypto.subtle.verify('HMAC', key, sigBytes, new TextEncoder().encode(data));
}

export async function verifyDeskToken(secret, t) {
  const bad = (status, error) => ({ status, error });
  if (typeof t !== 'string' || t.length > TOKEN_MAX_LEN || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(t)) return bad(400, 'malformed_token');
  const [body, sig] = t.split('.');
  let sigBytes;
  try { sigBytes = b64urlToBytes(sig); } catch { return bad(400, 'malformed_token'); }
  if (!(await hmacVerify(secret, sigBytes, body))) return bad(401, 'bad_signature');

  let p;
  try { p = JSON.parse(b64urlDecodeStr(body)); } catch { return bad(400, 'malformed_token'); }
  if (!p || typeof p !== 'object') return bad(400, 'malformed_token');
  const name = p.name == null ? DEFAULT_NAME : p.name;
  if (typeof p.deskId !== 'string' || !DESK_ID_RE.test(p.deskId)) return bad(400, 'bad_desk_id');
  if (typeof p.nonce !== 'string' || !NONCE_RE.test(p.nonce)) return bad(400, 'bad_nonce');
  if (typeof name !== 'string' || !NAME_RE.test(name) || NAME_REFUSED.has(name)) return bad(400, 'bad_name');
  if (!Number.isInteger(p.exp)) return bad(400, 'bad_exp');
  const nowSec = Date.now() / 1000;
  if (p.exp > nowSec + TOKEN_TTL_MAX_SEC + CLOCK_SKEW_SEC) return bad(400, 'exp_too_far');
  if (p.exp + CLOCK_SKEW_SEC < nowSec) return bad(410, 'expired');
  return { payload: { deskId: p.deskId, exp: p.exp, nonce: p.nonce, name } };
}

const deskUserId = (deskId) => `desk:${deskId}`;

// Answers for server-side callers (engine, kit): not CORS-open, never cached.
const serviceJson = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra },
});

// ---------------------------------------------------------------------------
// POST /pair/desk/claim {t} — the extension (CORS-open like /pair/claim).
// ---------------------------------------------------------------------------
async function handleDeskClaim(request, env) {
  if (request.method === 'OPTIONS') return corsPreflight();
  if (request.method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
  if (!env.RELAY_PAIR_SECRET) return jsonResponse({ error: 'not_configured' }, 503);

  const rl = await ipRateLimit(env, request, 'deskclaim', CLAIM_IP_LIMIT, RL_WINDOW_SEC);
  if (!rl.allowed) return jsonResponse({ error: 'rate_limited', retryAfter: rl.retryAfterSec }, 429);

  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
  const v = await verifyDeskToken(env.RELAY_PAIR_SECRET, body && body.t);
  if (v.error) return jsonResponse({ error: v.error }, v.status);
  const { deskId, nonce, name } = v.payload;

  if (!(await db.recordDeskClaim(env.DB, nonce, deskId, name))) return jsonResponse({ error: 'used' }, 409);

  const userId = deskUserId(deskId);
  await db.upsertUser(env.DB, userId, {});
  // One browser per name: a reinstalled box takes its name back.
  const old = await db.activeDeviceByName(env.DB, userId, name);
  if (old) {
    await revokeDeviceAndClose(env, old);
    await db.logAudit(env.DB, userId, 'device_replace', { name, tokenSuffix: String(old).slice(-4) });
  }
  const deviceToken = randomToken();
  const stored = await db.createDevice(env.DB, userId, deviceToken, name);
  await db.logAudit(env.DB, userId, 'desk_claim', { name: stored });

  return jsonResponse({ deviceToken, userId, wssUrl: wssBase(env) + '/ext', name: stored });
}

// ---------------------------------------------------------------------------
// GET /pair/desk?t= — a person, in the Chrome that has FastLink. Checks the token (does
// not consume it); the button sends it to FastLink over externally_connectable.
// ---------------------------------------------------------------------------
const PAGE_HEADERS = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
const PAGE_ERRORS = {
  400: 'This pairing link is not valid.',
  401: 'This pairing link is not valid.',
  409: 'This pairing link was already used. Start pairing again from Frondesk for a new one.',
  410: 'This pairing link has expired. Start pairing again from Frondesk for a new one.',
};

async function handleDeskPage(request, env) {
  if (request.method !== 'GET') return new Response('method not allowed', { status: 405 });
  if (!env.RELAY_PAIR_SECRET) return htmlPage('Connect FastLink', '<p>Desk pairing is not configured on this relay.</p>', 503, PAGE_HEADERS);

  const t = new URL(request.url).searchParams.get('t');
  const v = await verifyDeskToken(env.RELAY_PAIR_SECRET, t);
  let status = v.error ? v.status : 0;
  if (!status && (await db.getDeskClaim(env.DB, v.payload.nonce))) status = 409;
  if (status) return htmlPage('Connect FastLink', `<p>${escapeHtml(PAGE_ERRORS[status])}</p>`, status, PAGE_HEADERS);

  // JSON inside <script>: escape '<' so no value can close the script element.
  const js = (x) => JSON.stringify(x).replace(/</g, '\\u003c');
  const ids = await allowedExtIds(env);
  return htmlPage(
    'Connect FastLink',
    `<p>Connect this Chrome to your Frondesk assistant as <b>${escapeHtml(v.payload.name)}</b>.</p>
     <p><button type="button" class="primary" id="go">Connect this browser</button></p>
     <p id="msg" role="status"></p>
     <script>
       (function(){
         var T = ${js(t)}, IDS = ${js(ids)};
         var btn = document.getElementById('go'), msg = document.getElementById('msg');
         function say(s){ msg.textContent = s; }
         btn.addEventListener('click', function(){
           btn.disabled = true; say('Connecting…');
           var rt = window.chrome && window.chrome.runtime;
           var i = 0, firstError = null;
           function done(){
             if (firstError) { say('FastLink could not connect: ' + firstError); btn.disabled = false; }
             else say("FastLink isn't installed in this Chrome yet. Install it, then open this link again.");
           }
           function next(){
             if (!rt || !rt.sendMessage || i >= IDS.length) return done();
             var id = IDS[i++];
             try {
               rt.sendMessage(id, { type: 'fastlink:desk-pair', t: T }, function(r){
                 if (rt.lastError || !r) return next();
                 if (r.ok) { say('Connected as ' + r.name + '. You can close this tab.'); return; }
                 if (!firstError) firstError = String(r.error || 'unknown error');
                 next();
               });
             } catch (e) { next(); }
           }
           next();
         });
       })();
     </script>`,
    200,
    PAGE_HEADERS
  );
}

// ---------------------------------------------------------------------------
// GET /pair/desk/<nonce>/agent?k=<proof>&name=<machine> — the engine / box brain.
// k is checked before anything about the nonce is looked up. A nonce the relay hasn't seen
// is "not claimed yet" (202): the relay only learns a nonce when the browser claims it.
// ---------------------------------------------------------------------------
async function handleDeskAgent(request, env, nonce) {
  if (!NONCE_RE.test(nonce)) return serviceJson({ error: 'not_found' }, 404);
  if (request.method !== 'GET') return serviceJson({ error: 'method_not_allowed' }, 405);
  if (!env.RELAY_PAIR_SECRET) return serviceJson({ error: 'not_configured' }, 503);

  const rl = await ipRateLimit(env, request, 'deskagent', AGENT_IP_LIMIT, RL_WINDOW_SEC);
  if (!rl.allowed) return serviceJson({ error: 'rate_limited', retryAfter: rl.retryAfterSec }, 429);

  const params = new URL(request.url).searchParams;
  const k = params.get('k') || '';
  let proof = null;
  if (/^[A-Za-z0-9_-]{43}$/.test(k)) { try { proof = b64urlToBytes(k); } catch { proof = null; } }
  if (!proof || !(await hmacVerify(env.RELAY_PAIR_SECRET, proof, 'agent:' + nonce))) return serviceJson({ error: 'bad_proof' }, 401);

  const claim = await db.getDeskClaim(env.DB, nonce);
  if (!claim) return serviceJson({ pending: true }, 202);
  if (!(await db.collectDeskAgent(env.DB, nonce, AGENT_WINDOW_MS))) return serviceJson({ error: 'gone' }, 410);

  const userId = deskUserId(claim.deskId);
  const label = agentLabel(params.get('name'));
  const agentToken = 'fla_' + randomToken();
  await db.createAgent(env.DB, userId, agentToken, label);
  await db.logAudit(env.DB, userId, 'agent_pair', { label, desk: true });
  return serviceJson({ agentToken });
}

// ---------------------------------------------------------------------------
// GET /svc/desk/<deskId>/browsers — the kit, Bearer RELAY_KIT_SECRET (unset → 404).
// Live state comes from the desk's DO (fast_status); the devices table answers when the
// DO can't.
// ---------------------------------------------------------------------------
async function handleDeskBrowsers(request, env, deskId) {
  const secret = env.RELAY_KIT_SECRET;
  if (!secret) return new Response('not found', { status: 404 });
  if (request.method !== 'GET') return serviceJson({ error: 'method_not_allowed' }, 405);
  const auth = request.headers.get('Authorization') || '';
  if (!timingSafeEqual(auth.startsWith('Bearer ') ? auth.slice(7) : '', secret)) {
    return serviceJson({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
  }
  if (!DESK_ID_RE.test(deskId)) return serviceJson({ error: 'unknown_desk' }, 404);
  const userId = deskUserId(deskId);
  if (!(await db.userExists(env.DB, userId))) return serviceJson({ error: 'unknown_desk' }, 404);

  let browsers = null;
  try {
    const st = await userToolCaller(env, request, userId, 'kit', 'FastLink kit')('fast_status', {});
    if (Array.isArray(st.browsers)) {
      browsers = st.browsers.map((b) => ({ name: b.name, connected: !!b.connected, lastSeen: b.lastSeen ?? null, version: b.version ?? null }));
    }
  } catch { /* DO unreachable: the devices table below */ }
  if (!browsers) {
    browsers = (await db.getUserDevices(env.DB, userId)).map((d) => ({ name: d.name, connected: false, lastSeen: d.lastSeen ?? null, version: null }));
  }
  return serviceJson({ browsers });
}
