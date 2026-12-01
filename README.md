# WaterCart

**Pure Water. Delivered.**

WaterCart is a WhatsApp-first order intake and delivery management PWA for a water delivery business. It is not an ecommerce catalogue or customer shopping app.

## Product workflow

- Admin captures orders manually from WhatsApp or receives them automatically through the Meta WhatsApp Business Platform webhook.
- Incoming webhook messages create **Pending** orders only. They are never auto-confirmed.
- Admin reviews and edits customer name, WhatsApp number, delivery address and original message; confirms orders; assigns or reassigns salespeople; and manages the full order status.
- Salespeople see only their assigned deliveries and can update delivery status and delivery notes.
- Order activity records creation, status changes, assignment changes and edits.
- In-app notifications cover new orders, assignments and delivery-status updates. Web Push sends OS-level alerts to subscribed devices even when WaterCart is closed; each Admin/Salesperson enables push separately on each device.
- Admin settings include business details and notification preferences.

## Stack and deployment

- Static HTML/CSS/JavaScript PWA, deployed on Cloudflare Pages.
- Cloudflare Pages Functions API in `functions/api/[[path]].js`.
- Cloudflare D1 database: `watercart-production`, binding name `DB`.
- Main production URL: https://watercart.pages.dev
- No separate Worker deployment or frontend build step is required.

## Cloudflare configuration

The Pages project requires:
- D1 binding `DB` connected to `watercart-production`.
- Encrypted secret `BOOTSTRAP_SECRET` for the one-time first Admin setup.
- For Meta WhatsApp inbound webhooks, encrypted secrets `WHATSAPP_VERIFY_TOKEN` and `WHATSAPP_APP_SECRET`.

The D1 schema is in `schema.sql`. The production database has already been initialized. Do not re-run destructive SQL or reset production data.

Health check:
`GET /api/health`

One-time Admin setup:
`https://watercart.pages.dev/setup.html`

Never commit or share setup secrets, Meta App Secrets, access tokens or user PINs.

## Meta WhatsApp inbound webhook

The receive-only webhook endpoint is:

`https://watercart.pages.dev/api/whatsapp/webhook`

Configure it in the Meta App Dashboard under WhatsApp → Configuration (the exact menu may vary by app setup):

1. Add the encrypted Pages secret `WHATSAPP_VERIFY_TOKEN`. Choose a long random value and enter the same value in Meta's Verify Token field.
2. Add the encrypted Pages secret `WHATSAPP_APP_SECRET` using the App Secret from Meta App Settings → Basic. This is different from the Verify Token.
3. Set the Callback URL to the endpoint above and complete Meta's verification.
4. Subscribe the WhatsApp Business Account to the `messages` webhook field.
5. Send a test message to the connected WhatsApp Business number.

The GET handshake returns Meta's challenge only when the verify token matches. Every POST is validated against `X-Hub-Signature-256` using the Meta App Secret. Webhook message IDs are used for duplicate suppression, so Meta retries do not create repeated orders.

Inbound messages create Pending orders using the WhatsApp contact profile name (when provided), sender number and message text. Missing names use a review placeholder. Media attachments are not downloaded; shared WhatsApp location pins and structured address replies are captured when supplied. Review missing address details in WhatsApp and complete the order in WaterCart. The webhook does not send WhatsApp replies or outbound messages, so no permanent access token is required for inbound-only capture.

## API overview

- `GET /api/health` — D1 connectivity.
- `POST /api/setup` — one-time Admin bootstrap.
- `POST /api/login`, `POST /api/logout`, `GET /api/me` — server-side session authentication.
- `GET /api/state` — role-filtered orders, users, settings and notifications.
- `GET /api/push/public-key`, `POST /api/push/subscribe`, `POST /api/push/unsubscribe` — per-device Web Push subscriptions.
- `POST /api/orders` — Admin manual WhatsApp order capture.
- `GET /api/orders/:id/history` — order activity timeline.
- `PATCH /api/orders/:id` — Admin order management or assigned-salesperson delivery updates.
- `PUT /api/settings` — Admin settings and notification preferences.
- `GET /api/whatsapp/webhook`, `POST /api/whatsapp/webhook` — Meta verification and inbound message processing.

PINs are stored as PBKDF2-SHA-256 hashes with per-user random salts. Session tokens are stored only as SHA-256 hashes and issued through secure HttpOnly cookies. API responses are not cached.

## Known next steps

- Configure Meta webhook secrets and subscribe the business number to the `messages` field.
- Test a real inbound message and confirm one Pending order appears, then test duplicate webhook delivery.
- Test Admin-to-salesperson assignment and the complete delivery lifecycle on real devices.
- Add media download/location parsing if the business workflow needs it.
- Background push keys are generated automatically by the API and encrypted at rest using the existing BOOTSTRAP_SECRET. No VAPID key needs to be copied into GitHub or manually added to Cloudflare.

## Local preview

Run a local static server from the repository root:

```bash
python3 -m http.server 8080
```

Open http://localhost:8080. Authenticated API features require the deployed Cloudflare Pages environment and D1 binding.


## Background Web Push setup

WaterCart provisions its own P-256 VAPID key pair automatically the first time an authenticated device requests `/api/push/public-key`. The private key is encrypted with AES-GCM using a key derived from the existing Cloudflare Pages `BOOTSTRAP_SECRET`, then stored encrypted in the D1 `push_vapid_keys` table. Only the public key is returned to the browser. No private key is included in the repository, frontend bundle, or phone.

**Keep `BOOTSTRAP_SECRET` stable.** WaterCart needs it to decrypt its stored VAPID private key. If it is changed or removed, background push signing will stop until the key is re-provisioned and devices subscribe again.

Push payloads are encrypted using the Web Push `aes128gcm` content encoding. Each Admin and salesperson signs in on each device, opens Notifications, taps Enable alerts, and allows notifications. Subscriptions are stored per account and device in D1. New-order, assignment, and delivery-status notifications can then reach subscribed devices while WaterCart is closed, subject to browser and operating-system delivery policies.

Android Chrome supports Web Push. On iPhone/iPad, install the PWA to the Home Screen and enable notifications for the installed app.
