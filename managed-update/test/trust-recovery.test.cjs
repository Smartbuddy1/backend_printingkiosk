'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const backend=require('../backend.cjs'),policy=require('../key-policy.cjs');
test('KIOSK-03 recovery is scoped, authenticated, paid-job guarded, durable and retryable',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pk-recovery-test-'));
 const oldEnv=process.env.MANAGED_UPDATE_PUBLIC_KEYS_FILE;
 const pub=Object.values(require('../new-install-keys.json'))[0];
 const file=path.join(dir,'keys.json');fs.writeFileSync(file,JSON.stringify({primary:pub,'recovery-20261202-rc26':pub}));
 process.env.MANAGED_UPDATE_PUBLIC_KEYS_FILE=file;
 t.after(()=>{if(oldEnv===undefined)delete process.env.MANAGED_UPDATE_PUBLIC_KEYS_FILE;else process.env.MANAGED_UPDATE_PUBLIC_KEYS_FILE=oldEnv;fs.rmSync(dir,{recursive:true,force:true});});
 const original={kioskId:'KIOSK-03',activationDeviceId:'a'.repeat(64),activatedAt:'2026-11-01',setupCode:'fixture',projectId:'preserved-project',pricing:{bw:5},managedVersion:'1.2.20-rc.23',managedUpdateEnabled:true,managedUpdatePolicy:'application-v2',managedUpdateChannel:'production'};
 const request={kioskId:'KIOSK-03',deviceId:'a'.repeat(64),setupCode:'fixture',channel:'production',policy:'application-v2',signingKeyIds:['recovery-20261202-rc26'],trustRecovery:'kiosk03-rc23-to-rc26'};
 async function call(kiosk,body=request,jobs=[],saveOk=true){
  let result,saves=0;
  const db={kiosks:[kiosk],jobs,payments:[{id:'historic-payment'}]};const history=JSON.stringify(db.payments);
  await backend.handle({method:'POST'},null,new URL('http://localhost/api/kiosk/managed-update/enroll'),body,{
   db,validateSetup:b=>b.setupCode==='fixture'?{}:{status:403,error:'Wrong code'},
   validateDevice:b=>b.deviceId===kiosk.activationDeviceId?{kiosk,kioskId:kiosk.kioskId}:{status:403,error:'Wrong device'},
   save:async()=>{saves++;return {ok:saveOk};},json:(_,status,data)=>result={status,data,saves}
  });assert.equal(JSON.stringify(db.payments),history);return result;
 }
 for(const [name,patch,body,jobs] of [
  ['no explicit recovery',{}, {...request,trustRecovery:undefined},[]],
  ['other kiosk',{kioskId:'OTHER'},request,[]],['KIOSK-01',{kioskId:'KIOSK-01'},request,[]],
  ['different version',{managedVersion:'1.2.20-rc.22'},request,[]],
  ['different key',{}, {...request,signingKeyIds:['primary','recovery-20261202-rc26']},[]],
  ['wrong code',{}, {...request,setupCode:'wrong'},[]],['wrong device',{}, {...request,deviceId:'b'.repeat(64)},[]],
  ['active print',{},request,[{kioskId:'KIOSK-03',printStatus:'Printing'}]],
  ['paid recovery',{},request,[{kioskId:'KIOSK-03',paymentStatus:'Payment Success',printStatus:'Failed'}]],
  ['repeat migration',{managedUpdateTrustRecovery:{id:'already'}},request,[]]
 ]){const kiosk=structuredClone({...original,...patch}),before=structuredClone(kiosk);const r=await call(kiosk,body,jobs);assert.ok(r.status>=400,name);assert.equal(r.saves,0,name);assert.deepEqual(kiosk,before,name);}
 const failed=structuredClone(original);assert.equal((await call(failed,request,[],false)).status,502);assert.deepEqual(failed,original);
 const kiosk=structuredClone(original);
 assert.equal((await call(kiosk,request,[{kioskId:'KIOSK-03',paymentStatus:'Payment Success',printStatus:'Completed'}])).status,200);
 assert.deepEqual(kiosk.managedUpdateSigningKeyIds,request.signingKeyIds);assert.ok(kiosk.managedUpdateTrustRecovery.at);
 for(const field of ['activationDeviceId','activatedAt','setupCode','projectId','pricing','managedVersion'])assert.deepEqual(kiosk[field],original[field]);
 const audit=structuredClone(kiosk.managedUpdateTrustRecovery);assert.equal((await call(kiosk)).status,200);assert.deepEqual(kiosk.managedUpdateTrustRecovery,audit);
 assert.equal(policy.supports({signingKeyId:'primary'},kiosk),false);
 assert.equal(policy.supports({signingKeyId:'recovery-20261202-rc26'},kiosk),true);
});
