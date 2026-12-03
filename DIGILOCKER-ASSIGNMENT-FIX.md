# DigiLocker assignment fix - 3 December 2026

Admin now reads shared provider readiness, instead of always claiming setup is pending.
Assigning an enabled DigiLocker service is sufficient; no separate kiosk checkbox
or Upload service is required. Disabled/unassigned kiosks remain blocked. Old
backend responses without a services list retain the previous boolean contract.
Provider credentials, OAuth/consent, printer availability and payment checks remain.

Deploy backend callback changes and frontend together; the EC2 operator deploys.
No database records, credentials, payments, service assignments or other apps change.
The callback service is printing-kiosk-digilocker.service, not PM2 or the main API.
Restart it only when no customer DigiLocker session is active (sessions are in memory).
Backend: git pull --ff-only; run the hosted tests with its configured Node runtime.
Frontend: git pull --ff-only; npm run build:production; use existing static deployment.
Refresh Super Admin afterwards. No npm dependency change is needed.
Rollback: revert only the DigiLocker fix commits, rebuild frontend, and reload only
the callback service while idle. No database rollback or trust migration is needed.

Full setup rc31 preserves rc30 and changes only DigiLocker kiosk UI, Super Admin
and app version. Installed kiosks need the new app for the standalone DigiLocker
(no Upload service) fix. EC2 pull alone cannot replace installed kiosk assets.
KIOSK-01 remains excluded from automatic targeting. Nothing is published to kiosks.

Live read-only evidence: shared provider ready=true; KIOSK-04 assigned DigiLocker
and derived flag true. This does not prove real consent/document retrieval or printing.
Actual government sign-in, physical print and Mini PC installation remain untested.

Validation: 69 source regression checks, 47 DigiLocker/hosted build checks, 16
exact exported backend checks and 6 exported frontend checks passed. Packaged
browser: DigiLocker-only assignment -> QR -> received document preview passed;
removed assignment blocks new sessions. Admin browser: correct connected label,
single kiosk assignment and unsaved draft preservation passed. Production frontend
build passed with new cache versions. Tests used fixtures, not customer sessions.
