# New Mini PC installation and future remote updates

This delivery is for new PCs only. The previous signing key belonged to removed
dev.1; the locally available older release key does not match rc.22/rc.23 trust.
The new key is stored with restricted permissions under
`%LOCALAPPDATA%/PrintingKiosk/release-signing/`, outside source workspaces and
cleanup targets. Keep an encrypted off-device backup of that directory. Never
publish its private key or copy it to EC2. Losing it requires another planned
trust setup; public keys cannot reconstruct it.

## Operator workflow

Deploy the reviewed backend commit in `Smartbuddy1/backend_printingkiosk` using
the existing service account and checkout. Preserve `.env`, database, uploads,
artifact storage and all other projects on the instance.

```sh
git status --short
git pull --ff-only origin main
npm run test:kiosk-updates
```

If the working tree is modified or pull diverges, stop and preserve the changes;
do not reset or clean. No dependencies or database migrations are added. Do not
run the old `setup:kiosk-updates` command to reset configuration. Only additive
public verification keys and compatibility checks are deployed.

After staging validation, reload ONLY the existing Printing Kiosk backend using
its current process manager during an idle maintenance window. Finish active
payment/print jobs first. Do not run `pm2 restart all`, reboot EC2, or change
other projects. `git pull` alone does not guarantee a running Node process has
loaded new code. Then run:

```sh
npm run check:new-kiosk-updates
```

It must report `ready: true` and the new key ID. This is a public read-only
capability check, not proof of payment/printing health. The frontend repository
`Smartbuddy1/frontend_printingkiosk` contains the matching dashboard eligibility
filter. Deploy it through the site's existing process; backend enforcement is
effective even with the previous dashboard.

Install the latest complete rc.24.1 setup on a NEW Mini PC with a unique new kiosk
ID. Setup refuses an existing installation and checks backend key fingerprints
before enrollment/startup. KIOSK-01 is excluded. No existing identity, payment,
service assignment, enrollment, stored key or token is reset by the backend code.

For a first real-device update acceptance test, install rc.24 on one NEW TEST PC,
then upload `PrintingKiosk-rc24.1-Full-Setup.pkrelease` in Super Admin > Kiosk
Updates, select only that kiosk, and Publish. rc.24.1 only bumps the application
version; customer behavior is unchanged. Verify busy-job deferral, idle apply,
installed version, reboot, printing/scanning/payment, and failed-start rollback
in the separately configured test environment. Automated fixtures do not certify
physical hardware or live payments. Neither package updates rc.22/rc.23 trust.

Future routine updates: upload the developer's `.pkrelease`, select compatible
new kiosks, Publish, then confirm Installed version. Offline kiosks wait. Pause
stops new offers but does not undo an update already applying. Startup failure
rolls back locally; other corrections use a newer signed release.

## Developer handoff

The initial new-PC trust remains unchanged in future kits. Build a reviewed full
installer first, then run:

```powershell
python managed-update/build-handoff.py "previous-full-setup.zip" "next-full-setup.zip"
```

The builder reads the complete ZIPs without leaving extracted copies, discovers
the protected signing key automatically, validates trust, hashes and allowed
paths, and places a signed `.pkrelease` beside the new full setup with a checksum.
No key path is needed from the operator. A first new trust baseline needs a full
setup; the builder deliberately rejects cross-key, runtime and driver changes.
The rc.24 -> rc.24.1 artifact demonstrates the real signing path using that key.
Hand off both the complete installer and `.pkrelease`; do not publish as a build
side effect. Signature checks and exact prior-file prerequisites remain mandatory.

## Recovery

Before backend deployment retain the prior Git commit. If the new functionality
fails before any new-PC enrollment, restore the prior backend commit and reload
only that service in an idle window. Keep all data and artifacts. After new-PC
enrollment, preserve the additive key-aware backend while investigating; reverting
key filtering would make future new-device updates unavailable. Existing kiosks
still use their original trust and are never selected for new-key releases.

This Git publication is not live deployment. No live restart, payment, enrollment
or Mini PC installation is performed by the local build or tests.
