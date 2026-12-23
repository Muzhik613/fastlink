// secretBox.js — opens the secrets a FastLink helper encrypts to THIS browser (fast_fill {secretRef};
// helper side: fast-dxt/server/secrets.js; docs/SECRET-FILL.md). The relay only forwards ciphertext.
//
// Key: one ECDH P-256 pair per browser, made on first use; the private key is non-extractable and lives in
// IndexedDB. fast_secret_key answers {key, challenges}: each challenge opens ONE secret within
// CHALLENGE_MS, so a recorded call cannot be replayed.
//
// It also remembers the secrets filled this Chrome session (chrome.storage.session: memory only, service
// worker only), so redactSecrets can mask an exact copy in anything that leaves the browser (a captured login
// request, a page that prints the password back, fast_evaluate reading the field).

const WIRE = 'fastlink-secret-v1';
const te = new TextEncoder(), td = new TextDecoder();
export const CHALLENGE_MS = 5 * 60_000;
const MAX_CHALLENGES = 20;
const CHALLENGES_KEY = 'fastlink.secretChallenges', FILLED_KEY = 'fastlink.filledSecrets';
export const SECRET_MASK = '[masked secret]';

const b64u = (buf) => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64u = (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('fastlink-secret-box', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('keys');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction('keys', mode), rq = fn(tx.objectStore('keys'));
      tx.oncomplete = () => { db.close(); resolve(rq.result); };
      tx.onabort = tx.onerror = () => { db.close(); reject(tx.error); };
    };
  });
}
const makePair = () => crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
const storedPair = {
  get: () => idb('readonly', (s) => s.get('box')),
  put: (pair) => idb('readwrite', (s) => s.put(pair, 'box')),
};

// `store`: chrome.storage.session; `pairs`: where the key pair lives (tests pass memory stand-ins).
export function createSecretBox({ store = globalThis.chrome?.storage?.session, pairs = storedPair, now = Date.now } = {}) {
  let pairP = null, chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
  const pair = () => (pairP ??= (async () => {
    let kp = await pairs.get();
    if (!kp) { kp = await makePair(); await pairs.put(kp); }
    return { privateKey: kp.privateKey, key: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)) };
  })().catch((e) => { pairP = null; throw e; }));

  // fast_secret_key {count}
  async function issue({ count = 1 } = {}) {
    const n = Math.floor(Number(count));
    if (!(n >= 1 && n <= MAX_CHALLENGES)) return { error: `at most ${MAX_CHALLENGES} secrets per call` };
    const { key } = await pair();
    const challenges = Array.from({ length: n }, () => b64u(crypto.getRandomValues(new Uint8Array(16))));
    await serial(async () => {
      const all = (await store.get(CHALLENGES_KEY))[CHALLENGES_KEY] || {};
      for (const [c, exp] of Object.entries(all)) if (exp < now()) delete all[c];
      for (const c of challenges) all[c] = now() + CHALLENGE_MS;
      await store.set({ [CHALLENGES_KEY]: all });
    });
    return { key, challenges };
  }
  const spend = (c) => serial(async () => {
    const all = (await store.get(CHALLENGES_KEY))[CHALLENGES_KEY] || {};
    const ok = typeof c === 'string' && Object.hasOwn(all, c) && all[c] >= now();
    if (Object.hasOwn(all, String(c))) { delete all[c]; await store.set({ [CHALLENGES_KEY]: all }); }
    return ok;
  });

  // → { value, kind, origins }. Throws a plain Error that never carries content.
  async function open(env) {
    if (!env || typeof env !== 'object' || env.v !== 1) throw new Error('not an encrypted secret (use secretRef through the FastLink helper)');
    if (!(await spend(env.challenge))) throw new Error('this secret was already used or has expired; send the call again');
    const { privateKey, key } = await pair();
    let s;
    try {
      const pub = await crypto.subtle.importKey('raw', unb64u(env.epk), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
      const hk = await crypto.subtle.importKey('raw', await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, privateKey, 256), 'HKDF', false, ['deriveKey']);
      const aes = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: te.encode(env.challenge), info: te.encode(`${WIRE}|${env.epk}|${key}`) }, hk, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
      s = JSON.parse(td.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(env.nonce) }, aes, unb64u(env.ct))));
    } catch { throw new Error('the secret could not be opened by this browser'); }
    if (typeof s?.value !== 'string' || !s.value || !Array.isArray(s.origins) || !['password', 'username', 'otp'].includes(s.kind)) throw new Error('the secret is malformed');
    return { value: s.value, kind: s.kind, origins: s.origins };
  }
  return { issue, open };
}

// ── masking what leaves the browser ─────────────────────────────────────────
const MIN_MASKED = 6;    // a shorter secret (a PIN) would mask unrelated text
const MAX_FILLED = 50;
let filled = [];         // values
let forms = [];          // every spelling of them to look for, longest first
const spell = () => {
  const html = (v) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const all = filled.flatMap((v) => {
    const uri = encodeURIComponent(v), form = new URLSearchParams([['', v]]).toString().slice(1);
    return [v, JSON.stringify(v).slice(1, -1), JSON.stringify(JSON.stringify(v).slice(1, -1)).slice(1, -1), uri, form, html(v)];
  });
  forms = [...new Set(all)].sort((a, b) => b.length - a.length);
};
// Loaded once per service worker; results wait for it (relayClient.js).
export const secretsReady = (async () => {
  try { filled = [...new Set([...((await chrome.storage.session.get(FILLED_KEY))[FILLED_KEY] || []), ...filled])]; spell(); } catch { /* no session storage: this worker only */ }
})();
// Called before a secret is written. A username is not masked in page text (it shows in every header).
export async function noteFilled({ value, kind }) {
  if (kind === 'username' || value.length < MIN_MASKED || filled.includes(value)) return;
  filled = [...filled, value].slice(-MAX_FILLED);
  spell();
  try { await chrome.storage.session.set({ [FILLED_KEY]: filled }); } catch { /* this worker only */ }
}
export function redactSecrets(v, depth = 0) {
  if (!forms.length) return v;
  if (typeof v === 'string') {
    if (v.startsWith('data:image/')) return v;
    for (const f of forms) if (v.includes(f)) v = v.split(f).join(SECRET_MASK);
    return v;
  }
  if (!v || typeof v !== 'object' || depth > 40) return v;
  if (Array.isArray(v)) return v.map((x) => redactSecrets(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [redactSecrets(k), redactSecrets(x, depth + 1)]));
}
