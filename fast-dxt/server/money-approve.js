#!/usr/bin/env node
// money-approve.js — mint (or check) a MONEY APPROVAL for the FastLink money guard (fast-ext/src/moneyGuard.js,
// HO-261216-182846). Run on the owner's machine when the owner says yes to ONE money card; the printed token goes to
// the session that makes that payment in env FASTLINK_MONEY_APPROVAL (the helper attaches it to calls; the agent
// never handles it). The browser allows money actions only on `--site`, only while the page shows `--payee` and
// `--amount`, once (spent 2 min after the payment is confirmed), until `--minutes` pass.
//
//   node money-approve.js --card 3b05697fec --amount 2625 --payee "Lyuda" --site bankofamerica.com [--minutes 30]
//        A card mints again (same nonce) until its payment is spent; then it is refused (ledger
//        ~/.fastlink/approvals/minted.log). Alex's own orders (typed or voice) become cards in inbox-agent
//        (boss_cards.py zelle): the one reader of his words; the payee is the contact's surname (core.zelle_payee).
//   node money-approve.js --check <token>        what a token allows (and whether this machine's key signed it)
//   node money-approve.js --init                 create this machine's key (~/.fastlink/money-key, 0600) if missing;
//                                                the operator build (scripts/build-operator.sh) bakes it in
//   node money-approve.js --spent <token>        record that token's payment as made (helper.js does this itself
//                                                when the money guard reports a commit)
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

export function mint({ card, amount, payee, site, minutes = 30, now = Date.now(), nonce }) {
  const raw = String(amount ?? '').replace(/[$,\s]/g, '');
  const amt = /^\d+(\.\d{1,2})?$/.test(raw) ? Number(raw) : NaN;
  if (!card || !/^[\w-]{1,80}$/.test(String(card))) throw new Error('--card <money card id> is required');
  if (!(amt > 0) || amt > 1e9) throw new Error('--amount must be a positive number, e.g. 2625 or 2625.50');
  if (!payee || !String(payee).trim()) throw new Error('--payee is required (the name the bank shows for the recipient)');
  const s = String(site || '').toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) && s !== 'localhost' && !/^\d+\.\d+\.\d+\.\d+$/.test(s)) throw new Error('--site must be the bank\'s domain, e.g. bankofamerica.com');
  const mins = Number(minutes);
  if (!(mins > 0 && mins <= MAX_MINUTES)) throw new Error(`--minutes must be 1..${MAX_MINUTES}`);
  if (nonce != null && !/^[0-9a-f]{18}$/.test(String(nonce))) throw new Error('bad nonce');
  const payload = { v: 1, card: String(card), amount: Math.round(amt * 100) / 100, payee: String(payee).trim(), site: s, exp: now + Math.round(mins * 60_000), nonce: nonce || crypto.randomBytes(9).toString('hex') };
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

export const approvalsDir = () => path.join(path.dirname(keyFile()), 'approvals');

// The ledger (~/.fastlink/approvals/minted.log), append-only:
//   "<card> <iso> <amount> [… ] [nonce=<n>]"   that card's approval was minted (again)
//   "SPENT <card> <iso> <nonce>"               the money guard committed that card's payment
function readLedger() {
  let seen = '';
  try { seen = fs.readFileSync(path.join(approvalsDir(), 'minted.log'), 'utf8'); } catch {}
  const cards = new Map(), spent = new Set();
  for (const l of seen.split('\n')) {
    const f = l.trim().split(/\s+/);
    if (!f[0]) continue;
    if (f[0] === 'SPENT') { if (f[1]) spent.add(f[1]); continue; }
    const nonce = (f.find((x) => x.startsWith('nonce=')) || '').slice(6) || cards.get(f[0])?.nonce || null;
    cards.set(f[0], { nonce });
  }
  return { cards, spent };
}
const ledgerAppend = (line) => fs.appendFileSync(path.join(approvalsDir(), 'minted.log'), line + '\n', { mode: 0o600 });

// The CLI's mint (inbox-agent money_token.py runs it once per money session): a card's approval may be minted again,
// e.g. after its token expired before the Pay step, until its payment is SPENT (the money guard committed it). Every
// mint of a card carries the SAME nonce, so a browser that committed it refuses a later token as spent even if the
// ledger never heard; after SPENT the ledger refuses too. One card = at most one payment (HO-261219-224252-ykf9).
export function mintCard(o) {
  const now = o.now ?? Date.now();
  const card = String(o.card || '');
  const { cards, spent } = readLedger();
  if (spent.has(card)) throw new Error(`card ${card} was already paid (the money guard spent its approval); a new payment needs a new yes`);
  const token = mint({ ...o, now, nonce: cards.get(card)?.nonce || undefined });
  fs.mkdirSync(approvalsDir(), { recursive: true, mode: 0o700 });
  ledgerAppend(`${card} ${new Date(now).toISOString()} ${check(token, now).amount} nonce=${check(token, now).nonce}${cards.has(card) ? ' again' : ''}`);
  return token;
}

// The money guard committed the payment of this token (helper.js sees `moneyGuard.commit` in a call's result, or
// run --spent <token> by hand): the card is spent for good. Only a token this machine signed counts.
export function recordSpent(token, now = Date.now()) {
  const c = check(token, now);
  if (!c.signedByThisMachine) throw new Error('the token was not signed by this machine');
  fs.mkdirSync(approvalsDir(), { recursive: true, mode: 0o700 });
  const { spent } = readLedger();
  if (!spent.has(c.card)) ledgerAppend(`SPENT ${c.card} ${new Date(now).toISOString()} ${c.nonce}`);
  return c.card;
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
    else if (o.spent) console.log(`card ${recordSpent(o.spent)} is spent`);
    else console.log(mintCard(o));
  } catch (e) {
    console.error(`money-approve: ${e.message}`);
    process.exit(1);
  }
}
