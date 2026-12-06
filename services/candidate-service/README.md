# Candidate service (Phase 2)

This service owns candidate accounts, exam applications, district preferences, and application fee state.

## Local setup

Run from this folder after starting the root Docker Compose services:

```powershell
npm run db:generate
npm run db:migrate
npm run db:seed
npm run dev
```

The ignored local `.env` supplies `DATABASE_URL`, `JWT_SECRET`, and `PORT`. Copy values from the root `.env.example` as needed; change local secrets before exposing the service.

## Routes

- `POST /auth/register` and `POST /auth/login`
- `GET /auth/me`, `GET /districts`
- `POST /applications` with exactly three different `districtIds`
- `GET /applications/me`, `GET /payments/:paymentId`
- Development-only `POST /simulator/payments/:paymentId/checkout`, `/callback`, and `/status-query`
- Signed gateway webhook `POST /payments/callback` using `x-gateway-signature` (HMAC-SHA256 of the JSON request body with `GATEWAY_WEBHOOK_SECRET`)

The fee is stored as 50,000 paise (₹500). Districts are seeded as District 01–30 because the assessment does not provide names. Fee waiver statuses are modeled, but approval criteria are unspecified and candidates cannot approve their own waivers.

## Verification

```powershell
npm run typecheck
npm run build
npm test
```

`npm test` runs the Scenario 1 integration test against the configured PostgreSQL database and removes its test records afterward.
