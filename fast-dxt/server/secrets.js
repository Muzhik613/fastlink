// secrets.js — secrets this machine's helper fills by NAME (fast_fill {secretRef}), so a password never
// passes through the model, a tool call, a result, a transcript or the relay (docs/SECRET-FILL.md).
//
// Store: <dir of agent.json>/secrets.json (0600): name → { kind, origins, nonce, ct }. Values are AES-256-GCM
// under secrets.key (0600) beside it, so reading or copying secrets.json shows no password; name, kind and
// origins are authenticated with the value, so editing the file cannot rebind a password to another site.
// No OS keychain on any platform: nothing here can raise a password prompt (HO-261223-093920-25k4).
//
// On its way to the page the value is encrypted to the BROWSER (fast-ext/src/secretBox.js holds the private
// key): the relay forwards ciphertext. The browser's public key is remembered on first use (browser-keys.json);
// a different key later is refused until `secret trust <browser>`.
import { webcrypto } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { agentFilePath } from './agentFile.js';

const { subtle } = webcrypto;
const te = new TextEncoder(), td = new TextDecoder();
const b64u = (b) => Buffer.from(b).toString('base64url');
const unb64u = (s) => new Uint8Array(Buffer.from(String(s), 'base64url'));
const random = (n) => webcrypto.getRandomValues(new Uint8Array(n));

export const SECRET_KEY_TOOL = 'fast_secret_key';
export const KINDS = ['password', 'username', 'otp'];
const WIRE = 'fastlink-secret-v1';   // twin: fast-ext/src/secretBox.js
const NAME_RE = /^[a-z0-9][a-z0-9._/-]{0,63}$/;
const BROWSER_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const file = (name) => join(dirname(agentFilePath()), name);
export const storePath = () => file('secrets.json');
const keyPath = () => file('secrets.key');
const pinPath = () => file('browser-keys.json');

function writePrivate(path, data) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}
// The file's text, null when it does not exist. Refused when other users of the machine can read it.
function readPrivate(path) {
  let st;
  try { st = statSync(path); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (process.platform !== 'win32' && (st.mode & 0o077)) throw new Error(`${path} is readable by other users; run: chmod 600 ${path}`);
  return readFileSync(path, 'utf8');
}
function readJson(path) {
  const t = readPrivate(path);
  if (t == null) return {};
  try { return JSON.parse(t) || {}; } catch { throw new Error(`${path} is not valid JSON`); }
}

async function storeKey(create) {
  let hex = readPrivate(keyPath());
  if (hex == null) {
    if (!create) throw new Error(`${keyPath()} is missing; store the secrets again (secret set)`);
    hex = Buffer.from(random(32)).toString('hex');
    writePrivate(keyPath(), hex + '\n');
  }
  return subtle.importKey('raw', Buffer.from(hex.trim(), 'hex'), 'AES-GCM', false, ['encrypt', 'decrypt']);
}
const bound = (name, kind, origins) => te.encode(JSON.stringify([name, kind, origins]));

// An origin a secret may be bound to: exact, https (http only on this machine, for tests).
export function parseOrigin(s) {
  let u;
  try { u = new URL(String(s)); } catch { throw new Error(`not an origin: "${s}" (use e.g. https://www.example.com)`); }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error(`origin must be https: "${s}"`);
  return u.origin;
}

export async function setSecret(name, value, { origins, kind = 'password' }) {
  if (!NAME_RE.test(String(name || ''))) throw new Error('a secret name is lower-case letters, digits and . _ / - (up to 64), e.g. mychart or mychart/user');
  if (!KINDS.includes(kind)) throw new Error(`kind must be one of: ${KINDS.join(', ')}`);
  if (typeof value !== 'string' || !value) throw new Error('empty secret; nothing stored');
  if (/[\r\n]/.test(value)) throw new Error('the secret has more than one line; nothing stored');
  const list = [...new Set((origins || []).map(parseOrigin))];
  if (!list.length) throw new Error('at least one --origin is needed: the site(s) this secret may be filled on');
  const store = readJson(storePath());
  const key = await storeKey(!Object.keys(store).length);
  const nonce = random(12);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: bound(name, kind, list) }, key, te.encode(value));
  const replaced = Object.hasOwn(store, name);
  store[name] = { kind, origins: list, nonce: b64u(nonce), ct: b64u(ct), savedAt: new Date().toISOString() };
  writePrivate(storePath(), JSON.stringify(store, null, 2) + '\n');
  return { name, kind, origins: list, replaced };
}

export function listSecrets() {
  return Object.entries(readJson(storePath())).map(([name, s]) => ({ name, kind: s.kind, origins: s.origins, savedAt: s.savedAt }));
}

export function removeSecret(name) {
  const store = readJson(storePath());
  if (!Object.hasOwn(store, name)) return false;
  delete store[name];
  writePrivate(storePath(), JSON.stringify(store, null, 2) + '\n');
  return true;
}

async function getSecret(name) {
  const store = readJson(storePath());
  if (typeof name !== 'string' || !Object.hasOwn(store, name)) {
    throw new Error(`no secret named ${JSON.stringify(name)} on this machine. Stored: ${Object.keys(store).join(', ') || '(none)'}. A person adds one with: node <fast-dxt>/server/index.js secret set <name> --origin https://<site>`);
  }
  const s = store[name];
  let pt;
  try { pt = await subtle.decrypt({ name: 'AES-GCM', iv: unb64u(s.nonce), additionalData: bound(name, s.kind, s.origins) }, await storeKey(false), unb64u(s.ct)); }
  catch (e) { throw new Error(/secrets\.key/.test(e.message) ? e.message : `secret "${name}" cannot be opened (its entry or secrets.key was changed); store it again`); }
  return { value: td.decode(pt), kind: s.kind, origins: s.origins };
}

// ── to the browser ──────────────────────────────────────────────────────────
// The first key a browser shows is remembered; another one later is refused. The relay reports who answered, so
// that name is not trusted: it must be the browser the call named, and an unnamed call (`asked` null) may only
// reach a browser whose key is already remembered. Else a relay could pick a new name to get a new key accepted.
function checkBrowserKey(browser, key, asked) {
  if (!BROWSER_RE.test(browser)) throw new Error('the relay reported a bad browser name. Nothing was filled');
  if (asked != null && String(asked).trim().toLowerCase() !== browser) throw new Error(`browser "${browser}" answered instead of "${asked}". Nothing was filled`);
  const pins = readJson(pinPath());
  if (asked == null && !Object.hasOwn(pins, browser)) throw new Error(`first secret fill in browser "${browser}": name it in the call (browser:"${browser}"). Nothing was filled`);
  if (!Object.hasOwn(pins, browser)) { pins[browser] = key; writePrivate(pinPath(), JSON.stringify(pins, null, 2) + '\n'); return; }
  if (pins[browser] !== key) throw new Error(`browser "${browser}" shows a different secret key than before, so no secret is sent to it. If its FastLink was reinstalled, a person runs: node <fast-dxt>/server/index.js secret trust ${browser}`);
}
export function forgetBrowserKey(browser) {
  if (!BROWSER_RE.test(String(browser || ''))) throw new Error(`not a browser name: "${browser}"`);
  const pins = readJson(pinPath());
  if (!Object.hasOwn(pins, browser)) return false;
  delete pins[browser];
  writePrivate(pinPath(), JSON.stringify(pins, null, 2) + '\n');
  return true;
}

// {value, kind, origins} encrypted to the browser's key, for one single-use challenge it issued.
export async function sealSecret(secret, browserKey, challenge) {
  const pub = await subtle.importKey('raw', unb64u(browserKey), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const eph = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const hk = await subtle.importKey('raw', await subtle.deriveBits({ name: 'ECDH', public: pub }, eph.privateKey, 256), 'HKDF', false, ['deriveKey']);
  const epk = b64u(await subtle.exportKey('raw', eph.publicKey));
  const aes = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: te.encode(challenge), info: te.encode(`${WIRE}|${epk}|${browserKey}`) }, hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const nonce = random(12);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, te.encode(JSON.stringify(secret)));
  return { v: 1, challenge, epk, nonce: b64u(nonce), ct: b64u(ct) };
}

// ── tool calls ──────────────────────────────────────────────────────────────
const mentionsRef = (v) => !!v && typeof v === 'object' && (Object.hasOwn(v, 'secretRef') || Object.values(v).some(mentionsRef));

// The fast_fill specs of a call that hold a secretRef (the call itself, its fields, fast_batch steps).
function fillSpecs(name, args, out = []) {
  if (name === 'fast_fill' || name === 'fast_fill_form') {
    if (Object.hasOwn(args, 'secretRef')) out.push(args);
    if (args.fields && typeof args.fields === 'object') for (const f of Object.values(args.fields)) if (f && typeof f === 'object' && Object.hasOwn(f, 'secretRef')) out.push(f);
  } else if (name === 'fast_batch') {
    const steps = (list) => { if (Array.isArray(list)) for (const st of list) { if (st?.args && typeof st.args === 'object') fillSpecs(st.name, st.args, out); steps(st?.then); steps(st?.else); } };
    steps(args.actions);
  }
  return out;
}

/**
 * Replace every secretRef in a call with the secret encrypted to the browser that will run it.
 * @param {(args: object) => Promise<{body: any, browser: string|null}>} ask  calls fast_secret_key with this call's routing
 * @param {string|null} [asked]  the browser this call names (none: null)
 * @returns the args to send (a copy; `args` itself when there is no ref). Throws, with nothing sent, on any problem.
 */
export async function withSecrets(name, args, ask, asked = args?.browser ?? null) {
  if (!mentionsRef(args)) return args;
  const out = structuredClone(args);
  const specs = fillSpecs(name, out);
  const secrets = [];
  for (const sp of specs) {
    if (sp.value != null || sp.text != null || sp.append) throw new Error('secretRef stands alone: no value, text or append beside it');
    secrets.push(await getSecret(sp.secretRef));
    delete sp.secretRef;
  }
  if (mentionsRef(out)) throw new Error('secretRef works only in fast_fill ({match, secretRef} or fields:{label:{secretRef}}), also as a fast_batch step. Nothing was sent');
  const { body, browser } = await ask({ count: specs.length });
  if (!body?.key || !Array.isArray(body.challenges) || body.challenges.length < specs.length) {
    const why = typeof body?.error === 'string' ? body.error : 'no key in its answer';
    throw new Error(/^Unknown (?:action|FastLink tool)/.test(why) ? 'that browser\'s FastLink is too old for secretRef: update it (fast_update), then retry. Nothing was sent' : `the browser gave no secret key: ${why}. Nothing was filled`);
  }
  if (!browser) throw new Error('the relay did not say which browser answered; name it with `browser`. Nothing was filled');
  checkBrowserKey(browser, body.key, asked);
  for (let i = 0; i < specs.length; i++) specs[i].secret = await sealSecret(secrets[i], body.key, body.challenges[i]);
  // the fill must reach the browser the secret was encrypted to
  delete out.lastBrowser;
  out.browser = browser;
  return out;
}
