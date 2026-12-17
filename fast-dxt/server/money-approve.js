#!/usr/bin/env node
// money-approve.js — mint (or check) a MONEY APPROVAL for the FastLink money guard (fast-ext/src/moneyGuard.js,
// HO-261216-182846). Run on the owner's machine when the owner says yes to ONE money card; the printed token goes to
// the session that makes that payment in env FASTLINK_MONEY_APPROVAL (the helper attaches it to calls; the agent
// never handles it). The browser allows money actions only on `--site`, only while the page shows `--payee` and
// `--amount`, once (spent 2 min after the payment is confirmed), until `--minutes` pass.
//
//   node money-approve.js --card 3b05697fec --amount 2625 --payee "Lyuda" --site bankofamerica.com [--minutes 30]
//   node money-approve.js --check <token>        what a token allows (and whether this machine's key signed it)
//   node money-approve.js --init                 create this machine's key (~/.fastlink/money-key, 0600) if missing;
//                                                the operator build (scripts/build-operator.sh) bakes it in
// FASTLINK_MONEY_KEY_FILE overrides the key path (tests). Exit 0 = printed a token / valid; 1 = error (on stderr).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_MINUTES = 24 * 60;
export const keyFile = () => process.env.FASTLINK_MONEY_KEY_FILE || path.join(os.homedir(), '.fastlink', 'money-key');
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function readKey() {
  let hex = '';
  try { hex = fs.readFileSync(keyFile(), 'utf8').replace(/[^0-9a-fA-F]/g, '').slice(0, 64); } catch {}
  if (hex.length !== 64) throw new Error(`no money key at ${keyFile()} (run: node money-approve.js --init, then rebuild the operator extension)`);
  return Buffer.from(hex, 'hex');
}

export function initKey() {
  const f = keyFile();
  if (fs.existsSync(f)) return `key exists: ${f}`;
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  fs.writeFileSync(f, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
  return `key created: ${f} (rebuild the operator extension so the browsers know it)`;
}

export function mint({ card, amount, payee, site, minutes = 30, now = Date.now() }) {
  const raw = String(amount ?? '').replace(/[$,\s]/g, '');
  const amt = /^\d+(\.\d{1,2})?$/.test(raw) ? Number(raw) : NaN;
  if (!card || !/^[\w-]{1,80}$/.test(String(card))) throw new Error('--card <money card id> is required');
  if (!(amt > 0) || amt > 1e9) throw new Error('--amount must be a positive number, e.g. 2625 or 2625.50');
  if (!payee || !String(payee).trim()) throw new Error('--payee is required (the name the bank shows for the recipient)');
  const s = String(site || '').toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) && s !== 'localhost' && !/^\d+\.\d+\.\d+\.\d+$/.test(s)) throw new Error('--site must be the bank\'s domain, e.g. bankofamerica.com');
  const mins = Number(minutes);
  if (!(mins > 0 && mins <= MAX_MINUTES)) throw new Error(`--minutes must be 1..${MAX_MINUTES}`);
  const payload = { v: 1, card: String(card), amount: Math.round(amt * 100) / 100, payee: String(payee).trim(), site: s, exp: now + Math.round(mins * 60_000), nonce: crypto.randomBytes(9).toString('hex') };
  const body = b64url(JSON.stringify(payload));
  return `${body}.${b64url(crypto.createHmac('sha256', readKey()).update(body).digest())}`;
}

export function check(token, now = Date.now()) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) throw new Error('malformed token');
  const want = b64url(crypto.createHmac('sha256', readKey()).update(body).digest());
  const p = JSON.parse(Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  return { ...p, signedByThisMachine: crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig.padEnd(want.length).slice(0, want.length))), expired: p.exp <= now, expires: new Date(p.exp).toISOString() };
}

function parse(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--init') o.init = true;
    else if (a.startsWith('--')) o[a.slice(2)] = argv[++i];
  }
  return o;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const o = parse(process.argv.slice(2));
    if (o.init) console.log(initKey());
    else if (o.check) console.log(JSON.stringify(check(o.check), null, 2));
    else console.log(mint(o));
  } catch (e) {
    console.error(`money-approve: ${e.message}`);
    process.exit(1);
  }
}
