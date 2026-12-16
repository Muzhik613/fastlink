// HO-261216-040317: the in-page overlay printed a password fast_type typed. overlayArgs is what the
// overlay gets of a call: never a typed or filled value.
import test from 'node:test';
import assert from 'node:assert/strict';
globalThis.chrome ??= { runtime: { getManifest: () => ({ version: '0' }), onMessage: { addListener() {} } }, storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} } }, tabs: {} };
const { overlayArgs } = await import('../src/actions/index.js');

const S = 'Hunter2-Zq9!x';
const has = (o) => JSON.stringify(o).includes(S);

test('fast_type text becomes its length', () => {
  const o = overlayArgs('fast_type', { text: S, clear: true });
  assert.equal(o.text, `${S.length} characters`);
  assert.equal(has(o), false);
});
test('fast_fill: value dropped, field names kept', () => {
  assert.equal(has(overlayArgs('fast_fill', { match: 'Password', value: S })), false);
  const o = overlayArgs('fast_fill', { fields: { Username: 'alice', Password: S } });
  assert.deepEqual(Object.keys(o.fields), ['Username', 'Password']);
  assert.equal(has(o), false);
});
test('fast_batch steps and branches, uploads', () => {
  const o = overlayArgs('fast_batch', { actions: [
    { name: 'fast_type', args: { text: S } },
    { ifFound: 'x', then: [{ name: 'fast_fill', args: { fields: { Password: S } } }], else: [{ name: 'fast_type', args: { text: S } }] },
  ] });
  assert.equal(has(o), false);
  assert.equal(o.actions[0].args.text, `${S.length} characters`);
  const u = overlayArgs('fast_upload', { files: [{ name: 'a.png', data: 'QUJD' }] });
  assert.deepEqual(u.files, [{ name: 'a.png', bytes: 3 }]);
});
test('targets stay visible: click text, urls, selectors', () => {
  assert.deepEqual(overlayArgs('fast_click', { text: 'Sign in' }), { text: 'Sign in' });
  assert.deepEqual(overlayArgs('fast_nav', { url: 'https://x.test' }), { url: 'https://x.test' });
});
