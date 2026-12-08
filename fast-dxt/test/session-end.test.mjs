// node --test — fb#45: a helper whose MCP client goes away ends its relay session, so the browser
// closes the tabs that session opened. Real helper process, fake relay over HTTP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const SERVER = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'index.js');

function fakeRelay() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const msg = JSON.parse(body || '{}');
      seen.push({ method: msg.method, sid: req.headers['mcp-session-id'] || null });
      if (msg.id === undefined) { res.writeHead(202); return res.end(); }
      const result = msg.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: { tools: {} } } : {};
      res.writeHead(200, { 'content-type': 'application/json', ...(msg.method === 'initialize' ? { 'mcp-session-id': 'sess-abc' } : {}) });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, seen, url: `http://127.0.0.1:${srv.address().port}` })));
}

function startHelper(relayUrl) {
  const dir = mkdtempSync(join(tmpdir(), 'fl-session-end-'));
  const agentFile = join(dir, 'agent.json');
  writeFileSync(agentFile, JSON.stringify({ relay: relayUrl, agentToken: 'fla_test', name: 'test' }));
  const p = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, FASTLINK_AGENT_FILE: agentFile, FASTLINK_LOG_FILE: join(dir, 'helper.log') } });
  const lines = [];
  let buf = '';
  p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  const exited = new Promise((r) => p.on('exit', r));
  return { p, lines, exited };
}

const until = async (fn, ms = 5000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await new Promise((r) => setTimeout(r, 50)); } return fn(); };

test('stdin closing ends the relay session (with its own session id), then the helper exits', async (t) => {
  const relay = await fakeRelay();
  t.after(() => relay.srv.close());
  const h = startHelper(relay.url);
  h.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'claude-code', version: 'x' } } }) + '\n');
  assert.ok(await until(() => h.lines.some((l) => l.id === 1)), 'initialize answered');
  h.p.stdin.end();
  await h.exited;
  const end = relay.seen.find((s) => s.method === 'notifications/fastlink/session_end');
  assert.ok(end, `no session_end reached the relay: ${JSON.stringify(relay.seen)}`);
  assert.equal(end.sid, 'sess-abc');
});

test('a helper that never opened a relay session exits without calling the relay', async (t) => {
  const relay = await fakeRelay();
  t.after(() => relay.srv.close());
  const h = startHelper(relay.url);
  h.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n');
  assert.ok(await until(() => h.lines.some((l) => l.id === 1)));
  h.p.stdin.end();
  await h.exited;
  assert.deepEqual(relay.seen, []);
});

test('a dead relay never holds the exit (capped)', async () => {
  const h = startHelper('http://127.0.0.1:9');   // nothing listens: initialize fails fast, no session
  h.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  assert.ok(await until(() => h.lines.some((l) => l.id === 1)));
  const t0 = Date.now();
  h.p.stdin.end();
  await h.exited;
  assert.ok(Date.now() - t0 < 3000, 'exit was held');
});
