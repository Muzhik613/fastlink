// Desk pairing (docs/DESK-PAIRING.md): kit-signed tokens, claim, page, agent collect, kit browsers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { fakeD1 } from './helpers.mjs';
import { makeDefaultHandler } from '../src/auth.js';
import { lookupAgent } from '../src/db.js';

const SECRET = 'pair-secret-for-tests-0123456789';
const KIT = 'kit-secret-for-tests';
const b64u = (buf) => Buffer.from(buf).toString('base64url');

function mint({ deskId = 'desk1', exp = Math.floor(Date.now() / 1000) + 300, nonce = b64u(randomBytes(16)), name, secret = SECRET } = {}) {
  const body = b64u(JSON.stringify({ deskId, exp, nonce, ...(name !== undefined ? { name } : {}) }));
  return { t: body + '.' + b64u(createHmac('sha256', secret).update(body).digest()), nonce };
}
const proof = (nonce, secret = SECRET) => b64u(createHmac('sha256', secret).update('agent:' + nonce).digest());

function env(db, { status, extra = {} } = {}) {
  const seen = [];
  return {
    seen,
    DB: db,
    IDENTITY_MODE: 'shared',
    RELAY_BASE: 'https://relay.test',
    EXTENSION_ID: 'ockcjadbkdfgfllidpcoamcepahfmlpf',
    RELAY_PAIR_SECRET: SECRET,
    RELAY_KIT_SECRET: KIT,
    USER_RELAY: {
      idFromName: (n) => `id:${n}`,
      get: (id) => ({
        fetch: async (req) => {
          const path = new URL(req.url).pathname;
          seen.push({ id, path, token: new URL(req.url).searchParams.get('token') });
          if (path === '/__mcp') {
            if (status instanceof Error) throw status;
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(status) }] } }));
          }
          return new Response('ok');
        },
      }),
    },
    ...extra,
  };
}

const call = (e, path, init = {}) => makeDefaultHandler().fetch(new Request('https://relay.test' + path, init), e, {});
const claim = (e, t) => call(e, '/pair/desk/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ t }) });
const agent = (e, nonce, k, name = 'box1') => call(e, `/pair/desk/${nonce}/agent?${k != null ? `k=${k}&` : ''}name=${name}`);
const browsers = (e, deskId, auth = `Bearer ${KIT}`) => call(e, `/svc/desk/${deskId}/browsers`, { headers: auth ? { authorization: auth } : {} });
const devices = (db, userId) => db.raw.prepare('SELECT device_token, label, revoked FROM devices WHERE user_id = ? ORDER BY created_at, rowid').all(userId).map((r) => ({ ...r }));

test('good claim: desk account, named device, wss url', async () => {
  const db = fakeD1();
  const e = env(db);
  const { t } = mint({ name: 'front' });
  const res = await claim(e, t);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.userId, 'desk:desk1');
  assert.equal(body.name, 'front');
  assert.equal(body.wssUrl, 'wss://relay.test/ext');
  assert.ok(body.deviceToken.length >= 40);
  assert.deepEqual(devices(db, 'desk:desk1').map((d) => [d.label, d.revoked]), [['front', 0]]);
  // default name
  const r2 = await (await claim(e, mint({ deskId: 'desk2' }).t)).json();
  assert.equal(r2.name, 'assistant');
});

test('bad signature 401, malformed 400, expired 410, too-far exp 400, reused 409', async () => {
  const db = fakeD1();
  const e = env(db);
  assert.equal((await claim(e, mint({ secret: 'other-secret' }).t)).status, 401);
  assert.equal((await claim(e, 'not-a-token')).status, 400);
  assert.equal((await claim(e, mint({ deskId: 'bad id!' }).t)).status, 400);
  assert.equal((await claim(e, mint({ name: 'default' }).t)).status, 400);
  assert.equal((await claim(e, mint({ exp: Math.floor(Date.now() / 1000) - 120 }).t)).status, 410);
  assert.equal((await claim(e, mint({ exp: Math.floor(Date.now() / 1000) + 3600 }).t)).status, 400);
  const { t } = mint();
  assert.equal((await claim(e, t)).status, 200);
  const again = await claim(e, t);
  assert.equal(again.status, 409);
  assert.equal((await again.json()).error, 'used');
  assert.equal(devices(db, 'desk:desk1').length, 1);
});

test('missing secret: claim 503', async () => {
  const e = env(fakeD1(), { extra: { RELAY_PAIR_SECRET: undefined } });
  assert.equal((await claim(e, mint().t)).status, 503);
});

test('same name: the old browser is revoked (and its socket closed), the new one takes the name', async () => {
  const db = fakeD1();
  const e = env(db);
  const first = await (await claim(e, mint().t)).json();
  const second = await (await claim(e, mint().t)).json();
  assert.equal(second.name, 'assistant');
  const rows = devices(db, 'desk:desk1');
  assert.deepEqual(rows.map((r) => [r.device_token === first.deviceToken, r.label, r.revoked]), [[true, 'assistant', 1], [false, 'assistant', 0]]);
  assert.ok(e.seen.some((s) => s.path === '/__revoke' && s.token === first.deviceToken && s.id === 'id:desk:desk1'));
  // another name in the same desk is untouched
  await claim(e, mint({ name: 'second' }).t);
  assert.equal(devices(db, 'desk:desk1').filter((r) => !r.revoked).length, 2);
});

test('agent collect: proof required, pending → 200 once → 410', async () => {
  const db = fakeD1();
  const e = env(db);
  const { t, nonce } = mint();
  assert.equal((await agent(e, nonce, null)).status, 401);
  const wrong = await agent(e, nonce, proof(nonce, 'other-secret'));
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.json()).error, 'bad_proof');
  assert.equal((await agent(e, nonce, proof(mint().nonce))).status, 401);   // a proof for another nonce

  const k = proof(nonce);
  const p = await agent(e, nonce, k);
  assert.equal(p.status, 202);
  assert.deepEqual(await p.json(), { pending: true });

  assert.equal((await claim(e, t)).status, 200);
  const ok = await agent(e, nonce, k);
  assert.equal(ok.status, 200);
  const { agentToken } = await ok.json();
  assert.match(agentToken, /^fla_/);
  const a = await lookupAgent(db, agentToken);
  assert.equal(a.userId, 'desk:desk1');
  assert.equal(a.label, 'box1');
  assert.equal((await agent(e, nonce, k)).status, 410);
});

test('agent collect: 410 more than 15 min after the claim; malformed nonce 404', async () => {
  const db = fakeD1();
  const e = env(db);
  const { t, nonce } = mint();
  await claim(e, t);
  db.raw.prepare('UPDATE desk_pair_nonces SET claimed_at = ? WHERE nonce = ?').run(Date.now() - 16 * 60_000, nonce);
  assert.equal((await agent(e, nonce, proof(nonce))).status, 410);
  assert.equal((await agent(e, 'short', proof('short'))).status, 404);
});

test('svc browsers: kit auth, unknown desk, DO state, devices-table fallback', async () => {
  const db = fakeD1();
  const status = { browsers: [{ name: 'assistant', connected: true, lastSeen: 123, version: '0.4.52', secure: true }] };
  const e = env(db, { status });
  assert.equal((await browsers(e, 'desk1', null)).status, 401);
  assert.equal((await browsers(e, 'desk1', 'Bearer wrong')).status, 401);
  const unknown = await browsers(e, 'desk1');
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: 'unknown_desk' });

  await claim(e, mint().t);
  const live = await browsers(e, 'desk1');
  assert.equal(live.status, 200);
  assert.deepEqual(await live.json(), { browsers: [{ name: 'assistant', connected: true, lastSeen: 123, version: '0.4.52' }] });
  assert.ok(e.seen.some((s) => s.path === '/__mcp' && s.id === 'id:desk:desk1'));

  const down = env(db, { status: new Error('DO reset') });
  assert.deepEqual(await (await browsers(down, 'desk1')).json(), { browsers: [{ name: 'assistant', connected: false, lastSeen: null, version: null }] });

  const off = env(db, { extra: { RELAY_KIT_SECRET: undefined } });
  assert.equal((await browsers(off, 'desk1')).status, 404);
});

test('page: does not consume; token embedded safely; used/expired/bad links say so', async () => {
  const db = fakeD1();
  const e = env(db);
  const { t } = mint({ name: 'front' });
  const res = await call(e, `/pair/desk?t=${t}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  const html = await res.text();
  assert.ok(html.includes(JSON.stringify(t)));
  assert.ok(html.includes('"ockcjadbkdfgfllidpcoamcepahfmlpf"'));
  assert.ok(html.includes('fastlink:desk-pair'));
  assert.ok(html.includes('Connect this browser'));
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM desk_pair_nonces').get().n, 0);

  assert.equal((await claim(e, t)).status, 200);
  assert.equal((await call(e, `/pair/desk?t=${t}`)).status, 409);
  assert.equal((await call(e, `/pair/desk?t=${mint({ exp: Math.floor(Date.now() / 1000) - 120 }).t}`)).status, 410);
  const bad = await call(e, '/pair/desk?t=%3C/script%3E');
  assert.equal(bad.status, 400);
  assert.ok(!(await bad.text()).includes('</script>'));
});

test('a desk account passes the /mcp identity-mode guard in every mode', async () => {
  const { identityTokenCurrent } = await import('../src/index.js');
  for (const IDENTITY_MODE of ['google', 'magic', 'shared']) {
    assert.equal(identityTokenCurrent({ IDENTITY_MODE }, 'desk:7027542d', undefined), true, IDENTITY_MODE);
  }
  assert.equal(identityTokenCurrent({ IDENTITY_MODE: 'google' }, 'desk:bad id!', undefined), false);
});
