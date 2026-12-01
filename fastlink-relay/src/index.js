// src/index.js — FastLink Relay Worker entry (relay-core)
//
// The default export is the @cloudflare/workers-oauth-provider OAuthProvider.
// It splits traffic two ways:
//   • apiRoute '/mcp'  → OAuth-protected. The provider validates the Bearer
//     access token, attaches the grant's props (set at completeAuthorization)
//     to the api handler, and calls FastlinkApiHandler below.
//   • everything else  → the defaultHandler from auth.js (owns /authorize,
//     /oauth/*, /pair/*, and the /ext WebSocket upgrade).
//
// Identity → routing: the OAuth grant carries `props.userId`. That userId names
// the Durable Object (`idFromName(userId)`), and there is exactly ONE DO per
// user. The same userId is what the extension's device token resolves to on the
// /ext upgrade (see auth.js), so the MCP side and the browser side meet at the
// same DO. Strict per-tenant isolation is structural: an MCP grant can only ever
// address its own DO.
//
// AGENT TOKENS (docs/PIN-REDESIGN.md §4): the fast-dxt helper authenticates to
// /mcp with `Bearer fla_…` (minted once per machine by /agent/pair). The
// provider calls resolveExternalToken for any bearer it doesn't know; we map an
// fla_ token → agents row → { userId } props, so it lands in FastlinkApiHandler
// exactly like an OAuth grant. resolveExternalToken only runs for the apiRoute,
// so an agent token can reach /mcp and nothing else.
//
// See SPEC.md §3a.

import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { makeDefaultHandler, registerRateLimit } from './auth.js'; // oauth owns this: /authorize,/oauth/*,/pair/*,/agent/pair,/ext
import { lookupAgent, pruneOld } from './db.js';

// The Durable Object class MUST be exported from the Worker's main module so the
// runtime can construct it for the USER_RELAY binding.
export { UserRelay } from './userRelay.js';

// API handler for '/mcp'. By the time this runs, the OAuthProvider has already
// validated the Bearer token and exposed the grant's encrypted props. We trust
// `ctx.props.userId` (set by auth.js at completeAuthorization). All this handler
// does is resolve the caller's DO and forward the raw MCP POST to it, tagging the
// path as '/__mcp' so the DO routes it to its MCP handler.
export class FastlinkApiHandler extends WorkerEntrypoint {
  async fetch(request) {
    const { env } = this;

    // CORS for the browser MCP client (claude.ai web). ALLOWED_ORIGINS is a
    // comma-separated allowlist (infra-docs sets it, default "https://claude.ai").
    const cors = corsHeaders(request.headers.get('Origin'), env.ALLOWED_ORIGINS);
    // Preflight: answer here if it reaches us. NOTE: a CORS preflight carries no
    // Authorization header, so if the OAuthProvider rejects unauthenticated
    // requests to the '/mcp' apiRoute BEFORE this handler runs, the preflight must
    // instead be answered by oauth's defaultHandler — flagged to oauth/integrator.
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    // Library convention: props land on ctx.props for a WorkerEntrypoint api
    // handler. Fall back to this.props defensively across library versions.
    const userId = this.ctx?.props?.userId ?? this.props?.userId;
    if (!userId) return withCors(new Response('no userId in OAuth grant', { status: 401 }), cors);

    // STALE-TOKEN GUARD: an access token minted under a PREVIOUS identity mode
    // (e.g. a 'shared'-mode "owner" token surviving a switch to 'google') still
    // authenticates — its grant is intact — but its props.userId names a DO the
    // re-paired extension no longer attaches to, so claude.ai would silently drive
    // an EMPTY DO ("not connecting"). Detect that and 401 invalid_token so claude.ai
    // re-authorizes under the current mode (landing on the same DO as the extension)
    // instead of failing silently. New tokens carry an `idm` stamp (set in
    // completeOAuth); legacy unstamped tokens fall back to a userId-shape check.
    const stampedMode = this.ctx?.props?.idm ?? this.props?.idm;
    if (!identityTokenCurrent(env, String(userId), stampedMode)) {
      return withCors(staleTokenResponse(), cors);
    }

    const stub = env.USER_RELAY.get(env.USER_RELAY.idFromName(String(userId)));

    // Rewrite the path to the DO's internal MCP route, preserving method + body.
    const url = new URL(request.url);
    url.pathname = '/__mcp';
    const fwd = new Request(url, request);
    // Pass the resolved identity through so the DO can label status/audit. The DO
    // never trusts this for isolation (that's the idFromName keying above) — it's
    // purely informational.
    try { fwd.headers.set('X-Fastlink-User-Id', String(userId)); } catch { /* immutable headers — non-fatal */ }
    // Who is calling: a paired machine helper ('agent') or an OAuth connector. ALWAYS set
    // here (overwriting anything the client sent): sealed calls trust it (mcp.js sealedCall).
    const isAgent = (this.ctx?.props?.agent ?? this.props?.agent) === true;
    fwd.headers.set('X-Fastlink-Caller', isAgent ? 'agent' : 'oauth'); // must not fail silently: a client-sent value would survive
    // A service token limited to some browsers (agents.browsers). ALWAYS set or removed here,
    // never taken from the client; mcp.js refuses any other browser.
    const scope = this.ctx?.props?.browsers ?? this.props?.browsers;
    if (isAgent && Array.isArray(scope)) fwd.headers.set('X-Fastlink-Browsers', JSON.stringify(scope));
    else fwd.headers.delete('X-Fastlink-Browsers');
    // Origins where this token may use fast_fetch (agents.fetch_origins); same rule: set here or removed.
    const fo = this.ctx?.props?.fetchOrigins ?? this.props?.fetchOrigins;
    if (isAgent && Array.isArray(fo) && fo.length) fwd.headers.set('X-Fastlink-Fetch-Origins', JSON.stringify(fo));
    else fwd.headers.delete('X-Fastlink-Fetch-Origins');
    // Tools this token may list and call (agents.tools); same rule: set here or removed.
    const tl = this.ctx?.props?.tools ?? this.props?.tools;
    if (isAgent && Array.isArray(tl)) fwd.headers.set('X-Fastlink-Tools', JSON.stringify(tl));
    else fwd.headers.delete('X-Fastlink-Tools');
    // Page origins this token may act on (agents.origins); same rule: set here or removed.
    const po = this.ctx?.props?.origins ?? this.props?.origins;
    if (isAgent && Array.isArray(po)) fwd.headers.set('X-Fastlink-Origins', JSON.stringify(po));
    else fwd.headers.delete('X-Fastlink-Origins');
    return withCors(await forwardMcp(env, String(userId), stub, fwd), cors);
  }
}

// Tools that only read: repeating one after a relay restart changes nothing.
const READ_ONLY_TOOLS = new Set(['fast_watch_read', 'fast_status', 'fast_list', 'fast_snapshot', 'fast_text', 'fast_screenshot', 'fast_frame_read']);

// A JSON-RPC message that is safe to send again (it can't have acted in a browser twice).
export function mcpRetrySafe(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false;
  if (msg.method === 'tools/call') return READ_ONLY_TOOLS.has(msg.params?.name);
  return typeof msg.method === 'string';   // initialize, tools/list, notifications, ping
}

// The answer for a call the relay lost when the user's Durable Object restarted (a deploy,
// a Cloudflare runtime restart, a log tail attaching). Without it the throw is a bare
// Cloudflare 1101 page. A tool call gets a tool error the client can read; others a JSON-RPC error.
export function restartedReply(msg, retried) {
  const text = retried
    ? 'The FastLink relay restarted twice during this call. Call it again.'
    : 'The FastLink relay restarted during this call, so it may or may not have run in the browser. Check the page before repeating an action.';
  const id = msg && typeof msg === 'object' && 'id' in msg ? msg.id : null;
  const body = msg?.method === 'tools/call'
    ? { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: true, relayRestarted: true } }
    : { jsonrpc: '2.0', id, error: { code: -32603, message: text, data: { relayRestarted: true } } };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

// Forward one /mcp request to the user's DO. A DO reset throws here (retryable); a
// read-only call is sent once more to a fresh stub, anything else answers "restarted".
export async function forwardMcp(env, userId, stub, fwd) {
  const raw = fwd.method === 'POST' ? await fwd.text() : null;
  const make = () => new Request(fwd.url, { method: fwd.method, headers: fwd.headers, body: raw });
  try {
    return await stub.fetch(make());
  } catch (err) {
    let msg = null;
    try { msg = raw ? JSON.parse(raw) : null; } catch { /* not JSON */ }
    console.log(JSON.stringify({ do_reset: String(err?.message || err).slice(0, 200), retryable: !!err?.retryable, method: msg?.method || null, tool: msg?.params?.name || null }));
    if (!err?.retryable || !mcpRetrySafe(msg)) return restartedReply(msg, false);
    try {
      return await env.USER_RELAY.get(env.USER_RELAY.idFromName(userId)).fetch(make());
    } catch {
      return restartedReply(msg, true);
    }
  }
}

// Bearer fla_… → { props: { userId } } | null. Agent tokens carry no `idm`
// stamp, so the userId-shape check in identityTokenCurrent still rejects an
// agent paired under a previous identity mode.
export async function resolveAgentToken({ token, env }) {
  if (typeof token !== 'string' || !token.startsWith('fla_') || !env.DB) return null;
  const agent = await lookupAgent(env.DB, token);
  if (!agent || agent.revoked) return null;
  return { props: { userId: String(agent.userId), agent: true, ...(agent.browsers ? { browsers: agent.browsers } : {}), ...(agent.fetchOrigins ? { fetchOrigins: agent.fetchOrigins } : {}), ...(agent.tools ? { tools: agent.tools } : {}), ...(agent.origins ? { origins: agent.origins } : {}) } };
}

// Identity-mode reader (mirrors auth.js identityMode / userRelay.#identityMode so
// index.js stays decoupled from the auth handler module). 'magiclink' aliases 'magic'.
function identityMode(env) {
  const raw = env.IDENTITY_MODE || (env.UPSTREAM_OAUTH_CLIENT_ID ? 'google' : 'shared');
  return raw === 'magiclink' ? 'magic' : raw;
}

// Is an MCP access token's identity still valid under the relay's CURRENT mode?
//   - Tokens minted after the stamp landed carry `idm` (the mode they were minted
//     under): authoritative — must equal the current mode.
//   - Legacy unstamped tokens fall back to a userId-SHAPE check against the current
//     mode (each mode produces a structurally distinct userId), which is enough to
//     catch a cross-mode orphan like a shared-mode "owner" token under google mode.
// Conservative by design: an UNKNOWN/custom mode is never second-guessed (returns
// true), so this can only reject a token that is provably from a different mode.
export function identityTokenCurrent(env, userId, stampedMode) {
  const mode = identityMode(env);
  if (stampedMode) return stampedMode === mode;
  // A desk account (src/desk.js) comes from a kit-signed token, not a sign-in mode: valid in every mode.
  if (/^desk:[A-Za-z0-9_-]{1,64}$/.test(userId)) return true;
  switch (mode) {
    case 'google': return /^\d{1,32}$/.test(userId);     // Google `sub` is a numeric string
    case 'magic':  return /^[0-9a-f]{64}$/.test(userId); // sha256(email) hex
    case 'shared': return userId === (env.SHARED_USER_ID || 'shared-user');
    default:       return true;                          // unknown mode → don't block
  }
}

// 401 invalid_token (RFC 6750) telling the MCP client the grant is no longer valid
// so it re-authorizes. The JSON body is human-readable for the claude.ai UI.
function staleTokenResponse() {
  return new Response(
    JSON.stringify({
      error: 'invalid_token',
      error_description:
        'This FastLink connection was authorized under a previous sign-in mode and is no longer valid. Remove and re-add the FastLink connector in claude.ai to reconnect.',
    }),
    {
      status: 401,
      headers: {
        'content-type': 'application/json',
        'WWW-Authenticate':
          'Bearer error="invalid_token", error_description="re-authorization required"',
      },
    }
  );
}

// Build CORS headers, echoing the request Origin only if it's in the allowlist.
function corsHeaders(origin, allowed) {
  const list = (allowed || 'https://claude.ai').split(',').map((s) => s.trim()).filter(Boolean);
  const allow = origin && (list.includes('*') || list.includes(origin)) ? origin : (list[0] || '');
  const h = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id',
    // Streamable HTTP: the browser MCP client can only echo the session id we mint
    // at initialize (mcp.js traceHeaders) if it's allowed to READ the header.
    'Access-Control-Expose-Headers': 'mcp-session-id',
    'Access-Control-Max-Age': '86400',
  };
  if (allow) { h['Access-Control-Allow-Origin'] = allow; h.Vary = 'Origin'; }
  return h;
}

// Return a copy of `res` with the CORS headers merged in (Response from a DO stub
// has immutable headers, so we rebuild it).
function withCors(res, cors) {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
  return out;
}

const oauthProvider = new OAuthProvider({
  apiRoute: '/mcp',
  apiHandler: FastlinkApiHandler,
  defaultHandler: makeDefaultHandler(), // { fetch(request, env, ctx) }
  authorizeEndpoint: '/authorize',
  tokenEndpoint: '/oauth/token',
  clientRegistrationEndpoint: '/oauth/register', // claude.ai dynamic-registers here
  scopesSupported: ['browser.drive'],
  accessTokenTTL: 3600,
  // Lib defaults (30d refresh grant fixed at creation, 90d DCR client) forced re-sign-in
  // monthly ("Grant not found"). 1y grant; explicit undefined = client never expires (0 is invalid).
  refreshTokenTTL: 365 * 24 * 3600,
  clientRegistrationTTL: undefined,
  // OAuth 2.1: reject the `plain` PKCE method, require S256. The library defaults
  // this true (accepts plain) for backwards-compat; plain offers no cryptographic
  // protection, so we pin S256-only before any stranger connects (audit M1).
  allowPlainPKCE: false,
  resolveExternalToken: resolveAgentToken,
});

// CORS-preflight shim (security audit S2 / task #11). claude.ai web is a browser
// MCP client, so it sends an UNAUTHENTICATED OPTIONS preflight to /mcp before the
// real POST. The OAuthProvider treats /mcp as a token-protected apiRoute and would
// 401 that preflight before FastlinkApiHandler runs (the library only auto-answers
// CORS for its OWN endpoints — token/register/metadata — not the app's apiRoute),
// breaking the browser connector. So we answer the /mcp preflight HERE, before the
// provider sees it — no auth required, just the CORS headers the browser needs.
// Everything else passes straight through to the OAuthProvider unchanged.
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS' && url.pathname === '/mcp') {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(request.headers.get('Origin'), env.ALLOWED_ORIGINS),
      });
    }
    // M2: the library's /oauth/register (open Dynamic Client Registration, required
    // for claude.ai) is an unauthenticated write surface — rate-limit it by IP
    // BEFORE the OAuthProvider handles it. Fails open if the limiter DB errors.
    if (request.method === 'POST' && url.pathname === '/oauth/register') {
      const rl = await registerRateLimit(env, request);
      if (!rl.allowed) {
        return new Response(JSON.stringify({ error: 'rate_limited' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': String(rl.retryAfterSec) },
        });
      }
    }
    return oauthProvider.fetch(request, env, ctx);
  },
  // Daily retention job (wrangler.toml [triggers]): activity log older than 30 days and
  // expired pairing codes are deleted (the privacy policy states this period).
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(pruneOld(env.DB));
  },
};
