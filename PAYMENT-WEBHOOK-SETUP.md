# Payment confirmation deployment

Backend-only fix. Existing kiosk/frontend requests and services remain compatible.
No Mini PC installer, kiosk update or Nginx configuration change is required.
The original rc.22 installer remains unchanged.

## EC2 deployment

Wait until active payments/prints finish. From the existing backend repository:

```bash
git pull --ff-only origin main
npm ci --ignore-scripts
npm run test:payments
npm run test:kiosk-updates
```

Tests use a temporary local JSON database, fake payment credentials and a mocked
Razorpay provider. They block outbound sockets and hardware subprocesses in the
fixture; they do not read the live .env or modify live jobs.

Add `RAZORPAY_WEBHOOK_SECRET` to the existing backend environment. Generate a
new secret locally with `openssl rand -hex 32` if needed; use exactly the same
value in Razorpay. Preserve existing API keys and other environment settings.
The webhook secret is separate from `RAZORPAY_KEY_SECRET`. Do not paste secrets
in chat, commit them or share screenshots showing them.

After active payments/prints finish, restart only the existing backend process
using its current PM2/systemd configuration. Its name is deployment-specific;
do not start a second backend or restart kiosk services. Nginx reload alone does
not reload Node code/environment. If PM2 manages environment variables, include
`--update-env` with the existing application's restart command.

```bash
curl -fsS https://api.theaaryatechnologies.com/api/health
```

In `payments`, expect `confirmationVersion: "qr-reconcile-v1"`,
`razorpayConfigured: true`, `razorpayMode: "live"` and `webhookConfigured: true`.
These show code/configuration loaded, not proof of real payment delivery.

## Razorpay Live mode webhook

- URL: `https://api.theaaryatechnologies.com/api/payment/webhook`
- Secret: exactly the backend `RAZORPAY_WEBHOOK_SECRET` value.
- Alert email: the monitored email you chose.
- Events: `payment.captured`, `payment.failed`, `order.paid`.

The new backend handles those three events for Checkout and direct QR payments.
`qr_code.credited` remains supported if available; it is not required by this
fix. `payment_link.paid` is not a substitute.

For direct QR events with no order ID, the backend resolves the payment through
Razorpay's authenticated payment-to-QR lookup. Existing kiosk status polls also
verify captured payments against that exact QR, invoice amount and currency.
Provider errors leave payment pending, and repeated polls are throttled. A late
failed event or duplicate callback cannot downgrade success or requeue a completed
print. No print is authorized by notes or an unsigned webhook.

## Acceptance and limits

Before production rollout, use separately configured staging/Test Mode and a test
kiosk to check payment -> webhook HTTP 200 -> Payment Success -> one physical
print. Then arrange one supervised Live Mode transaction on the intended kiosk;
inspect the provider delivery log and matching backend transaction. Do not use an
active customer's job for testing. A local mock pass is not a real payment,
provider account entitlement, RDS persistence, TLS delivery or printer test.

If confirmation stays pending: check the health flags, webhook delivery status,
same-account Live API keys, signature secret, backend logs and outbound Razorpay
connectivity. Never manually mark an unpaid job successful.

Previous backend commit for reviewed rollback: `94015c94dd99d7702e5bbf511acf911480c680b2`.
Use a separate rollback commit/release if required; preserve runtime data and .env.
The older backend lacks direct-QR payment.captured reconciliation.

Provider references:
- [Payment-to-QR lookup in the official Razorpay SDK](https://github.com/razorpay/razorpay-node/blob/master/documents/qrcode.md)
- [Payments for a QR code](https://razorpay.com/docs/api/qr-codes/gst/fetch-payments/)
