// paymentGate.js — the payment gate (docs/PAYMENT-GATE.md). With the gate ON, a checkout tab (a card field, or a
// payment provider's frame, in any of its documents) refuses card autofill, card fills, pay/submit clicks,
// coordinate clicks, key presses, screenshots and page JavaScript, unless the kit has a CONSUMED payment approval
// for the tab's domain. Fails closed: no policy token, kit unreachable or any unexpected answer = refused.
//
// The setting comes from the relay ('policy' frame, set by the kit) or, until one arrives, the default: ON for the
// Web Store copy or any desk-paired browser (relay account desk:<id>), OFF otherwise. Nothing in a tool call changes it.
// Card rules (what is a card field, a payment host, a pay control) are cardMask.js's.

import './cardMask.js';
const CM = globalThis.__fastlinkCardMask;

export const DESK_EXTENSION_ID = 'eiifomohibgelcdhadklpmdnoblpalde';
const POLICY_KEY = 'fastlink.paymentPolicy';
export const APPROVAL_TIMEOUT_MS = 5000;

// Actions refused outright on an unapproved checkout tab, and actions checked against their target in the page.
export const WHOLE_TAB = new Set(['fast_click_xy', 'fast_key_press', 'fast_screenshot', 'fast_evaluate']);
export const TARGETED = new Set(['fast_click', 'fast_fill', 'fast_select_option', 'fast_type']);

// ── policy ──────────────────────────────────────────────────────────────────
export function defaultPolicy(extensionId, relayUserId) {
  const desk = extensionId === DESK_EXTENSION_ID || String(relayUserId || '').startsWith('desk:');
  return { paymentGate: desk, kitUrl: null, gateToken: null, source: 'build' };
}
// A relay 'policy' frame → the stored policy, or null when the frame is malformed (ignored).
export function policyFromFrame(msg) {
  if (!msg || typeof msg.paymentGate !== 'boolean') return null;
  const kitUrl = typeof msg.kitUrl === 'string' && /^https:\/\/[^\s/]+/.test(msg.kitUrl) ? msg.kitUrl.replace(/\/+$/, '') : null;
  const gateToken = typeof msg.gateToken === 'string' && msg.gateToken.length >= 16 && msg.gateToken.length <= 512 ? msg.gateToken : null;
  return { paymentGate: msg.paymentGate, kitUrl, gateToken, source: 'relay' };
}
const sessionStore = () => { try { return chrome.storage.session; } catch { return null; } };
export async function getPolicy() {
  let stored = null;
  try { stored = (await sessionStore()?.get(POLICY_KEY))?.[POLICY_KEY] || null; } catch {}
  if (stored) return stored;
  let id = '', userId = null;
  try { id = chrome.runtime.id; } catch {}
  try { userId = (await chrome.storage.local.get('relayUserId'))?.relayUserId || null; } catch {}
  return defaultPolicy(id, userId);
}
export async function setPolicyFromRelay(msg) {
  const p = policyFromFrame(msg);
  if (!p) return false;
  try { await sessionStore()?.set({ [POLICY_KEY]: p }); } catch { return false; }
  approvals.clear();
  return true;
}

// ── approvals (kit) ─────────────────────────────────────────────────────────
const approvals = new Map();   // domain → valid_until (ms); only 200 answers, never past valid_until
// → { approved: true, until } | { approved: false, code, why }
export async function approvalFor(domain, policy, { fetchFn = fetch, now = Date.now } = {}) {
  const until = approvals.get(domain);
  if (until && until > now()) return { approved: true, until };
  approvals.delete(domain);
  if (!policy.kitUrl || !policy.gateToken) return { approved: false, code: 'payment_gate_unavailable', why: 'this browser has no payment-approval link to the kit yet' };
  let r;
  try {
    r = await fetchFn(`${policy.kitUrl}/desk/payments/consumed?domain=${encodeURIComponent(domain)}`, {
      headers: { authorization: `Bearer ${policy.gateToken}` }, signal: AbortSignal.timeout(APPROVAL_TIMEOUT_MS),
    });
  } catch (e) { return { approved: false, code: 'payment_gate_unavailable', why: `the kit did not answer (${e?.name === 'TimeoutError' ? 'timeout' : 'unreachable'})` }; }
  if (r.status === 404) return { approved: false, code: 'payment_gate', why: 'no consumed payment approval for this site' };
  if (r.status !== 200) return { approved: false, code: 'payment_gate_unavailable', why: `the kit answered ${r.status}` };
  let j = null;
  try { j = await r.json(); } catch {}
  const validMs = Number(j?.valid_until) * 1000;
  const sameSite = typeof j?.domain === 'string' && (domain === j.domain || domain.endsWith('.' + j.domain));
  if (!Number.isFinite(validMs) || validMs <= now() || !sameSite) return { approved: false, code: 'payment_gate_unavailable', why: 'the kit\'s answer did not cover this site' };
  approvals.set(domain, validMs);
  return { approved: true, until: validMs };
}
export function clearApprovals() { approvals.clear(); }

// ── checkout probe ──────────────────────────────────────────────────────────
// A payment provider's frame anywhere in the tab (webNavigation: no script needed, cross-origin included), or a card
// field in any document FastLink can read.
export async function tabIsCheckout(tabId, { executeMasked }) {
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    if ((frames || []).some((f) => f.frameId !== 0 && CM.isPaymentUrl(f.url))) return true;
  } catch {}
  try {
    const res = await executeMasked({ target: { tabId, allFrames: true }, world: 'ISOLATED', func: () => !!globalThis.__fastlinkCardMask?.docIsCheckout(document) });
    return (res || []).some((r) => r && r.result === true);
  } catch { return true; }   // a tab that cannot be read is treated as a checkout (fail closed)
}

const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } };
const refusal = (action, domain, a) => ({
  error: `${action} refused by the payment gate: ${a.why} (${domain || 'this tab'}). Nothing was done on the page.`,
  code: a.code, domain: domain || null,
  hint: `a card payment needs the owner's approval first (the payment tool's YES flow); once the kit has a consumed approval for ${domain || 'this site'}, card autofill and the pay button are allowed for 10 minutes. Shipping and contact fields, cart buttons and reading the page work without it.`,
});

// Decide one call. → { args } (to run, possibly with __gate for page.js / input.js) | { error, code, ... }.
// deps: { getTab(tabId) → tab, executeMasked, fetchFn?, now?, policy?, forceCheckout? (the Google Pay sheet: it pays) }
export async function gateCall(action, rawArgs, deps) {
  const { __gate, ...args } = rawArgs || {};   // a caller never sets the gate
  const companionShot = !!args.screenshot;
  if (!WHOLE_TAB.has(action) && !TARGETED.has(action) && !companionShot) return { args };
  const policy = deps.policy || await getPolicy();
  if (!policy.paymentGate) return { args };
  const tab = await deps.getTab(args.tabId);
  if (!tab?.id) return { args };   // the action itself reports the missing tab
  const domain = hostOf(tab.url);
  if (!deps.forceCheckout && !(await tabIsCheckout(tab.id, deps))) return { args };
  const a = await approvalFor(domain, policy, deps);
  if (a.approved) return { args };
  if (WHOLE_TAB.has(action)) return refusal(action, domain, a);
  const out = { ...args };
  if (companionShot) { delete out.screenshot; out.__gateNote = 'screenshot withheld: payment gate (checkout page, no approval)'; }
  if (TARGETED.has(action)) out.__gate = { block: true, domain, code: a.code, why: a.why };
  return { args: out };
}
