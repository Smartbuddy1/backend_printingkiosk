'use strict';
// Public, read-only check. No login, enrollment, payment, restart or deployment.
const {fingerprints}=require('./key-policy.cjs');
const requiredFeatures = [
  'signing-key-registration-v1', 'kiosk03-trust-recovery-v1',
  'runtime-auth-v1', 'payment-integrity-v1', 'reusable-kiosk-id-v1'
];
function readiness(actual) {
  const expected = fingerprints(require('./new-install-keys.json'));
  const requiredKeyIds = Object.keys(expected);
  const has = (list, entry) => Array.isArray(list) && list.includes(entry);
  const missingFeatures = requiredFeatures.filter(feature => !has(actual?.features, feature));
  const missingPolicies = ['application-v2'].filter(policy => !has(actual?.policies, policy));
  const invalidKeyIds = requiredKeyIds.filter(id =>
    !has(actual?.signingKeyIds, id) || actual?.signingKeyFingerprints?.[id] !== expected[id]);
  const ready = requiredKeyIds.length > 0 && !missingFeatures.length && !missingPolicies.length && !invalidKeyIds.length;
  return {
    ready, checkedAt: new Date().toISOString(), requiredKeyIds, missingFeatures, missingPolicies,
    invalidKeyIds, existingKiosksChanged: false,
    message: ready ? 'The server advertises the required setup features and signing keys.'
      : 'Hold new installations. Verify the running backend revision and public signing keys. Keep existing kiosk IDs.'
  };
}
async function check(base='https://api.theaaryatechnologies.com'){
  const response=await fetch(base.replace(/\/+$/, '')+'/api/kiosk/managed-update/capabilities',{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw Error('Capabilities returned HTTP '+response.status);
  return readiness(await response.json());
}
if(require.main===module)check(process.argv[2]).then(result=>{console.log(JSON.stringify(result,null,2));process.exitCode=result.ready?0:1;}).catch(error=>{console.error('Read-only readiness check failed: '+error.message);process.exitCode=1;});
module.exports={check,readiness};
