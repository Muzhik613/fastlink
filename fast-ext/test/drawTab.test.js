// drawTab.js needsDraw: which reads of a tab nobody sees draw it first (job 2349).
import test from 'node:test';
import assert from 'node:assert/strict';
globalThis.chrome ??= { debugger: { onDetach: { addListener() {} }, onEvent: { addListener() {} } }, storage: { local: { get: async () => ({}) } } };
const { needsDraw } = await import('../src/actions/drawTab.js');
const s = (o) => ({ hidden: true, host: 'shop.test', drawn: true, changed: false, shadow: false, ...o });

test('once per document, and only when nobody sees the tab', () => {
  assert.equal(needsDraw(s({ drawn: false })), true);
  assert.equal(needsDraw(s({ drawn: false, hidden: false })), false);
  assert.equal(needsDraw(s({})), false);
  assert.equal(needsDraw(null), false);
});
test('a changed page again only with web components or an open session; force always', () => {
  assert.equal(needsDraw(s({ changed: true })), false);
  assert.equal(needsDraw(s({ changed: true, shadow: true })), true);
  assert.equal(needsDraw(s({ changed: true }), { session: true }), true);
  assert.equal(needsDraw(s({}), { force: true }), true);
});
test('mail and chat sites never, forced or not', () => {
  for (const host of ['web.whatsapp.com', 'messages.google.com', 'mail.google.com']) assert.equal(needsDraw(s({ host, drawn: false }), { force: true }), false);
});
