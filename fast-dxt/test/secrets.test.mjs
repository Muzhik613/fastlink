// node --test — secrets.js: the store, the seal to the browser (opened by the extension's own secretBox.js),
// and what reaches the relay when the helper or call.js is given a secretRef.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const dir = mkdtempSync(join(tmpdir(), 'fastlink-secrets-'));
process.env.FASTLINK_AGENT_FILE = join(dir, 'agent.json');
const SERVER = fileURLToPath(new URL('../server/index.js', import.meta.url));
const S = await import('../server/secrets.js');
const { createSecretBox } = await import('../../fast-ext/src/secretBox.js');
const PW = 'Tr0ub4dor&3 "ünï" pass';
const SITE = 'https://mychart.example.org';

const memBox = (now) => {
  let saved = null; const kv = {};
  return createSecretBox({ now, pairs: { get: async () => saved, put: async (p) => { saved = p; } }, store: { get: async (k) => ({ [k]: kv[k] && { ...kv[k] } }), set: async (o) => { Object.assign(kv, o); } } });
};
let box = memBox();
let old = false;
const seen = [];
const relay = createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const m = JSON.parse(body);
  res.setHeader('content-type', 'application/json');
  const reply = (o) => res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(o) }], _meta: { 'fastlink/browser': m.params.arguments?.browser || 'mac' } } }));
  if (m.method !== 'tools/call') return res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'fast_fill', inputSchema: { type: 'object', properties: { match: {}, fields: { description: 'f.' } } } }] } }));
  seen.push({ ...m.params, raw: body });
  if (m.params.name === 'fast_secret_key') return reply(old ? { error: 'Unknown action: fast_secret_key' } : await box.issue(m.params.arguments));
  reply({ verified: true, value: 'filled, 22 chars', tabId: 7 });
});
let base;
before(async () => {
  await new Promise((r) => relay.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${relay.address().port}`;
  writeFileSync(process.env.FASTLINK_AGENT_FILE, JSON.stringify({ relay: base, agentToken: 't' }), { mode: 0o600 });
});
after(() => { relay.close(); rmSync(dir, { recursive: true, force: true }); });

const cli = (args, input) => new Promise((resolve) => {
  const p = spawn(process.execPath, [SERVER, ...args], { env: process.env });
  let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  p.on('close', (code) => resolve({ code, out }));
  p.stdin.end(input ?? '');
});

test('secret set reads the value from stdin; files are 0600 and hold no plain value', async () => {
  const r = await cli(['secret', 'set', 'mychart', '--origin', `${SITE}/login`], PW + '\n');
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.out.includes(PW));
  const file = readFileSync(S.storePath(), 'utf8');
  assert.ok(!file.includes('Tr0ub'));
  for (const f of ['secrets.json', 'secrets.key']) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600);
  assert.deepEqual(S.listSecrets().map(({ name, kind, origins }) => ({ name, kind, origins })), [{ name: 'mychart', kind: 'password', origins: [SITE] }]);
  const list = await cli(['secret', 'list']);
  assert.match(list.out, /mychart\s+password\s+https:\/\/mychart\.example\.org/);
});

test('refused: value as an argument, http site, no site, empty value, bad kind', async () => {
  for (const [args, input, re] of [
    [['x', PW, '--origin', SITE], '', /never an argument/], [['x', '--origin', 'http://example.org'], 'v', /https/],
    [['x'], 'v', /--origin/], [['x', '--origin', SITE], '', /empty/], [['x', '--origin', SITE, '--kind', 'card'], 'v', /kind/],
  ]) { const r = await cli(['secret', 'set', ...args], input); assert.equal(r.code, 1); assert.match(r.out, re); assert.ok(!r.out.includes(PW)); }
});

const ask = async (a) => ({ body: await box.issue(a), browser: 'mac' });
test('single, fields and nested batch refs seal to the browser and open there', async () => {
  const one = await S.withSecrets('fast_fill', { match: 'Password', secretRef: 'mychart', browser: 'mac', lastBrowser: 'x' }, ask);
  assert.equal(one.browser, 'mac'); assert.ok(!('lastBrowser' in one) && !('secretRef' in one));
  assert.deepEqual(await box.open(one.secret), { value: PW, kind: 'password', origins: [SITE] });
  await assert.rejects(box.open(one.secret), /already used/);
  const args = { actions: [{ name: 'fast_fill', args: { fields: { User: 'a', Password: { secretRef: 'mychart' } } } }, { ifFound: 'x', then: [{ name: 'fast_fill', args: { match: 'p', secretRef: 'mychart' } }] }] };
  const b = await S.withSecrets('fast_batch', args, ask);
  assert.equal((await box.open(b.actions[0].args.fields.Password.secret)).value, PW);
  assert.equal((await box.open(b.actions[1].then[0].args.secret)).value, PW);
  assert.equal(args.actions[0].args.fields.Password.secretRef, 'mychart', 'the caller\'s args are untouched');
});

test('the relay cannot choose whose key is used: another or an unknown browser answering is refused', async () => {
  const as = (browser) => async (a) => ({ body: await memBox().issue(a), browser });
  const call = (extra) => ({ match: 'p', secretRef: 'mychart', ...extra });
  await assert.rejects(S.withSecrets('fast_fill', call({ browser: 'mac' }), as('mac-9')), /"mac-9" answered instead of "mac"/);
  await assert.rejects(S.withSecrets('fast_fill', call(), as('mac-9')), /name it in the call/);
  await assert.rejects(S.withSecrets('fast_fill', call(), as('__proto__')), /bad browser name/);
  await assert.rejects(S.withSecrets('fast_fill', call(), as('mac')), /different secret key/);
  const pins = JSON.parse(readFileSync(join(dir, 'browser-keys.json'), 'utf8'));
  assert.deepEqual(Object.keys(pins), ['mac']);
});

test('refs anywhere else are refused before anything is sent', async () => {
  const never = async () => { throw new Error('asked'); };
  for (const [n, a, re] of [
    ['fast_type', { secretRef: 'mychart' }, /only in fast_fill/], ['fast_evaluate', { fn: 'x', args: [{ secretRef: 'mychart' }] }, /only in fast_fill/],
    ['fast_batch', { actions: [{ name: 'fast_type', args: { text: { secretRef: 'mychart' } } }] }, /only in fast_fill/],
    ['fast_fill', { match: 'p', value: 'v', secretRef: 'mychart' }, /alone/], ['fast_fill', { match: 'p', append: true, secretRef: 'mychart' }, /alone/],
    ['fast_fill', { match: 'p', secretRef: 'nope' }, /no secret named "nope".*mychart/], ['fast_fill', { match: 'p', secretRef: 'constructor' }, /no secret named/],
  ]) await assert.rejects(S.withSecrets(n, a, never), re);
  const same = { text: 'hi' };
  assert.equal(await S.withSecrets('fast_type', same, never), same);
});

test('editing the file cannot rebind a secret; a file others can read is refused', async () => {
  const good = readFileSync(S.storePath(), 'utf8');
  writeFileSync(S.storePath(), good.replace(SITE, 'https://evil.example'));
  await assert.rejects(S.withSecrets('fast_fill', { match: 'p', secretRef: 'mychart' }, ask), /cannot be opened/);
  writeFileSync(S.storePath(), good);
  chmodSync(S.storePath(), 0o644);
  await assert.rejects(S.withSecrets('fast_fill', { match: 'p', secretRef: 'mychart' }, ask), /readable by other users/);
  chmodSync(S.storePath(), 0o600);
});

test('a tampered or late envelope does not open', async () => {
  let t = 1000; const b = memBox(() => t);
  const { key, challenges } = await b.issue({ count: 2 });
  const sec = { value: PW, kind: 'password', origins: [SITE] };
  const env = await S.sealSecret(sec, key, challenges[0]);
  await assert.rejects(b.open({ ...env, ct: env.ct.slice(0, -4) + 'AAAA' }), /could not be opened/);
  const late = await S.sealSecret(sec, key, challenges[1]);
  t += 6 * 60_000;
  await assert.rejects(b.open(late), /expired/);
});

test('through a real helper: the relay sees ciphertext only; a changed browser key is refused', async () => {
  const p = spawn(process.execPath, [SERVER], { env: process.env, stdio: ['pipe', 'pipe', 'ignore'] });
  const waits = new Map(); let n = 0;
  createInterface({ input: p.stdout }).on('line', (l) => { const m = JSON.parse(l); waits.get(m.id)?.(m.result); });
  const rpc = (method, params) => new Promise((r) => { waits.set(++n, r); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); });
  const fill = () => rpc('tools/call', { name: 'fast_fill', arguments: { browser: 'mac', match: 'Password', secretRef: 'mychart' } });
  try {
    const { tools } = await rpc('tools/list', {});
    const props = tools.find((t) => t.name === 'fast_fill').inputSchema.properties;
    assert.ok(props.secretRef); assert.match(props.fields.description, /secretRef/);
    seen.length = 0;
    const r = await fill();
    assert.match(r.content[0].text, /filled, 22 chars/);
    assert.deepEqual(seen.map((c) => c.name), ['fast_secret_key', 'fast_fill']);
    assert.ok(!seen.some((c) => c.raw.includes('Tr0ub') || c.raw.includes('mychart')));
    assert.equal((await box.open(seen[1].arguments.secret)).value, PW);
    box = memBox(); seen.length = 0;
    assert.match((await fill()).content[0].text, /different secret key.*secret trust mac/);
    assert.deepEqual(seen.map((c) => c.name), ['fast_secret_key']);
    assert.equal((await cli(['secret', 'trust', 'mac'])).code, 0);
    assert.match((await fill()).content[0].text, /filled/);
    old = true;
    assert.match((await fill()).content[0].text, /too old for secretRef/);
    old = false;
    assert.ok(!readFileSync(join(dir, 'helper.log'), 'utf8').includes('Tr0ub'));
  } finally { p.kill(); }
});

test('call.js scripts take secretRef too', async () => {
  const { connect } = await import('../server/call.js');
  const fl = await connect({ browser: 'mac', client: 't' });
  seen.length = 0;
  assert.equal((await fl.call('fast_fill', { tabId: 7, match: 'Password', secretRef: 'mychart' })).result.verified, true);
  assert.equal((await box.open(seen.at(-1).arguments.secret)).value, PW);
  assert.match((await fl.call('fast_type', { tabId: 7, secretRef: 'mychart' })).error, /only in fast_fill/);
});

test('secret rm', async () => {
  assert.equal((await cli(['secret', 'rm', 'mychart'])).code, 0);
  assert.equal((await cli(['secret', 'rm', 'mychart'])).code, 1);
});
