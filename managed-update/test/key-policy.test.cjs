'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const policy=require('../key-policy.cjs'),backend=require('../backend.cjs');
const pair=crypto.generateKeyPairSync('rsa',{modulusLength:3072}),pub=pair.publicKey.export({type:'spki',format:'pem'});
test('new public trust is additive; an existing key is never replaced',()=>{
 const other=crypto.generateKeyPairSync('rsa',{modulusLength:3072}).publicKey.export({type:'spki',format:'pem'});
 const old={primary:pub},merged=policy.mergeKeys(old,{primary:other,newpc:other});
 assert.equal(merged.primary,pub);assert.equal(merged.newpc,other);assert.deepEqual(old,{primary:pub});
 assert.throws(()=>policy.mergeKeys(old,{bad:pair.privateKey.export({type:'pkcs8',format:'pem'})}),/public update key/);
});
test('new-key releases cannot reach existing devices or KIOSK-01, including stale assignments',()=>{
 const release={format:'printing-kiosk-files-v1',policy:'application-v2',signingKeyId:'newpc',active:true,channel:'production',version:'1.2.20-rc.25',targetKioskIds:['OLD','NEW','KIOSK-01']};
 for(const kiosk of [{kioskId:'OLD',managedUpdatePolicy:'application-v2'},{kioskId:'KIOSK-01',managedUpdatePolicy:'application-v2',managedUpdateSigningKeyIds:['newpc']}])assert.equal(backend.choose([release],kiosk,'1.2.20-rc.24','production'),null);
 const fresh={kioskId:'NEW',managedUpdatePolicy:'application-v2',managedUpdateSigningKeyIds:['newpc']};
 assert.equal(backend.choose([release],fresh,'1.2.20-rc.24','production'),release);
 assert.equal(policy.supports({...release,signingKeyId:'primary'},fresh),false);
 assert.equal(policy.supports({...release,signingKeyId:'primary'},{kioskId:'OLD'}),true);
});
test('enrollment records a new device key but refuses trust migration and unknown keys',()=>{
 const keys={primary:pub,newpc:pub},fresh={kioskId:'NEW'};
 assert.deepEqual(policy.enrollmentKeys({signingKeyIds:['newpc']},fresh,keys),['newpc']);assert.deepEqual(fresh,{kioskId:'NEW'});
 assert.throws(()=>policy.enrollmentKeys({signingKeyIds:['unknown']},fresh,keys),/not supported/);
 assert.throws(()=>policy.enrollmentKeys({signingKeyIds:['newpc']},{kioskId:'OLD',managedUpdateEnabled:true},keys),/cannot be changed/);
 assert.throws(()=>policy.enrollmentKeys({signingKeyIds:['newpc']},{kioskId:'KIOSK-01'},keys),/protected/);
 assert.deepEqual(policy.enrollmentKeys({signingKeyIds:['newpc']},{kioskId:'NEW',managedUpdateEnabled:true,managedUpdateSigningKeyIds:['newpc']},keys),['newpc']);
 assert.equal(policy.enrollmentKeys({},fresh,keys),undefined);
});

test('recreated KIOSK-01 can enroll without becoming a new-key release target',()=>{
 const fresh={kioskId:'KIOSK-01',setupIdentityVersion:1};
 assert.deepEqual(policy.enrollmentKeys({signingKeyIds:['newpc']},fresh,{newpc:pub}),['newpc']);
 fresh.managedUpdateSigningKeyIds=['newpc'];
 assert.equal(policy.supports({signingKeyId:'newpc'},fresh),false);
 assert.equal(policy.supports({signingKeyId:'primary'},fresh),false);
 assert.equal(policy.supports({signingKeyId:'newpc'},{...fresh,setupIdentityVersion:0}),false);
});
