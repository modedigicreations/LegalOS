# LegalOS — Security-First Platform for Legal Work & Compliance

> **Product Guardrail:** *LegalOS tracks, organises and documents legal work. It does not certify title, give legal advice, or replace professional or company-secretarial judgement.*

## Monorepo Architecture

- `packages/contracts` — Shared Zod schemas, RBAC/Step-Up MFA permission matrices, Nigerian & configurable conveyancing template packs, AI review & milestone-gated payment state machines.
- `packages/crypto` — Per-tenant `AES-256-GCM` envelope encryption with `AAD` context binding, `scrypt` password hashing, RFC 6238 TOTP MFA, `SHA-256` WORM chain-of-custody verification, and `HMAC-SHA256` hash-chained audit engine.
- `packages/db` — PostgreSQL schema with `ENABLE/FORCE ROW LEVEL SECURITY`, non-superuser `legalos_app` role, Ethical Wall & Party-Role RLS predicates, and database WORM immutability triggers.
- `packages/adapters` — Read-only `0o444` WORM Document Vault & Quarantined Intake Storage, Zero-Retention AI Document Intelligence analyzer, and pluggable Email/SMS/WhatsApp notification dispatcher.
- `apps/api` — NestJS High-Assurance REST API (Workspace Auth, Unified Cross-Firm Client Portal Auth, Refresh Token Rotation + Reuse Family Revocation, Step-Up MFA Guard, Matter & Property Conveyancing Engine, Audit Chain Verifier).
- `apps/web` — Next.js 16 Law Firm Command Center & Unified Client Portal (`"One Client, One Portal"`).
- `tests/security` — Live PostgreSQL + NestJS adversarial security & isolation test suite.

## Commands

```bash
# Build all workspaces (contracts, crypto, db, adapters, api, web)
npm run build

# Run package unit tests (@legalos/contracts & @legalos/crypto)
npm run test

# Run full adversarial PostgreSQL RLS, Ethical Wall, WORM & Audit Hash-Chain suite
npm run test:security

# Phone-width (390px) browser run of the whole product: firm, client portal,
# workspace switching and platform admin (needs a build, PostgreSQL binaries
# and a Chromium Playwright can launch)
npm run build && npm run test:e2e

# Start API & Web
npm run dev:api
npm run dev:web
```

## Web app ↔ API

The browser only talks to the web app's own origin. The web app's server-side routes
hold the session and forward API calls:

- `/api/session/{login,register,refresh,logout,switch}` — keep the refresh token in an
  httpOnly, `SameSite=Strict` cookie (`__Host-` prefixed in production). The page only
  ever holds the 15-minute access token, in memory. Logout revokes the token family.
- `/api/backend/*` — forwards to `/api/v1/*` with the bearer token and any
  `X-Step-Up-Token`; session endpoints are not reachable through it. When the API asks
  for MFA step-up, the page prompts for an authenticator code and retries.

Settings:

| Variable | Where | Default | Purpose |
| --- | --- | --- | --- |
| `LEGALOS_API_URL` | web | `http://127.0.0.1:4200` | Where the web server reaches the API |
| `LEGALOS_WEB_FORWARD_CLIENT_IP` | web | unset | `true` to pass the client IP on (only behind a proxy that sets `X-Forwarded-For`) |
| `TRUST_PROXY` | api | unset | Express `trust proxy` value, e.g. `loopback`, so per-IP rate limits see real clients |

Staff who belong to more than one workspace get a switcher in the top bar.
`/api/session/switch` asks the API for a session in the chosen workspace
(`POST /api/v1/auth/switch-workspace`, active membership in a non-suspended
workspace only), swaps the cookie and revokes the old session.

## Platform administration

Platform administrators run the LegalOS service itself. They sign in at
`/login?mode=platform` and get a separate kind of session (`PLATFORM`) that has
no workspace: it cannot reach any matter, document or client route, and
workspace sessions cannot reach `/api/v1/platform/*`. The admin can:

- list workspaces with counts only (staff, matters, open deadlines, last
  activity), never their contents;
- suspend a workspace (reason + authenticator code): its staff are refused at
  once, their sessions are revoked and the action is written to that
  workspace's audit ledger; and reinstate it.

Who is an admin is set by the API's environment:

| Variable | Purpose |
| --- | --- |
| `SUPERADMIN_EMAIL` | Comma-separated admin emails. On start-up exactly these accounts are platform admins; anyone removed loses access immediately. Unset = leave admins as they are. |
| `SUPERADMIN_INITIAL_PASSWORD` | 12+ characters. Used only to create a listed account that doesn't exist yet. That account must change it and set up an authenticator app before it can do anything. |
| `SUPERADMIN_NAME` | Display name for a newly created admin (optional). |

### Announcements

Platform admins post notices under **Platform → Announcements** to firm staff,
portal clients or both. Each shows as a banner after sign-in for 30 days, until
the person dismisses it or an admin withdraws it, and can also be emailed
(sent in the background; a restart resumes without emailing anyone twice).
Posting and withdrawing need the admin's authenticator code.

## Password reset

`/forgot-password` emails a single-use link valid for 30 minutes (only its
hash is stored; the token travels in the URL fragment). The answer is the same
whether or not the account exists. Accounts with an authenticator app must also
enter a code. A reset signs out every device and is written to each
workspace's audit ledger.

## Deploying (Railway)

API service (`npm run build:packages && npm run build -w @legalos/api`,
`npm run start -w @legalos/api`), with a Postgres service and a volume on the
API mounted at `/data`:

| Variable | Value |
| --- | --- |
| `NODE_ENV` | `production` |
| `PORT` | `4200` |
| `DATABASE_ADMIN_URL` | `${{Postgres.DATABASE_URL}}` (runs migrations, creates the `legalos_app` role) |
| `LEGALOS_APP_DB_PASSWORD` | random, 16+ characters |
| `DATABASE_URL` | `postgresql://legalos_app:${{LEGALOS_APP_DB_PASSWORD}}@${{Postgres.PGHOST}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}` |
| `JWT_ACCESS_SECRET`, `JWT_STEPUP_SECRET`, `AUDIT_HMAC_SECRET` | three different random values, 32+ characters |
| `LEGALOS_MASTER_KEK_HEX` | 64 hex characters (`openssl rand -hex 32`). Losing it makes stored TOTP secrets and documents unreadable. |
| `VAULT_LOCAL_ROOT` / `VAULT_INTAKE_QUARANTINE_ROOT` | `/data/worm-vault` / `/data/intake-quarantine` |
| `CORS_ORIGINS` | the web app's public URL |
| `TRUST_PROXY` | `uniquelocal` |
| `SUPERADMIN_EMAIL`, `SUPERADMIN_INITIAL_PASSWORD` | see above |
| `RESEND_API_KEY`, `EMAIL_FROM` | Resend API key and a sender on a domain verified in Resend, e.g. `LegalOS <noreply@yourdomain>`. Needed for password-reset emails, emailed announcements and email reminders. |
| `EMAIL_REPLY_TO` | optional reply-to address |
| `LEGALOS_PUBLIC_URL` | the web app's public URL, used for links in emails (falls back to the first `CORS_ORIGINS` entry) |
| `TERMII_*`, `NOTIFY_EMAIL_WEBHOOK_*` | optional; SMS, or an email webhook when Resend isn't set |

Web service: `LEGALOS_API_URL=http://${{@legalos/api.RAILWAY_PRIVATE_DOMAIN}}:4200`,
`LEGALOS_WEB_FORWARD_CLIENT_IP=true`, and once a custom domain is attached
`LEGALOS_PUBLIC_URL=https://your-domain` — page visits on any other hostname
(e.g. the `*.up.railway.app` address) then get a 308 redirect to it, and it is
used for canonical links, `robots.txt` and `sitemap.xml` (read at build time,
so redeploy after changing it). Set the API's `CORS_ORIGINS` to the same URL.
