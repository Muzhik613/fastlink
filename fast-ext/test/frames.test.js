// frames.js matchByUrl: which rendered <iframe> is which browser frame.
import test from 'node:test';
import assert from 'node:assert/strict';
globalThis.chrome ??= { storage: { local: { get: async () => ({}) } }, tabs: {}, debugger: { onDetach: { addListener() {} } } };
const { matchByUrl } = await import('../src/actions/frames.js');

test('hosted card fields sharing one src: each element gets its own frame, whatever its size (job 2349)', () => {
  const u = 'https://sdk.primer.io/hosted-input';
  const kids = [{ src: u, ord: 2 }, { src: u, ord: 0 }, { src: u, ord: 1 }];   // priority order: largest first
  const { out, free, left } = matchByUrl([{ id: 5, url: u }, { id: 6, url: u }, { id: 7, url: u }], kids);
  assert.deepEqual(out.map((o) => [o.kid.ord, o.id]), [[2, 7], [0, 5], [1, 6]]);
  assert.equal(free.length + left.length, 0);
});
