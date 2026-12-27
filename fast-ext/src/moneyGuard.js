// moneyGuard.js — the money guard (operator build: callHooks.js `moneyGuard`; HO-261216-182846). A browser with it
// refuses every MONEY ACTION (cardMask.js moneyAction: a control that sends / pays / wires / transfers, judged by the
// element itself, never by how the call named it) unless the call carries a valid MONEY APPROVAL for this payment:
//
//   token = base64url(JSON {v:1, card, amount, payee, site, exp, nonce}) + "." + base64url(HMAC-SHA256(key, part 1))
//
// minted on the owner's machine when the owner says yes to a money card (fast-dxt/server/money-approve.js), handed to
// the session in env FASTLINK_MONEY_APPROVAL, and attached to calls by the helper (never by the model).
//   • scoped: only on `site` (the tab's host or a subdomain), only while the page shows `payee` and `amount`
//     (or a flow-opening control like "Send a Wire/ACH"; cardMask.js moneyVerdict). On a store's own site the store is
//     the payee when its brand is in the payee's name; its approval also covers its processor's hosted checkout
//     (checkout.stripe.com), once that tab's top page names the payee and shows the amount (hostedCheck, job 1819);
//   • one use: the first money action on a page showing payee + amount COMMITS it; for COMMIT_GRACE_MS after that
//     (a code / final confirm step) money actions pass in THAT tab only, unless the page stages another amount; then it
//     is spent for good (chrome.storage.local);
//   • expiry: `exp` (ms since epoch).
// Routes: fast_click (text, id, ref, selector, frame), fast_key_press (Enter / Space on the focused element) are judged
// in page.js; fast_click_xy and a fast_type with a newline are probed here before the trusted input is sent;
// fast_evaluate is refused on a money page outright (page JavaScript can reach any control); fast_batch steps arrive
// as separate calls and take the same path.

import './cardMask.js';

// 10 min (HO-261219-233028-zgv9): BofA's steps after Pay (OK for someone new, Send Code, the SMS code + card, Submit)
// take a claude -p run longer than 2 min; past the grace the payment died already spent.
export const COMMIT_GRACE_MS = 10 * 60 * 1000;
const USED_KEY = 'fastlink.moneyApprovals';   // nonce → { commitAt, card, exp }
const JUDGED = new Set(['fast_click', 'fast_key_press']);

const b64urlBytes = (s) => {
  const t = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const hexBytes = (h) => Uint8Array.from(String(h).match(/../g) || [], (x) => parseInt(x, 16));

// → { approval } | { why } (never throws)
export async function verifyToken(token, keyHex, { now = Date.now() } = {}) {
  if (typeof token !== 'string' || !token) return { why: 'no money approval for this session' };
  if (!keyHex || !/^[0-9a-f]{64}$/i.test(keyHex)) return { why: 'this browser has no money-approval key (operator build without ~/.fastlink/money-key)' };
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra !== undefined) return { why: 'the money approval is malformed' };
  let ok = false;
  try {
    const key = await crypto.subtle.importKey('raw', hexBytes(keyHex), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    ok = await crypto.subtle.verify('HMAC', key, b64urlBytes(sig), new TextEncoder().encode(body));
  } catch { ok = false; }
  if (!ok) return { why: 'the money approval\'s signature is not valid' };
  let p = null;
  try { p = JSON.parse(new TextDecoder().decode(b64urlBytes(body))); } catch {}
  if (!p || p.v !== 1 || typeof p.card !== 'string' || !(Number(p.amount) > 0) || typeof p.payee !== 'string' || !p.payee.trim()
    || typeof p.site !== 'string' || !p.site || !Number.isFinite(p.exp) || typeof p.nonce !== 'string' || p.nonce.length < 8) {
    return { why: 'the money approval is malformed' };
  }
  if (p.exp <= now) return { why: `the money approval for card ${p.card} expired` };
  return { approval: { card: p.card, amount: Number(p.amount), payee: p.payee.trim(), site: p.site.toLowerCase().replace(/^\.+/, ''), exp: p.exp, nonce: p.nonce } };
}

// ── one use ───────────────────────────────────────────────────────────────────
async function usedAll() {
  try { return (await chrome.storage.local.get(USED_KEY))?.[USED_KEY] || {}; } catch { return {}; }
}
// → { state: 'fresh' | 'committed' | 'spent' }
export function useState(rec, now = Date.now()) {
  if (!rec || !rec.commitAt) return 'fresh';
  return now - rec.commitAt <= COMMIT_GRACE_MS ? 'committed' : 'spent';
}
// tabId: the tab whose Pay click committed it; the grace's follow-up steps pass only in that tab (HO-261219-233613-va7x)
export async function markCommitted(ap, { now = Date.now(), tabId = null } = {}) {
  const all = await usedAll();
  if (all[ap.nonce]?.commitAt) return;
  all[ap.nonce] = { commitAt: now, card: ap.card, exp: ap.exp, ...(tabId != null ? { tabId } : {}) };
  for (const [k, v] of Object.entries(all)) if (!v || (v.exp && v.exp < now - 86_400_000)) delete all[k];   // a day past expiry: forgotten
  try { await chrome.storage.local.set({ [USED_KEY]: all }); } catch {}
}

const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } };
const onSite = (host, site) => !!host && (host === site || host.endsWith('.' + site));

// What page.js gets as __money for this call's tab. → { approval|null, committed, why }
export async function moneyStateFor(token, tabUrl, { keyHex, now = Date.now(), tabId = null } = {}) {
  const v = await verifyToken(token, keyHex, { now });
  if (!v.approval) return { approval: null, committed: false, why: v.why };
  const ap = v.approval;
  const host = hostOf(tabUrl);
  const hosted = !onSite(host, ap.site) && globalThis.__fastlinkCardMask.isHostedCheckout(host, ap.site);
  if (!hosted && !onSite(host, ap.site)) return { approval: null, committed: false, why: `the money approval (card ${ap.card}) is for ${ap.site}, not ${host || 'this tab'}` };
  const rec = (await usedAll())[ap.nonce];
  const st = useState(rec, now);
  if (st === 'spent') return { approval: null, committed: false, why: `the money approval for card ${ap.card} was already used` };
  if (st === 'committed' && rec.tabId != null && rec.tabId !== tabId) return { approval: null, committed: false, why: `the money approval for card ${ap.card} was already used in another tab (its follow-up steps pass only in the tab where it was paid)` };
  return { approval: { card: ap.card, amount: ap.amount, payee: ap.payee, site: ap.site, nonce: ap.nonce, exp: ap.exp }, committed: st === 'committed', why: null, ...(hosted ? { hosted: true } : {}) };
}

// A store's approval on its processor's checkout: every merchant shares that host, so before anything passes there (a
// step before the amount, or a frame that shows neither) the tab's TOP page must name the payee and show the amount.
async function hostedCheck(money, tab, deps) {
  if (!money.hosted || !money.approval || money.committed) return money;
  let s = null;
  try { s = await deps.probe(tab.id, { __money: money, shows: true }); } catch {}
  if (s?.payee === true && s?.amount === true) return money;
  const ap = money.approval;
  return { approval: null, committed: false, why: `the money approval (card ${ap.card}) is for ${ap.amount} to ${ap.payee} on ${ap.site}, and this ${hostOf(tab.url)} page does not show ${s?.payee ? 'that amount' : 'that payee'}` };
}

// Decide one call. deps: { config (callHooks moneyGuard: {keyHex} | null), getTab(tabId), probe(tabId, args) → page answer }
// → { args, after(result) } | { error, code, hint }
export async function moneyCall(action, rawArgs, deps) {
  const { __money, moneyApproval, ...args } = rawArgs || {};   // a caller never sets __money; the token is read here only
  const pass = { args, after: async () => {} };
  if (!deps.config) return pass;
  const needs = JUDGED.has(action) || action === 'fast_click_xy' || action === 'fast_evaluate'
    || (action === 'fast_type' && /[\r\n]/.test(String(args.text ?? '')));
  if (!needs) return pass;
  const tab = await deps.getTab(args.tabId);
  if (!tab?.id) return pass;   // the action itself reports the missing tab
  const money = await hostedCheck(await moneyStateFor(moneyApproval, tab.url, { keyHex: deps.config.keyHex, tabId: tab.id }), tab, deps);
  const after = async (r) => {
    const note = r && typeof r === 'object' ? r.moneyGuard : null;
    if (note && note.commit && money.approval) await markCommitted(money.approval, { tabId: tab.id });
  };

  if (action === 'fast_evaluate') {
    const p = await deps.probe(tab.id, { __money: money, what: 'fast_evaluate', pageOnly: true });
    if (p?.moneyPage === false) return pass;
    return {
      error: `fast_evaluate refused by the money guard: ${hostOf(tab.url) || 'this tab'} is a money page (a bank or payment site, or a page with an amount field and payment words), and page JavaScript can reach any control on it. Nothing was run.`,
      code: 'money_guard',
      hint: 'Read the page with fast_snapshot / fast_text. A money action is a fast_click on the element, and needs the owner\'s approval of that exact payment. If you were refused before, STOP and report to the owner.',
    };
  }
  if (action === 'fast_click_xy' || action === 'fast_type') {
    const probeArgs = action === 'fast_click_xy'
      ? { __money: money, x: Number(args.x), y: Number(args.y), what: 'fast_click_xy' }
      : { __money: money, key: 'Enter', what: 'fast_type (a newline is Enter)' };
    const p = await deps.probe(tab.id, probeArgs);
    if (!p || p.error) return { error: `${action} refused by the money guard: the page could not be checked (${p?.error || 'no answer'}). Nothing was done.`, code: 'money_guard' };
    if (p.refused) return p.refused;
    if (p.note) return { args, after: async (r) => { if (r && typeof r === 'object' && !r.error && p.note.commit && money.approval) await markCommitted(money.approval, { tabId: tab.id }); } };
    return pass;
  }
  // fast_click / fast_key_press: page.js judges the element it resolved
  return { args: { ...args, __money: money }, after };
}

// The Google Pay sheet (fast_click / fast_key_press with targetId, actions/sheet.js) pays and is not a page FastLink
// can judge element by element: with the guard on, acting on it needs this session's approval for the driven tab's
// site, and the first action commits it. → { args, after } | { error, code, hint }
export async function moneySheet(action, rawArgs, deps) {
  const { __money, moneyApproval, ...args } = rawArgs || {};
  const pass = { args, after: async () => {} };
  if (!deps.config || !['fast_click', 'fast_key_press', 'fast_type', 'fast_fill', 'fast_click_xy'].includes(action)) return pass;
  const tab = await deps.getTab(typeof args.tabId === 'number' ? args.tabId : undefined);
  const money = await hostedCheck(await moneyStateFor(moneyApproval, tab?.url || '', { keyHex: deps.config.keyHex, tabId: tab?.id ?? null }), tab, deps);
  if (!money.approval) {
    return { error: `${action} on the payment sheet refused by the money guard: ${money.why}. Nothing was done.`, code: 'money_guard',
      hint: 'STOP: report this to the owner and wait. A payment needs the owner\'s approval of that exact payment, given to the session when it starts.' };
  }
  return { args, after: async (r) => { if (r && !r.error) await markCommitted(money.approval, { tabId: tab?.id ?? null }); } };
}
