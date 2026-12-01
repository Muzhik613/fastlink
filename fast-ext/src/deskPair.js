// deskPair.js — desk pairing (docs/DESK-PAIRING.md §3). A Frondesk desk hands FastLink a signed one-time
// token two ways, and both end in claimDeskToken + the relay brought up live (`goLive`, background.js):
//   • a box: the kit writes it into Chrome policy (chrome.storage.managed `pairToken`). Each token's nonce is
//     tried once (recorded BEFORE the claim, so a bad token never loops); the kit retries with a fresh token.
//   • own PC / Mac: the relay's /pair/desk page sends it with chrome.runtime.sendMessage (externally_connectable,
//     relay origin only).
// A claim replaces any existing pairing: a desk browser is kit-owned. A failure is kept as
// deskPairError {message, at} in chrome.storage.local for the options page.

import { claimDeskToken, deskTokenNonce } from './relayClient.js';

export const RELAY_ORIGIN = 'https://relay.ytx.app';
const DESK_PAGE = /^https:\/\/relay\.ytx\.app\/pair\/desk(?:[/?#]|$)/;

// One claim at a time (worker start, policy change and a page hand-off can overlap).
let chain = Promise.resolve();
const serial = (fn) => { const run = chain.then(fn); chain = run.catch(() => {}); return run; };

// The policy's pairToken, or null (no policy / not a managed browser).
export async function managedPairToken() {
  try {
    const t = (await chrome.storage.managed.get('pairToken'))?.pairToken;
    return typeof t === 'string' && t ? t : null;
  } catch { return null; }
}

async function claimAndGoLive(t, goLive) {
  try {
    const { name } = await claimDeskToken(t);
    await goLive();
    return { ok: true, name };
  } catch (e) {
    const error = e?.message || String(e);
    await chrome.storage.local.set({ deskPairError: { message: error, at: Date.now() } });
    return { ok: false, error };
  }
}

export function pairFromManagedPolicy(goLive) {
  return serial(async () => {
    const t = await managedPairToken();
    if (!t) return { skipped: 'no_token' };
    const nonce = deskTokenNonce(t);
    if (!nonce) {
      const error = 'The desk pairing token in the browser policy is malformed.';
      await chrome.storage.local.set({ deskPairError: { message: error, at: Date.now() } });
      return { ok: false, error };
    }
    const { deskPairTried } = await chrome.storage.local.get('deskPairTried');
    if (deskPairTried === nonce) return { skipped: 'tried' };
    await chrome.storage.local.set({ deskPairTried: nonce });
    return claimAndGoLive(t, goLive);
  });
}

export function isDeskPairSender(sender) {
  return sender?.origin === RELAY_ORIGIN && DESK_PAGE.test(String(sender?.url || ''));
}

// onMessageExternal: null = not ours (no reply); otherwise a promise of the reply.
export function deskPairFromPage(msg, sender, goLive) {
  if (!isDeskPairSender(sender)) return null;
  if (msg?.type !== 'fastlink:desk-pair' || typeof msg.t !== 'string' || !msg.t) {
    return Promise.resolve({ ok: false, error: 'Unsupported message.' });
  }
  return serial(() => claimAndGoLive(msg.t, goLive));
}
