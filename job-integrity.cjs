'use strict';
const crypto = require('node:crypto');
const fields = ['kioskId','service','fileName','fileType','templateId','pageCount','copies','colorMode','paperSize','sides','orientation','pageRange'];
function invoice(job) { return Object.fromEntries(fields.map(k => [k, job[k] ?? ''])); }
function unchanged(job, body) {
  const frozen = job.invoice || invoice(job);
  return fields.every(k => body[k] === undefined || String(body[k]) === String(frozen[k]));
}
function authenticated(req, kiosk) {
  const token = String(req.headers['x-kiosk-runtime-token'] || '');
  const id = String(req.headers['x-kiosk-runtime-id'] || '');
  const expected = String(kiosk?.managedUpdateTokenHash || '');
  return id === kiosk?.kioskId && /^[a-f0-9]{64}$/.test(token) && /^[a-f0-9]{64}$/.test(expected) &&
    crypto.timingSafeEqual(crypto.createHash('sha256').update(token).digest(), Buffer.from(expected, 'hex'));
}
function authorize(req, kiosk, job) {
  const supplied = Boolean(req.headers['x-kiosk-runtime-token'] || req.headers['x-kiosk-runtime-id']);
  if (supplied || kiosk?.runtimeAuthVersion === 1 || job?.runtimeAuthVersion === 1) {
    return authenticated(req, kiosk) ? '' : 'Kiosk authentication required.';
  }
  // Existing installations keep their protocol until explicitly enrolled with v1.
  return '';
}
function mutationError(job, body, payments) {
  if (!job) return '';
  if (body.kioskId && String(body.kioskId).toUpperCase() !== job.kioskId) return 'Job belongs to another kiosk.';
  const invoiced = payments.some(p => p.jobId === job.jobId);
  if ((job.invoice || invoiced || job.paymentStatus === 'Payment Success') && !unchanged(job, body)) {
    return 'This invoice is already reserved. Start a new job for changed print options.';
  }
  return '';
}
function uniqueId(prefix, records, key) {
  let id;
  do { id = `${prefix}-${crypto.randomUUID()}`; } while (records.some(r => r[key] === id));
  return id;
}
function freshIdentityAllowed(kiosk) {
  return kiosk?.setupIdentityVersion===1 || Boolean(kiosk && !kiosk.activatedAt && !kiosk.activationDeviceId && !kiosk.deviceId &&
    !kiosk.managedUpdateEnabled && !kiosk.managedUpdateEnrolledAt && !kiosk.managedVersion && !kiosk.managedUpdateTokenHash);
}
module.exports = { freshIdentityAllowed, invoice, unchanged, authenticated, authorize, mutationError, uniqueId };
