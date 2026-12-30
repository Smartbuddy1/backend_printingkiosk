'use strict';
const crypto = require('node:crypto');
const integrity = require('./job-integrity.cjs');
const protectedIds = new Set(['KIOSK-01','KIOSK-06','LOCAL-KIOSK','UNASSIGNED-KIOSK']);
const saving = new Set();
const hex64 = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

// This operation can also be used by the new removal tool on pilots 74-78.
// Those installations predate the transfer feature. They never check for
// desktop update packages. Do not release a record used by a desktop updater.
function eligible(k) {
  return k.setupIdentityVersion === 1 && k.runtimeAuthVersion === 1 &&
    k.managedUpdatePolicy === 'application-v2' && k.managedUpdateChannel === 'production' &&
    !k.managedVersion && !k.managedUpdateLastCheckAt && !k.managedUpdateTrustRecovery &&
    !protectedIds.has(k.kioskId);
}

function hasWork(db,id,isWriting) {
  if (!Array.isArray(db.jobs) || !Array.isArray(db.payments)) return true;
  const jobs = new Map(db.jobs.filter(j=>j.kioskId===id).map(j=>[j.jobId,j]));
  const paid = new Set();
  for (const p of db.payments) {
    const j = jobs.get(p.jobId);
    if (!j && p.kioskId!==id) continue;
    if (p.qrClosePending || p.status==='Authorized') return true;
    if (p.status==='Success') {
      if (!j) return true;
      paid.add(j.jobId);
    }
    if (p.status==='Pending' && !p.superseded &&
        !(j?.customerSessionEndedAt && (!p.razorpayQrCodeId || p.qrClosedAt))) return true;
  }
  for (const j of jobs.values()) {
    if (isWriting(j.jobId) || ['In Queue','Printing'].includes(j.printStatus)) return true;
    if (['Completed','Refunded'].includes(j.printStatus)) continue;
    if (j.paymentRecoveryRequired || paid.has(j.jobId)) return true;
    if (j.paymentStatus==='Payment Success' &&
        !(j.printStatus==='Free Print Failed' && [0,'0'].includes(j.amount) &&
          !db.payments.some(p=>p.jobId===j.jobId))) return true;
    if (!j.customerSessionEndedAt && (j.paymentStatus==='Payment Pending' ||
        j.customerSessionExpiresAt>Date.now())) return true;
  }
  return false;
}

async function handle(req,body,{db,isWriting,save,send}) {
  const {kioskId:id,deviceId,action,pilot} = body;
  const token = req.headers['x-kiosk-update-token'];
  const refuse = () => send(403,{error:'Verified Edge installation required.'});
  if (req.headers.origin || !hex64(token) || !hex64(deviceId) || typeof id!=='string' ||
      !/^[A-Z0-9-]{1,32}$/.test(id) || !['check','release'].includes(action) ||
      typeof pilot!=='string' || !/^7[4-9]$/.test(pilot)) return refuse();
  const k=db.kiosks.find(k=>k.kioskId===id);
  if (!k || !eligible(k)) return refuse();
  if (saving.has(id)) return send(409,{error:'Identity change in progress.'});
  // Keep a receipt for a lost response. It cannot authenticate a heartbeat,
  // enroll a device or release any subsequent activation.
  const receipt=crypto.createHash('sha256').update(JSON.stringify(['removed-v1',id,deviceId,token])).digest('hex');
  const success=state=>send(200,{ok:true,kioskId:id,state});
  if (!k.activatedAt && !k.activationDeviceId && !k.deviceId && !k.managedUpdateTokenHash &&
      !k.managedUpdateEnabled && k.edgeRemovalReceipt===receipt) return success('released');
  if (!k.activatedAt || k.activationDeviceId!==deviceId || (k.deviceId && k.deviceId!==deviceId) ||
      k.managedUpdateEnabled!==true || !integrity.authenticated({headers:{
        'x-kiosk-runtime-id':id,'x-kiosk-runtime-token':token
      }},k)) return refuse();
  if (hasWork(db,id,isWriting)) return send(409,{error:'Finish or reconcile payments and printing before removal.'});
  if (action==='check') return success('ready');

  const changes={status:'offline',activatedAt:null,activationDeviceId:'',deviceId:'',
    managedUpdateEnabled:false,managedUpdateTokenHash:'',edgeRemovalReceipt:receipt,
    edgeRemovedAt:new Date().toISOString()};
  // Keep setup code, identity version, runtime auth requirement, signing key
  // restrictions, job history, settings and assignments. Revoke before await.
  const old={...k};
  saving.add(id);
  try {
    Object.assign(k,changes);
    const saved=await save(k);
    if (!saved?.ok) throw Error('Persistence failed');
  } catch {
    for (const field of Object.keys(changes)) {
      if (Object.hasOwn(old,field)) k[field]=old[field];
      else delete k[field];
    }
    return send(502,{error:'Could not confirm device release. Retry removal.'});
  } finally {
    saving.delete(id);
  }
  return success('released');
}
module.exports={handle,busy:id=>saving.has(id),hasWork};
