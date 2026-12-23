'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readiness, check} = require('../check-new-setup.cjs');
const {fingerprints} = require('../key-policy.cjs');
const keys = fingerprints(require('../new-install-keys.json'));
const legacy = ['signing-key-registration-v1', 'kiosk03-trust-recovery-v1'];
const missing = ['runtime-auth-v1','payment-integrity-v1','reusable-kiosk-id-v1'];
const valid = {
  features: [...legacy, ...missing], policies: ['application-v2'],
  signingKeyIds: Object.keys(keys), signingKeyFingerprints: keys
};
test('matching keys on a legacy backend do not qualify it for the current installer', () => {
  const result = readiness({...valid, features: legacy});
  assert.equal(result.ready, false);
  assert.deepEqual(result.missingFeatures, missing);
  assert.deepEqual(result.invalidKeyIds, []);
  assert.equal(readiness(valid).ready, true);
  for (const item of valid.features) {
    assert.equal(readiness({...valid, features: valid.features.filter(f => f !== item)}).ready, false);
  }
});
test('reject missing policy, malformed capabilities, unadvertised keys and mismatched fingerprints', () => {
  for (const input of [null, {}, {...valid, features: valid.features.join(',')},
    {...valid, policies: []}, {...valid, signingKeyIds: []}, {...valid, signingKeyFingerprints: {}}]) {
    assert.equal(readiness(input).ready, false);
  }
});
test('readiness makes only a public capabilities request and fails closed on HTTP errors', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://fixture.invalid/api/kiosk/managed-update/capabilities');
    assert.equal(options.method || 'GET', 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.body, undefined);
    assert.equal(options.headers, undefined);
    return {ok: true, json: async () => valid};
  });
  assert.equal((await check('https://fixture.invalid/')).ready, true);
  assert.equal(fetch.mock.callCount(), 1);
  fetch.mock.mockImplementation(async () => ({ok:false, status:503}));
  await assert.rejects(check('https://fixture.invalid'), /503/);
});
