# Existing kiosks during a backend upgrade

Publishing this commit does not confirm the version running on EC2. New setup requires
`application-v2`, `signing-key-registration-v1`, `runtime-auth-v1`, `payment-integrity-v1`
and `reusable-kiosk-id-v1` on the public capabilities endpoint. Preserve the existing
signing keys and check their fingerprints against the installer.

## Before deployment

1. Run `npm run test:payments` and `npm run test:kiosk-updates` in an isolated checkout.
   These use mock devices and payment responses. The legacy restart test checks an
   enrolled device without runtime v1, existing pricing and services, a paid job,
   a pending QR payment and the original updater token.
2. Test a separate staging environment with matching PostgreSQL, TLS settings and
   synthetic data. Check the CA bundle, database hostname, permissions and exactly
   one backend writer. A second process using the new writer lock must fail to start.
   Do not run an old and new process against the same production database together.
3. Record the running server revision and configuration. Verify backup and recovery,
   authenticated device heartbeats, service assignments, and pending payments and
   print jobs. If those checks are unavailable or any job is active, hold deployment.
   Keep the current version serving existing kiosks until a safe cutover is approved.

## Verification and recovery

Preserve existing environment files, data, enrollment, public keys, artifacts and
startup settings. Never reset, re-enroll or send a release to an existing kiosk as
a backend deployment step. Keep KIOSK-01 excluded from new-key update targeting.

After an authorized cutover check `/api/health`, the expected persistence mode,
`/api/kiosk/managed-update/capabilities`, the authenticated device list, unchanged
configuration and payment reconciliation. HTTP success alone cannot confirm
physical output or webhook processing. If any check fails, pause new installations.
Reconcile any in-flight jobs first. Use the previous known-good code and configuration
with current data under the single-writer procedure. Never overwrite newer payments
by restoring a stale snapshot. Recheck heartbeats and paid jobs before resuming.
