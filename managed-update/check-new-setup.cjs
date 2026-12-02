'use strict';
// Public, read-only check. No login, enrollment, payment, restart or deployment.
const {fingerprints}=require('./key-policy.cjs');
async function check(base='https://api.theaaryatechnologies.com'){
  const expected=fingerprints(require('./new-install-keys.json'));
  const response=await fetch(base+'/api/kiosk/managed-update/capabilities',{redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw Error('Capabilities returned HTTP '+response.status);
  const actual=await response.json();
  const ready=actual.features?.includes('signing-key-registration-v1')&&actual.features?.includes('kiosk03-trust-recovery-v1')&&Object.entries(expected).every(([id,sha])=>actual.signingKeyFingerprints?.[id]===sha);
  return {ready:!!ready,checkedAt:new Date().toISOString(),requiredKeyIds:Object.keys(expected),existingKiosksChanged:false,message:ready?'New Mini PC installation can proceed to device testing.':'Deploy/reload only the Printing Kiosk backend before using the new setup.'};
}
if(require.main===module)check(process.argv[2]).then(result=>{console.log(JSON.stringify(result,null,2));process.exitCode=result.ready?0:1;}).catch(error=>{console.error('Read-only readiness check failed: '+error.message);process.exitCode=1;});
module.exports={check};
