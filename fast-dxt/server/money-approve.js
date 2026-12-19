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
//   node money-approve.js --order <record.json>[,<record.json>…] [--payee <name> --amount <amt>] [--contacts <payees.json>]
//                        [--site bankofamerica.com] [--minutes 30]
//        Alex's own direct WhatsApp order IS the approval (his 12/14 rule; HO-261217-012205), typed or by voice note
//        (12/19, HO-261219-121704): inbox records from "alex" (sent within ORDER_MAX_AGE_H, all within ORDER_SPAN_MIN)
//        whose text/transcript is either one typed "Zelle <who> $<amount>", or a spoken order over one or more notes
//        ("Zell, Menachem, Stavnice, 2.50" + "Two dollars and fifty cents."): it starts with Zelle (garbles like
//        "Zell" allowed), its name words match exactly ONE payee of the payee list (--contacts, default
//        ~/.fastlink/payees.json: [{"name": "Menachem Stavnitser", "phone": "…"}], name = as the bank shows it),
//        every amount stated in the notes is the same and there is at least one, and nothing in it hedges (not,
//        wait, maybe, "?"). Anything unclear is refused: ask him. --payee/--amount (the reader's own reading) must
//        agree with that. Mints a token for exactly that payee and amount. Once per order: the token is kept at
//        ~/.fastlink/approvals/<first record>.token (0600), a second call returns the same one, and once that file
//        is gone (used, deleted) none of its records ever mints again (ledger ~/.fastlink/approvals/minted.log).
//        Prints the token; exit 1 + reason if the records are not such an order.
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

// ── direct orders ─────────────────────────────────────────────────────────────
export const ORDER_MAX_AGE_H = 26;   // an order given before Shabbos is paid after it (HO-261219-122517-2ihm); the ledger stops reuse
export const ORDER_SPAN_MIN = 10;          // the notes of one spoken order are sent within this many minutes
const ORDER_RE = /^\s*zelle\s+(.+?)\s+\$\s?(\d{1,7}(?:,\d{3})*(?:\.\d{1,2})?)\s*\.?\s*$/i;
export const approvalsDir = () => path.join(path.dirname(keyFile()), 'approvals');
export const contactsFile = () => path.join(path.dirname(keyFile()), 'payees.json');

function readRecord(file, now) {
  let rec;
  try { rec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`cannot read the order record ${file} (${e.code || e.message})`); }
  if (!rec || typeof rec !== 'object') throw new Error(`the order record ${path.basename(file)} is not a JSON object`);
  if (rec.from !== 'alex') throw new Error(`the order record is not from alex (from: ${JSON.stringify(rec.from ?? null)})`);
  // a voice note's words: its transcript; a typed message's: its text
  const text = [rec.transcript, rec.text, rec.body, rec.message].find((x) => typeof x === 'string' && x.trim());
  if (text == null || !wordsOf(text)) throw new Error(`the order record ${path.basename(file)} has no text or transcript`);
  const t = [rec.ts, rec.time, rec.timestamp, rec.date, rec.receivedAt].map((x) => (typeof x === 'number' ? (x < 1e12 ? x * 1000 : x) : Date.parse(x))).find((x) => Number.isFinite(x));
  const at = Number.isFinite(t) ? t : fs.statSync(file).mtimeMs;
  if (now - at > ORDER_MAX_AGE_H * 3600_000) throw new Error(`the order is older than ${ORDER_MAX_AGE_H} h`);
  const id = path.basename(file).replace(/\.json$/i, '');
  if (rec.id != null && String(rec.id) !== id && `wa-${rec.id}` !== id) throw new Error(`the order record's id ${JSON.stringify(rec.id)} is not its file name ${id}`);
  if (!/^[\w-]{1,80}$/.test(id)) throw new Error('the order record\'s file name is not a usable id');
  return { id, at, text: wordsOf(text) };
}
// the words alex said or typed: a voice note's record (alex-boss inbox) is "[audio …]\n[voice note transcript] <words>"
const TRANSCRIPT = '[voice note transcript]';
export function wordsOf(text) {
  const i = text.toLowerCase().lastIndexOf(TRANSCRIPT);
  if (i >= 0) return text.slice(i + TRANSCRIPT.length).trim();
  return text.replace(/^(\s*\[[^\]\n]{0,80}\][^\S\n]*\n?)+/, '').trim();   // leading "[audio …]"-style tags
}

// ── reading a spoken order (voice transcripts garble words: "Zell, Menachem, Stavnice, 2.50") ──
const UNITS = { zero: 0, oh: 0, one: 1, a: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const isNumWord = (w) => w in UNITS || w in TENS || w === 'hundred' || w === 'thousand';
const words = (s) => s.toLowerCase().replace(/(\d),(\d{3})/g, '$1$2').match(/\$?\d+(?:\.\d+)?|[\p{L}']+/gu) || [];
// a run of number words → its value, or NaN ("a" counts only before hundred/thousand)
function wordsValue(ws) {
  let total = 0, cur = 0, any = false;
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i];
    if (w === 'a') { if (!['hundred', 'thousand'].includes(ws[i + 1])) return NaN; cur += 1; }
    else if (w in UNITS) cur += UNITS[w];
    else if (w in TENS) cur += TENS[w];
    else if (w === 'hundred') cur = (cur || 1) * 100;
    else if (w === 'thousand') { total += (cur || 1) * 1000; cur = 0; }
    else return NaN;
    any = true;
  }
  return any ? total + cur : NaN;
}
// every amount a note states, in cents: "2.50", "$2.50", "two dollars and fifty cents", "fifty cents"
export function amountsIn(text) {
  const ws = words(text), out = [];
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i];
    if (/^\$?\d/.test(w)) {
      const raw = w.replace('$', '');
      if (!/^\d{1,7}(\.\d{1,2})?$/.test(raw)) { out.push(NaN); continue; }   // phone numbers, 3-decimal numbers: unclear
      let c = Math.round(Number(raw) * 100);
      if (/^(cents?)$/.test(ws[i + 1] || '')) c = Math.round(Number(raw));
      out.push(c); continue;
    }
    if (!isNumWord(w) || (w === 'a' && !isNumWord(ws[i + 1] || ''))) continue;
    let j = i; while (j < ws.length && (isNumWord(ws[j]) || (ws[j] === 'and' && isNumWord(ws[j + 1] || '') && ws[j + 1] !== 'a'))) j++;
    const run = ws.slice(i, j).filter((x) => x !== 'and');
    const v = wordsValue(run);
    const unit = ws[j] || '';
    if (/^(dollars?|bucks?)$/.test(unit)) {
      let c = v * 100, k = j + 1;
      if (ws[k] === 'and') k++;
      let m = k; while (m < ws.length && isNumWord(ws[m]) && ws[m] !== 'a') m++;
      if (m > k && /^cents?$/.test(ws[m] || '')) { c += wordsValue(ws.slice(k, m)); j = m; }
      else if (m > k && m === ws.length) { c += wordsValue(ws.slice(k, m)); j = m - 1; }   // "two dollars fifty"
      out.push(c); i = j; continue;
    }
    if (/^cents?$/.test(unit)) { out.push(v); i = j; continue; }
    out.push(NaN); i = j - 1;            // a bare spoken number ("two fifty"): not clear enough for money
  }
  return out;
}
// Jaro-Winkler similarity of two words (1 = same)
export function similar(a, b) {
  if (a === b) return 1;
  const r = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1), am = [], bm = new Array(b.length).fill(false);
  let m = 0;
  for (let i = 0; i < a.length; i++) for (let j = Math.max(0, i - r); j < Math.min(b.length, i + r + 1); j++) if (!bm[j] && a[i] === b[j]) { bm[j] = true; am.push([i, j]); m++; break; }
  if (!m) return 0;
  const bs = am.map(([, j]) => j).sort((x, y) => x - y);
  let t = 0; am.forEach(([i], k) => { if (a[i] !== b[bs[k]]) t++; });
  const jaro = (m / a.length + m / b.length + (m - t / 2) / m) / 3;
  let p = 0; while (p < 4 && a[p] && a[p] === b[p]) p++;
  return jaro + p * 0.1 * (1 - jaro);
}
const NAME_MIN = 0.85;
const NOT_NAMES = /^(dollars?|bucks?|cents?|and|to|for|the|please|send|pay)$/;
const ZELLE = /^(zelle?|zel|zele|zella|zellie|zelly|zealand|zayle)$/;
const UNSURE = /^(not|don't|dont|do|never|no|cancel|stop|wait|later|maybe|if|should|shall|tomorrow|didn't|did|why|whether|or|again|already|undo)$/;
function readContacts(file) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`cannot read the payee list ${file} (${e.code || e.message}); a spoken order needs it to know who the payee is`); }
  const list = (Array.isArray(raw) ? raw : raw?.contacts || raw?.payees || []).map((c) => (typeof c === 'string' ? { name: c } : c)).filter((c) => c && typeof c.name === 'string' && c.name.trim());
  if (!list.length) throw new Error(`the payee list ${file} has no names`);
  return list;
}
const nameWords = (s) => (s.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').match(/\p{L}{2,}/gu) || []);
// → { payee, amount } of a spoken order over the notes' texts, or throws why it is unclear
export function readSpoken(texts, contactsFrom) {
  if (!ZELLE.test(words(texts[0])[0] || '')) throw new Error('the order does not start with "Zelle"');
  const all = texts.flatMap((t) => words(t));
  if (all.length > 30) throw new Error('the message is too long to be a plain "Zelle <who> <amount>" order');
  const unsure = all.find((w) => UNSURE.test(w));
  if (unsure || texts.some((t) => t.includes('?'))) throw new Error(`the message is not a plain order ("${unsure || '?'}")`);
  const contacts = Array.isArray(contactsFrom) ? contactsFrom : readContacts(contactsFrom);
  const said = texts.flatMap((t) => nameWords(t)).filter((w) => !ZELLE.test(w) && !isNumWord(w) && !NOT_NAMES.test(w));
  const has = (big, small) => small.every((n) => big.some((w) => similar(w, n) >= NAME_MIN));   // every word of small was said in big
  const within = (big, small) => small.every((n) => big.includes(n));    // names in the list are spelled: compare exactly
  const book = contacts.map((c) => ({ c, nw: nameWords(c.name) })).filter((x) => x.nw.length);
  // one person listed twice (Google Contacts + the bank's recipients) is one payee: the first listed
  const people = book.filter((x, i) => book.findIndex((o) => o.nw.join(' ') === x.nw.join(' ')) === i);
  const full = people.filter((x) => has(said, x.nw));                       // every word of the name was said
  // a name that is part of a fuller name he also said ("Menachem" vs "Menachem Stavnitser") is not who he meant
  const named = full.filter((x) => !full.some((o) => o !== x && o.nw.length > x.nw.length && within(o.nw, x.nw)));
  // …but a fuller name he did NOT say ("Menachem Cohen" when he said only "Menachem") makes it unclear
  const rivals = named.length === 1 ? people.filter((o) => o !== named[0] && !full.includes(o) && within(o.nw, named[0].nw)) : [];
  const hits = [...named, ...rivals].map((x) => x.c);
  if (hits.length !== 1) throw new Error(hits.length ? `the payee matches ${hits.length} known payees (${hits.map((c) => c.name).join(', ')})` : 'the payee matches no known payee');
  const extra = said.filter((w) => !named[0].nw.some((n) => similar(w, n) >= NAME_MIN));
  if (extra.length) throw new Error(`the order says words that are not ${named[0].c.name.trim()}'s name (${extra.join(', ')})`);
  const amts = texts.flatMap((t) => amountsIn(t));
  if (!amts.length) throw new Error('the order states no amount');
  if (amts.some((a) => !Number.isFinite(a) || a <= 0)) throw new Error('an amount in the order is unclear');
  if (new Set(amts).size > 1) throw new Error(`the amounts in the order disagree (${[...new Set(amts)].map((c) => '$' + (c / 100).toFixed(2)).join(' vs ')})`);
  return { payee: hits[0].name.trim(), amount: (amts[0] / 100).toFixed(2).replace(/\.00$/, '') };
}

// → { id, ids, payee, amount } of alex's direct order (one typed "Zelle <who> $<amount>", or one spoken order over
// one or more of his notes), or throws why not
export function readOrder(files, { now = Date.now(), contacts } = {}) {
  const list = (Array.isArray(files) ? files : [files]).filter(Boolean);
  if (!list.length) throw new Error('--order needs at least one record');
  const recs = list.map((f) => readRecord(f, now)).sort((a, b) => a.at - b.at);
  if (new Set(recs.map((r) => r.id)).size !== recs.length) throw new Error('the same record is named twice');
  if (recs.at(-1).at - recs[0].at > ORDER_SPAN_MIN * 60_000) throw new Error(`the order's messages are more than ${ORDER_SPAN_MIN} min apart`);
  const ids = recs.map((r) => r.id);
  const m = recs.length === 1 ? ORDER_RE.exec(recs[0].text) : null;
  if (m) {
    const payee = m[1].trim().replace(/^to\s+/i, '');
    if (payee.replace(/[^\p{L}\p{N}]/gu, '').length < 3) throw new Error('the payee in the order is too short to match on the bank page');
    return { id: ids[0], ids, payee, amount: m[2].replace(/,/g, '') };
  }
  return { id: ids[0], ids, ...readSpoken(recs.map((r) => r.text), contacts || contactsFile()) };
}
export function mintOrder(files, { site = 'bankofamerica.com', minutes = 30, now = Date.now(), contacts, payee, amount } = {}) {
  const dir = approvalsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // the ledger outlives the token file: an order whose token was used and deleted never mints again, and no
  // message of it can be part of another order
  const ledger = path.join(dir, 'minted.log');
  let seen = '';
  try { seen = fs.readFileSync(ledger, 'utf8'); } catch {}
  const used = new Set(seen.split('\n').flatMap((l) => { const [id, , , more] = l.split(' '); return [id, ...(more ? more.split(',') : [])]; }));
  const names = (Array.isArray(files) ? files : [files]).filter(Boolean).map((f) => path.basename(f).replace(/\.json$/i, ''));
  const dup = !names.some((id) => fs.existsSync(path.join(dir, `${id}.token`))) && names.find((id) => used.has(id));
  if (dup) throw new Error(`message ${dup} was already approved once (its token is used or deleted); a new payment needs a new order`);
  const o = readOrder(files, { now, contacts });
  // the reader's (the Mac AI's) own reading, when given, must agree with what the records say
  if (payee != null && nameWords(payee).join(' ') !== nameWords(o.payee).join(' ')) throw new Error(`--payee ${JSON.stringify(payee)} is not what the order says (${o.payee})`);
  if (amount != null && Math.round(Number(String(amount).replace(/[$,\s]/g, '')) * 100) !== Math.round(Number(o.amount) * 100)) throw new Error(`--amount ${amount} is not what the order says ($${o.amount})`);
  const f = path.join(dir, `${o.id}.token`);
  if (fs.existsSync(f)) return { token: fs.readFileSync(f, 'utf8').trim(), file: f, reused: true, ...o };
  if (o.ids.some((id) => used.has(id))) throw new Error('a message of this order was already approved once in another order');
  const token = mint({ card: o.id, amount: o.amount, payee: o.payee, site, minutes, now });
  fs.writeFileSync(f, token + '\n', { mode: 0o600, flag: 'wx' });
  fs.appendFileSync(ledger, `${o.id} ${new Date(now).toISOString()} ${o.amount}${o.ids.length > 1 ? ' ' + o.ids.join(',') : ''}\n`, { mode: 0o600 });
  return { token, file: f, reused: false, ...o };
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
    else if (o.order) {
      const r = mintOrder(o.order.split(','), { ...(o.site ? { site: o.site } : {}), ...(o.minutes ? { minutes: o.minutes } : {}), contacts: o.contacts, payee: o.payee, amount: o.amount });
      console.error(`money-approve: ${r.reused ? 'existing' : 'new'} approval for order ${r.id}: Zelle ${JSON.stringify(r.payee)} $${r.amount} (${r.file})`);
      console.log(r.token);
    }
    else console.log(mint(o));
  } catch (e) {
    console.error(`money-approve: ${e.message}`);
    process.exit(1);
  }
}
