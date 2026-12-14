// fast_handoff's crop: an explicit region always wins (clamped to the viewport), and the
// challenge patterns cover same-origin Akamai frames (fb#46).
import test from 'node:test';
import assert from 'node:assert/strict';
import { regionCrop, CHALLENGE_SRC, CHALLENGE_NAME } from '../src/actions/handoff.js';

test('regionCrop: numbers, numeric strings, clamping, unusable regions', () => {
  assert.deepEqual(regionCrop({ x: 362, y: 294, w: 700, h: 265 }, 1439, 778), { x: 362, y: 294, w: 700, h: 265 });
  assert.deepEqual(regionCrop({ x: '362', y: '294', w: '700', h: '265' }, 1439, 778), { x: 362, y: 294, w: 700, h: 265 });
  assert.deepEqual(regionCrop({ x: -10, y: 700, w: 100, h: 200 }, 1439, 778), { x: 0, y: 700, w: 90, h: 78 });
  assert.equal(regionCrop({ x: 2000, y: 0, w: 100, h: 100 }, 1439, 778), null, 'off-screen');
  assert.equal(regionCrop({ x: 'a', y: 0, w: 100, h: 100 }, 1439, 778), null);
  assert.equal(regionCrop(null, 1439, 778), null);
});

test('challenge patterns: providers, Akamai same-origin frame, its check text', () => {
  for (const src of ['https://www.google.com/recaptcha/api2/anchor', 'https://newassets.hcaptcha.com/x', 'https://challenges.cloudflare.com/cdn-cgi/x',
    'https://www.vividseats.com/_sec/cp_challenge/ak-challenge-4-6.htm', 'https://geo.captcha-delivery.com/captcha/']) assert.match(src, CHALLENGE_SRC, src);
  assert.doesNotMatch('https://js.stripe.com/v3/elements-inner-card.html', CHALLENGE_SRC);
  for (const s of ['sec-cpt-if', 'Akamai Challenge Page', "I'm not a robot", 'Verify you are human']) assert.match(s, CHALLENGE_NAME, s);
  for (const s of ['card-number', 'Secure payment input frame', 'Remember me']) assert.doesNotMatch(s, CHALLENGE_NAME, s);
});
