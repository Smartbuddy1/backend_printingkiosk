# Printing Kiosk 1.2.20-rc.8

Both sides combines selected PDF/JPG/PNG pages in selection order into one printer submission: pages 1/2 share a sheet, then 3/4. Selected page ranges are applied before merging; copies repeat the combined document. An odd final page leaves the back blank. Single-sided printing stays separate. A shell fallback that cannot honor duplex now fails explicitly.

DigiLocker PDF handoff validates downloaded bytes and closes the PDF loading task correctly. Printing completion keeps the Thank You screen after private document buffers are deleted. The printing eyebrow reads Almost ready. Phone error and timeout screens can scan a fresh kiosk QR through native photo capture, decoded locally; only the same service origin is accepted.

## Mini PC

Extract the full setup ZIP, finish current customer jobs, run SETUP.bat as the kiosk Windows account, and choose Install / Update. Do not uninstall first. Keep activation, printer configuration and enrollment. This unsigned manual setup contains production configuration (demo=false), actual printer/scanner integration and the updated application. Installation, real duplex output, scanner compatibility and real payment require verification on the target Mini PC; they were not executed by this build.

## Website

In the frontend repository run git pull --ff-only origin main, then npm run build:production. Publish the complete dist/ to the existing /printingkiosk/ directory, including assets/duplex-print.mjs and assets/vendor/pdf-lib/pdf-lib.mjs. index.html should reference app.js?v=1.2.20-rc.8. Preserve the existing host configuration.

## DigiLocker phone service

Pull the backend repository. The main backend does not need restarting for these phone UI changes. The separately configured DigiLocker service runs an immutable release, so git pull alone does not update it. Follow DEPLOY-rc4.md in the backend repository to stage the NEW commit, run tests with the dedicated Node 24 runtime, preserve the existing environment, back up the systemd override, activate the release and restart only DigiLocker when there are no active customer sessions. Keep the previous release for rollback. Do not copy credentials into a release ZIP. The existing provider credentials, database and payments are unchanged.

The developer pushes code and supplies this setup. Server pull/deployment and Mini PC installation are performed by the user; these artifacts alone are not evidence of live installation.
