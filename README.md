# WaterCart

**Pure Water. Delivered.**  
A responsive, browser-based Progressive Web App for a WhatsApp-driven water delivery operation.

## Product shape

- **One PWA, two roles:** Admin and Salesperson.
- **Passcode-only entry:** the passcode determines the account and role; there is no customer shopping portal and no separate management app.
- **Admin workspace:** dashboard, WhatsApp order inbox, order confirmation, salesperson assignment, delivery tracking, customers, reports and settings.
- **Salesperson workspace:** personal delivery queue, customer contact, product quantities, delivery location, Google Maps navigation, delivery status and history.
- **Visual system:** WaterCart blue, deep navy, aqua, white surfaces, rounded cards and responsive mobile navigation.
- **PWA shell:** web manifest, app icon and service worker for installability and cached app-shell access.

## Cloudflare backend foundation

The repository now includes a Cloudflare Pages Functions API in `functions/api/[[path]].js` and the D1 schema in `schema.sql`. The frontend is still the browser-only demo until the D1 binding is configured and the UI is migrated to the API; do not use the current demo PINs for real customer data.

### Cloudflare setup (one-time)

1. In Cloudflare Dashboard → Workers & Pages → D1, create a database named `watercart-production`.
2. Open the database Console and execute the complete contents of `schema.sql`.
3. Open the `watercart` Pages project → Settings → Functions → D1 database bindings. Add a binding with variable name `DB` and select `watercart-production`.
4. In Pages → Settings → Variables and Secrets, add a secret named `BOOTSTRAP_SECRET` with a long random value. Keep it private.
5. Let the next Pages deployment finish. Check `https://watercart.pages.dev/api/health`; it should report the database as connected.
6. Create the first administrator once by sending a POST request to `/api/setup` with header `X-Setup-Secret: <your secret>` and JSON body containing `name`, `username`, `pin` (6–12 digits), and optional `phone`. This endpoint permanently disables further setup after the first user is created.

Example setup request (replace values locally; never commit the secret):
```bash
curl -X POST https://watercart.pages.dev/api/setup \
  -H 'content-type: application/json' \
  -H 'x-setup-secret: YOUR_BOOTSTRAP_SECRET' \
  -d '{"name":"WaterCart Admin","username":"admin","pin":"CHOOSE_A_6_TO_12_DIGIT_PIN"}'
```

### API currently available

- `GET /api/health` — database binding check.
- `POST /api/setup` — one-time first-admin bootstrap.
- `POST /api/login`, `POST /api/logout`, `GET /api/me` — server-side authentication with a secure HttpOnly session cookie.
- `GET /api/state` — role-filtered state; salespersons only receive their assigned orders.
- `POST /api/orders` — admin creates a pending WhatsApp order.
- `PATCH /api/orders/:id` — admin manages order fields; assigned salesperson can update delivery status only.
- `PUT /api/settings` — admin-only settings updates.

PINs are stored as PBKDF2-SHA-256 hashes with per-user random salts; session tokens are stored only as SHA-256 hashes. The API does not expose PIN hashes. The app UI has not yet been switched over to these endpoints, and WhatsApp webhook ingestion and offline synchronization remain future integration steps.

## Run locally

This is a static PWA and does not need a build step.

Run: python3 -m http.server 8080

Open http://localhost:8080. A local static server is required for service workers; opening index.html as a file URL will not enable PWA features.

## Demo access codes

The first UI build uses browser-only demo authentication:

| Role | Passcode | Account |
|---|---:|---|
| Admin | 2468 | Admin |
| Salesperson | 1357 | Ramesh Kumar |
| Salesperson | 8642 | Priya Sharma |

Admin can add demo salesperson profiles and change their demo PINs from Settings. Demo records are saved in that browser's local storage. Use Settings → Reset demo to restore the sample dataset.

## Important: demo build vs production

This branch implements the responsive interface and interactive sample workflow. It does **not** yet connect to a live WhatsApp Business number or a server-side database.

Before real orders or real passcodes are used, implement and deploy:
1. A Cloudflare Worker API and D1 schema for users, customers, inbound WhatsApp messages, orders, assignments, delivery events and push subscriptions.
2. Server-side passcode verification using salted password hashing, session tokens, role checks, rate limiting and audit logs. Remove the browser-only demo PINs.
3. A Meta WhatsApp Business Platform webhook: verify the webhook, validate inbound events, preserve the original messages, parse product/quantity text and location messages, and create a **draft** only. Do not auto-confirm orders.
4. Idempotency for webhook retries, message-to-order grouping, admin review/confirmation and assignment notifications.
5. Web Push subscription and delivery for salesperson notifications. Browser notification delivery depends on permission and device/browser settings.
6. Production error handling, backups, access control and real-device testing.

The map illustration in the dashboard is a design preview. The Navigate action opens Google Maps with the sample order coordinates. Live customer pins must be persisted from WhatsApp location messages before production use.

## Cloudflare Pages

The project is plain static HTML/CSS/JavaScript. Connect this repository to Cloudflare Pages with no framework build command and the repository root as the output directory. Deploy from the feature branch for preview; merge to main only after review and backend configuration.

## Project files

- index.html — complete responsive UI and demo interactions.
- manifest.webmanifest — PWA metadata.
- sw.js — app-shell service worker.
- assets/watercart-icon.svg — WaterCart app icon.
- _headers — static response headers.

## Security note

The demo PINs and local storage are for visual and interaction testing only. They are not secure authentication and must not be used for live staff access or customer data.
