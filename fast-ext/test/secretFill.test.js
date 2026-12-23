// secretFill.js: the value goes only to a document of the secret's own origin, pinned; secretBox.js masking.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fillSecrets, hasSecret } from '../src/actions/secretFill.js';
import { noteFilled, redactSecrets, SECRET_MASK } from '../src/secretBox.js';
import { overlayArgs } from '../src/actions/index.js';

const PW = 'p&ss "w0rd" x';
const rig = (urls) => {
  const runs = [];
  return { runs, deps: {
    ctx: { tabId: 1, run: async (f, action, a, documentId) => { runs.push({ f, a, documentId }); return { verified: true }; } },
    // like actWithFrames: every document is asked first (dryRun), then one is filled
    act: async (ctx, action, a) => { for (const f of Object.keys(urls)) await ctx.run(Number(f), action, { ...a, dryRun: true }); return ctx.run(Number(Object.keys(urls).at(-1)), action, a); },
    box: { open: async (e) => { if (e.bad) throw new Error('could not be opened'); return { value: PW, kind: 'password', origins: ['https://bank.example'] }; } },
    note: async () => {}, getFrame: async ({ frameId }) => (urls[frameId] ? { url: urls[frameId], documentId: 'D' + frameId } : null),
  } };
};

test('only the checked document gets the value; dry runs get a placeholder', async () => {
  const { runs, deps } = rig({ 0: 'https://ads.example/', 5: 'https://bank.example/login' });
  const r = await fillSecrets({ tabId: 1, fields: { User: 'al', Password: { secret: {} } } }, deps);
  assert.equal(r.verified, true);
  assert.ok(runs.slice(0, 2).every((x) => !JSON.stringify(x).includes('w0rd')));
  assert.equal(runs[2].documentId, 'D5');
  assert.equal(runs[2].a.__secrets[0].value, PW);
});

test('another origin, no address, a bad envelope, a value beside it: refused, nothing sent', async () => {
  for (const [urls, args, re] of [
    [{ 0: 'https://bank.example.evil.test/' }, { match: 'p', secret: {} }, /only on https:\/\/bank\.example, and the field is on https:\/\/bank\.example\.evil\.test/],
    [{ 0: 'http://bank.example/' }, { match: 'p', secret: {} }, /only on/],
    [{ 0: 'about:srcdoc' }, { match: 'p', secret: {} }, /no readable address/],
    [{ 0: 'https://bank.example/' }, { match: 'p', secret: { bad: 1 } }, /could not be opened/],
    [{ 0: 'https://bank.example/' }, { match: 'p', value: 'v', secret: {} }, /alone/],
  ]) {
    const { runs, deps } = rig(urls);
    const r = await fillSecrets(args, deps);
    assert.equal(r.code, 'secret_refused'); assert.match(r.error, re);
    assert.ok(!JSON.stringify([r, runs]).includes('w0rd'));
  }
});

test('hasSecret; the overlay never gets the envelope', () => {
  assert.ok(hasSecret({ secret: {} }) && hasSecret({ fields: { a: { secret: {} } } }) && !hasSecret({ fields: { a: 'secret' } }) && !hasSecret({ value: 'x' }));
  assert.deepEqual(overlayArgs('fast_fill', { match: 'p', secret: { ct: 'x' } }), { match: 'p' });
});

test('a filled secret is masked in every spelling; a username and a short code are not', async () => {
  const plain = { a: PW };
  assert.equal(redactSecrets(plain), plain);
  await noteFilled({ value: PW, kind: 'password' });
  await noteFilled({ value: 'alice@example.org', kind: 'username' });
  await noteFilled({ value: '1234', kind: 'otp' });
  const out = redactSecrets({ t: `x ${PW} y`, form: 'password=' + encodeURIComponent(PW), plus: new URLSearchParams({ p: PW }).toString(), body: JSON.stringify({ p: PW }), html: 'value="p&amp;ss &quot;w0rd&quot; x"', list: [PW], n: 5, u: 'alice@example.org 1234' });
  assert.ok(!JSON.stringify(out).includes('w0rd'), JSON.stringify(out));
  assert.equal(out.list[0], SECRET_MASK); assert.equal(out.u, 'alice@example.org 1234'); assert.equal(out.n, 5);
});
