// fb#45: every call frame names its MCP session (`owner`), and a session's end notification is
// broadcast to the account's browsers, which close the tabs that session opened (fast-ext sessionTabs.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeRelay, fakeSocket, reply, tick } from './helpers.mjs';

const { handleMcpRequest, SESSION_END_METHOD } = await import('../src/mcp.js');

async function post(r, rpc, sid) {
  const req = new Request('https://relay.test/__mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer fla_test', ...(sid ? { 'mcp-session-id': sid } : {}) },
    body: JSON.stringify(rpc),
  });
  return handleMcpRequest(req, r);
}

async function init(r) {
  const res = await post(r, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'fastlink-helper@test', version: '2.0.4' } } });
  const sid = res.headers.get('mcp-session-id');
  assert.ok(sid, 'initialize mints a session id');
  return sid;
}

async function callTool(r, sockets, sid, name, args) {
  const before = sockets.map((s) => s.sent.length);
  const p = post(r, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }, sid);
  let ws;
  for (let i = 0; i < 200 && !ws; i++) { await tick(); ws = sockets.find((s, k) => s.sent.length > before[k] && s.lastCall()); }
  assert.ok(ws, 'no call was sent');
  const call = ws.lastCall();
  await reply(r, ws, call.id, { result: { ok: true, tabId: 9 }, tabId: 9, origin: 'https://x.test' });
  await p;
  return call;
}

test('a call frame carries its session as owner; two sessions get two owners', async () => {
  const a = fakeSocket('tokA');
  const { r } = await makeRelay({ devices: [{ name: 'mac', token: 'tokA' }], sockets: [a] });
  const s1 = await init(r);
  const s2 = await init(r);
  assert.notEqual(s1, s2);
  const c1 = await callTool(r, [a], s1, 'fast_tab', { url: 'https://x.test', keep: true });
  const c2 = await callTool(r, [a], s2, 'fast_snapshot', { tabId: 9 });
  assert.equal(c1.owner, s1);
  assert.equal(c2.owner, s2);
  assert.equal(c1.args.keep, true, 'keep reaches the extension');
  assert.equal('browser' in c1.args, false);
});

test('session end: every browser of the account gets {type:session_end, owner}; no reply body', async () => {
  const a = fakeSocket('tokA'); const b = fakeSocket('tokB');
  const { r } = await makeRelay({ devices: [{ name: 'mac', token: 'tokA' }, { name: 'pc', token: 'tokB' }], sockets: [a, b] });
  const sid = await init(r);
  const res = await post(r, { jsonrpc: '2.0', method: SESSION_END_METHOD }, sid);
  assert.equal(res.status, 202);
  for (const ws of [a, b]) assert.deepEqual(ws.sent.filter((m) => m.type === 'session_end'), [{ type: 'session_end', owner: sid }]);
});

test('session end without its own Mcp-Session-Id ends nothing (never a sibling session by token)', async () => {
  const a = fakeSocket('tokA');
  const { r } = await makeRelay({ devices: [{ name: 'mac', token: 'tokA' }], sockets: [a] });
  await init(r);
  await post(r, { jsonrpc: '2.0', method: SESSION_END_METHOD });
  await post(r, { jsonrpc: '2.0', method: SESSION_END_METHOD }, 'not-a-real-session-id');
  assert.equal(a.sent.filter((m) => m.type === 'session_end').length, 0);
});

test('a long session pushed out of the trace ring by 25 newer ones keeps its own owner id', async () => {
  const a = fakeSocket('tokA');
  const { r } = await makeRelay({ devices: [{ name: 'mac', token: 'tokA' }], sockets: [a] });
  const wa = await init(r);
  assert.equal((await callTool(r, [a], wa, 'fast_switch', { match: 'whatsapp' })).owner, wa);
  // a machine that starts a helper every few seconds on the same agent token
  for (let i = 0; i < 25; i++) { await init(r); for (let k = 0; k < 5; k++) await tick(); }
  for (const [step, args] of [['fast_fill', { match: 'Type a message', value: 'hi' }], ['fast_click', { text: 'Send' }], ['fast_type', { text: 'x' }], ['fast_key_press', { key: 'Enter' }]]) {
    assert.equal((await callTool(r, [a], wa, step, { tabId: 9, ...args })).owner, wa, `${step}: never a newer sibling's id`);
  }
});
