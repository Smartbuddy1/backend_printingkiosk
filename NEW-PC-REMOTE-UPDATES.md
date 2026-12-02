# KIOSK-03 recovery and new PCs - rc27

1. EC2 Printing Kiosk backend only: git pull --ff-only, npm ci --omit=dev,
   sudo systemctl restart printing-kiosk-backend.service,
   npm run check:new-kiosk-updates. Require ready=true.
   Do not restart other PM2 projects or DigiLocker. Finish kiosk jobs before restart.
2. Extract PrintingKiosk-rc27-Full-Setup.zip on the same PC and run SETUP.bat.
   Local installation must be absent. KIOSK-03's prior rc23 primary trust can be
   recovered only on its backend-verified original device with the setup code.
3. When prompted, type RECOVER KIOSK-03 after confirming customer jobs are finished.
   Only updater trust/token change. Activation, ID, settings, project and payment
   history remain. Active printing or unresolved paid jobs block recovery.
4. Verify start, reboot, printer, scanner and a supervised payment/print flow.

New unique IDs enroll normally. KIOSK-01 and every other older enrollment remain
excluded. Recovery is a one-time audited transition for KIOSK-03 from rc23/primary
production/application-v2 to recovery-20261202-rc26. Same-key retries are allowed.
Wrong device/code, a different previous version, unsupported key or incomplete
binding are refused. Do not reset/delete records to bypass these checks.

The old missing signing key is NOT recovered. A distinct replacement has been
created with a verified local backup, outside all kiosk uninstall directories.
Only public keys go to EC2/installers. Private files never go to Git or chat.
Keep an additional secure off-device backup; both current copies are on C:.

Future remote updates: generate the next full ZIP and signed .pkrelease using the
protected signer. Upload .pkrelease in Super Admin > Kiosk Updates; select only
compatible enrolled devices and publish. Verify reported installed version after
idle apply. Existing old-key kiosks cannot receive these releases automatically.

Optional remote acceptance: install rc26 on a spare NEW test ID, then publish the
included rc27 .pkrelease only to that test kiosk. This is a version-only update;
startup/printing still require real-device acceptance. Direct installs use rc27.

Recovery retry after interrupted setup uses the same ID/code; it does not repeat
activation or erase records. Partial installed folders require review. Uninstall
preserves cloud records and refuses deletion if historical signing material exists.

Rollback: before enrollment, backend Git can return to its prior commit and the
kiosk remains unchanged. After recovery, preserve its new key/audit fields and
use a compatible recovery-key installer. Do not revert its database or trust to
primary; contact support before any post-recovery rollback. No live enrollment or
production service restart was performed by the developer build.
