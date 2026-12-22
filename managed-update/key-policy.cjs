'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
function validateKeys(keys){
  if(!keys||Array.isArray(keys)||typeof keys!=='object'||!Object.keys(keys).length)throw Error('Public update keys are missing');
  for(const [id,pem] of Object.entries(keys)){
    if(!/^[\w][\w.-]{0,63}$/.test(id)||typeof pem!=='string'||pem.includes('PRIVATE KEY'))throw Error('Invalid public update key');
    const key=crypto.createPublicKey(pem);
    if(key.asymmetricKeyType!=='rsa'||key.asymmetricKeyDetails.modulusLength<3072)throw Error('Invalid public update key');
  }
  return keys;
}
function mergeKeys(existing,additional){
  validateKeys(existing);validateKeys(additional);
  // An existing deployment's trust always wins. Never replace a key by ID.
  return {...additional,...existing};
}
function loadKeys(){
  const file=process.env.MANAGED_UPDATE_PUBLIC_KEYS_FILE;
  if(!file)throw Error('Managed update public keys are not configured on this server');
  const existing=validateKeys(JSON.parse(fs.readFileSync(file,'utf8')));
  const addition=path.join(__dirname,'new-install-keys.json');
  const legacy=path.join(__dirname,'legacy-install-keys.json');
  const prior=fs.existsSync(legacy)?mergeKeys(existing,JSON.parse(fs.readFileSync(legacy,'utf8'))):existing;
  return fs.existsSync(addition)?mergeKeys(prior,JSON.parse(fs.readFileSync(addition,'utf8'))):prior;
}
function installedKeyIds(kiosk){
  return Array.isArray(kiosk.managedUpdateSigningKeyIds)?kiosk.managedUpdateSigningKeyIds:['primary'];
}
function fingerprints(keys){return Object.fromEntries(Object.entries(keys).map(([id,pem])=>[id,crypto.createHash('sha256').update(crypto.createPublicKey(pem).export({type:'spki',format:'der'})).digest('hex')]));}
function supports(release,kiosk){
  return !(kiosk.kioskId==='KIOSK-01'&&release.signingKeyId!=='primary') && installedKeyIds(kiosk).includes(release.signingKeyId);
}
function recoveryAllowed(body,kiosk){
  return body.trustRecovery==='kiosk03-rc23-to-rc26' && kiosk.kioskId==='KIOSK-03'
    && !kiosk.managedUpdateTrustRecovery && kiosk.managedVersion==='1.2.20-rc.23'
    && kiosk.managedUpdatePolicy==='application-v2' && body.policy==='application-v2'
    && kiosk.managedUpdateChannel==='production' && body.channel==='production'
    && JSON.stringify(installedKeyIds(kiosk))==='["primary"]'
    && JSON.stringify(body.signingKeyIds)==='["recovery-20261202-rc26"]';
}
function enrollmentKeys(body,kiosk,keys){
  if(body.signingKeyIds===undefined)return undefined; // Older installers retain their existing behavior.
  const ids=body.signingKeyIds;
  if(!Array.isArray(ids)||!ids.length||ids.length>8||new Set(ids).size!==ids.length||ids.some(id=>typeof id!=='string'||!Object.hasOwn(keys,id)))throw Error('Installer signing keys are not supported by this backend');
  if(kiosk.kioskId==='KIOSK-01'&&kiosk.setupIdentityVersion!==1)throw Error('Existing legacy KIOSK-01 identity is protected. Activate a fresh recreated record with the updated installer.');
  if((kiosk.managedUpdateEnabled||kiosk.managedUpdateEnrolledAt||kiosk.managedVersion)&&JSON.stringify([...installedKeyIds(kiosk)].sort())!==JSON.stringify([...ids].sort())&&!recoveryAllowed(body,kiosk))throw Error('Existing kiosk trust cannot be changed by enrollment. Use a new kiosk ID.');
  return [...ids].sort();
}
module.exports={validateKeys,mergeKeys,loadKeys,installedKeyIds,supports,enrollmentKeys,fingerprints,recoveryAllowed};
