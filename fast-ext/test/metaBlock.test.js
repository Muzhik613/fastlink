// The built-in Meta tracking blocker (rules/meta-tracking.json, a static DNR ruleset).
// Live coverage (real Chrome, pixel page + facebook/messenger/instagram/whatsapp) is in the 0.4.48 CHANGELOG entry.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url)));
const rules = JSON.parse(fs.readFileSync(new URL('../rules/meta-tracking.json', import.meta.url)));

test('manifest enables the ruleset without a new permission warning', () => {
  assert.ok(manifest.permissions.includes('declarativeNetRequestWithHostAccess'));
  assert.ok(!manifest.permissions.includes('declarativeNetRequest'));
  const rr = manifest.declarative_net_request.rule_resources;
  assert.deepEqual(rr, [{ id: 'meta_tracking', enabled: true, path: 'rules/meta-tracking.json' }]);
});

test('rules are unique block rules', () => {
  assert.equal(new Set(rules.map(r => r.id)).size, rules.length);
  for (const r of rules) assert.equal(r.action.type, 'block');
});

test('regex rules hit the pixel endpoints and spare the apps', () => {
  const res = rules.filter(r => r.condition.regexFilter).map(r => new RegExp(r.condition.regexFilter));
  const hit = u => res.some(re => re.test(u));
  for (const u of ['https://www.facebook.com/tr?id=1&ev=PageView&noscript=1', 'https://m.facebook.com/tr/?id=1',
    'https://facebook.com/tr', 'https://facebook.net/tr?id=1', 'https://www.facebook.com/privacy_sandbox/pixel/register/trigger/?id=1'])
    assert.ok(hit(u), u);
  for (const u of ['https://www.facebook.com/', 'https://www.facebook.com/translations/', 'https://www.facebook.com/trending',
    'https://www.messenger.com/t/123', 'https://www.instagram.com/tr', 'https://web.whatsapp.com/', 'https://example.com/facebook.com/tr'])
    assert.ok(!hit(u), u);
});
