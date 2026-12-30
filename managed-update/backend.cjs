'use strict';
const crypto=require('node:crypto'),fs=require('node:fs');
const protocol=require('./protocol.cjs');
const artifacts=require('./artifacts.cjs');
const keyPolicy=require('./key-policy.cjs');
const statuses=new Set(['current','available','downloading','deferred','installing','updated','failed','rollback']);
const digest=t=>crypto.createHash('sha256').update(t).digest('hex');
function keys(){return keyPolicy.loadKeys();}
function validate(release,kiosks,existing){
  try{
    protocol.verifyManifest(release,keys());
    artifacts.exists(release);
    if(!release.targetKioskIds?.length)throw Error('Select at least one kiosk; automatic fleet rollout is disabled');
    if(release.targetKioskIds.some(id=>!kiosks.some(k=>k.kioskId===id)))throw Error('A selected kiosk does not exist');
    if(release.targetKioskIds.some(id=>!keyPolicy.supports(release,kiosks.find(k=>k.kioskId===id))))throw Error('A selected kiosk does not trust this release signing key. Select kiosks installed with the matching new setup.');
    if(release.policy===protocol.POLICY && release.targetKioskIds.some(id=>{const k=kiosks.find(k=>k.kioskId===id);return !k.managedUpdateEnabled||k.managedUpdatePolicy!==protocol.POLICY||k.managedUpdateChannel!==release.channel;}))throw Error('Select enrolled new-install kiosks with the matching update policy and channel');
    if(existing&&['format','version','downloadUrl','sha256','signature','sizeBytes','signingKeyId','channel','policy'].some(k=>release[k]!==existing[k]))throw Error('Published artifact is immutable; create a new release');
    return '';
  }catch(error){return error.message;}
}
function choose(releases,kiosk,version,channel){
  return releases.filter(r=>r.format===protocol.FORMAT&&r.active&&r.channel===channel&&r.targetKioskIds?.includes(kiosk.kioskId))
    .filter(r=>keyPolicy.supports(r,kiosk))
    .filter(r=>(r.policy||'')===(kiosk.managedUpdatePolicy||''))
    .filter(r=>protocol.compare(r.version,version)>0).sort((a,b)=>protocol.compare(b.version,a.version))[0]||null;
}
async function handle(req,res,url,body,{db,validateSetup,validateDevice,save,json,edgeRelease=false}) {
  const send=(status,data)=>{json(res,status,data);return true;};
  // Caller has already required a Super Admin session for this prefix.
  if(req.method==='GET'&&['/api/super-admin/managed-update/capabilities','/api/kiosk/managed-update/capabilities'].includes(url.pathname)){
    let signingKeyFingerprints={};try{signingKeyFingerprints=keyPolicy.fingerprints(keys());}catch{}
    return send(200,{format:protocol.FORMAT,policies:[protocol.POLICY],maxBundleBytes:protocol.LIMIT,features:['signing-key-registration-v1','kiosk03-trust-recovery-v1','runtime-auth-v1','payment-integrity-v1','reusable-kiosk-id-v1',...(edgeRelease?['edge-uninstall-release-v1']:[])],signingKeyIds:Object.keys(signingKeyFingerprints),signingKeyFingerprints});
  }
  if(req.method==='POST'&&url.pathname==='/api/super-admin/managed-update/artifacts'){
    try{artifacts.store(body.manifest,body.artifact,keys());return send(201,{ok:true,sha256:body.manifest.sha256});}catch(error){return send(400,{error:error.message});}
  }
  if(!url.pathname.startsWith('/api/kiosk/managed-update/'))return false;
  if(artifacts.serve(req,res,url))return true;
  if(req.method==='POST'&&url.pathname.endsWith('/enroll')){
    const setup=validateSetup(body);if(setup.error)return send(setup.status,{error:setup.error});
    const device=validateDevice(body);if(device.error)return send(device.status,{error:device.error});
    if(!['staging','production'].includes(body.channel))return send(400,{error:'Select staging or production'});
    if(body.policy!==undefined&&body.policy!==protocol.POLICY)return send(400,{error:'Unsupported update policy'});
    let signingKeyIds,availableKeys;
    try{availableKeys=keys();}catch(error){return send(503,{error:error.message});}
    try{signingKeyIds=keyPolicy.enrollmentKeys(body,device.kiosk,availableKeys);}catch(error){return send(400,{error:error.message});}
    if(body.runtimeAuthVersion !== undefined && body.runtimeAuthVersion !== 1)return send(400,{error:'Unsupported kiosk request protocol'});
    const recovering=keyPolicy.recoveryAllowed(body,device.kiosk);
    if(recovering){
      // Free-print approval also uses Payment Success. A terminal free failure
      // is not an unpaid customer obligation; require zero amount AND no linked
      // payment record, rather than trusting its display label alone.
      const freeFailure=j=>j.printStatus==='Free Print Failed' &&
        typeof j.jobId==='string' && j.jobId.length>0 &&
        (typeof j.amount==='number'||(typeof j.amount==='string'&&j.amount.trim()!=='')) && Number(j.amount)===0 &&
        Array.isArray(db.payments) && !db.payments.some(p=>p.jobId===j.jobId);
      const unsafe=(db.jobs||[]).some(j=>j.kioskId===device.kioskId &&
        (j.printStatus==='Printing'||(j.paymentStatus==='Payment Success'&&!['Completed','Cancelled','Refunded'].includes(j.printStatus)&&!freeFailure(j))));
      if(unsafe)return send(409,{error:'KIOSK-03 has an active or unresolved paid print job. Resolve it before trust recovery; no records changed.'});
    }
    const token=crypto.randomBytes(32).toString('hex'),old={...device.kiosk};
    Object.assign(device.kiosk,{managedUpdateTokenHash:digest(token),managedUpdateChannel:body.channel,managedUpdateEnabled:true,managedUpdateEnrolledAt:new Date().toISOString(),managedUpdatePolicy:body.policy||''});
    if(body.runtimeAuthVersion===1)device.kiosk.runtimeAuthVersion=1;
    if(signingKeyIds)device.kiosk.managedUpdateSigningKeyIds=signingKeyIds;
    if(recovering)device.kiosk.managedUpdateTrustRecovery={id:'kiosk03-rc23-to-rc26',at:new Date().toISOString(),from:['primary'],to:signingKeyIds,previousVersion:old.managedVersion};
    if(!(await save(device.kiosk))?.ok){Object.keys(device.kiosk).forEach(k=>delete device.kiosk[k]);Object.assign(device.kiosk,old);return send(502,{error:'Could not save updater enrollment'});}
    return send(200,{ok:true,kioskId:device.kioskId,token,channel:body.channel,policy:body.policy||'',runtimeAuthVersion:device.kiosk.runtimeAuthVersion||0,setupIdentityVersion:device.kiosk.setupIdentityVersion||0,...(signingKeyIds?{signingKeyIds}:{} )});
  }
  const input=req.method==='GET'?Object.fromEntries(url.searchParams):body;
  const device=validateDevice(input);if(device.error)return send(device.status,{error:device.error});
  const token=String(req.headers['x-kiosk-update-token']||'');
  if(!/^[a-f0-9]{64}$/.test(token)||!device.kiosk.managedUpdateTokenHash||!crypto.timingSafeEqual(Buffer.from(digest(token)),Buffer.from(device.kiosk.managedUpdateTokenHash)))return send(403,{error:'Updater authentication required'});
  if(input.channel!==device.kiosk.managedUpdateChannel)return send(403,{error:'Update channel does not match enrollment'});
  if((input.policy||'')!==(device.kiosk.managedUpdatePolicy||''))return send(403,{error:'Update policy does not match enrollment'});
  if(!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(input.currentVersion||''))return send(400,{error:'Installed release version required'});
  if(req.method==='GET'&&url.pathname.endsWith('/check')){
    let release;try{release=choose(db.releases,device.kiosk,input.currentVersion,input.channel);if(release)protocol.verifyManifest(release,keys());}catch(error){return send(503,{error:error.message});}
    device.kiosk.managedUpdateLastCheckAt=new Date().toISOString();device.kiosk.managedVersion=input.currentVersion;
    if(!(await save(device.kiosk))?.ok)return send(502,{error:'Could not save update check'});
    return send(200,{updateAvailable:!!release,manifest:release?Object.fromEntries(['format','version','channel','downloadUrl','sha256','signature','signatureAlgorithm','signingKeyId','sizeBytes','releaseId','policy'].map(k=>[k,release[k]])):null});
  }
  if(req.method==='POST'&&url.pathname.endsWith('/status')){
    if(!statuses.has(input.status))return send(400,{error:'Unknown update status'});
    Object.assign(device.kiosk,{managedVersion:input.currentVersion,managedUpdateStatus:input.status,managedUpdateTarget:String(input.targetVersion||'').slice(0,64),managedUpdateError:String(input.error||'').slice(0,300),managedUpdateLastCheckAt:new Date().toISOString()});
    if(!(await save(device.kiosk))?.ok)return send(502,{error:'Could not save update status'});
    return send(200,{ok:true});
  }
  return send(404,{error:'Unknown updater operation'});
}
module.exports={validate,choose,handle};
