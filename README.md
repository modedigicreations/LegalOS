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

Authenticator set-up shows a QR code to scan (drawn in the browser; the key never
leaves it), with the key and an `otpauth://` link as fallbacks. This applies on
registration, platform set-up, the staff invite notice, and **Security** for staff
who have not yet turned two-step sign-in on (`GET /api/v1/auth/mfa/setup`, refused
once it is on).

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

## Court diary and litigation deadlines

Add a court case to any matter (court, suit number, judge, courtroom, the side
you act for) with its first date. After each sitting, **Record what happened**
in one step: the outcome, the date it was adjourned to, who appears next time,
an internal note, and the deadlines that sitting started. LegalOS then:

- closes the date and puts the next one in the diary, with email reminders to
  the lawyer appearing (7 days and 1 day before);
- creates each rule deadline as an ordinary deadline (in the firm register,
  with reminders 7, 3 and 1 days before, due by 4pm Lagos time);
- posts a plain update to the client portal, unless you untick it (internal
  notes and adjournment reasons are never shown to clients).

**Court diary** lists who is in which court, day by day, and every past date
whose outcome hasn't been recorded. **Rules, calculator & holidays** has the
deadline calculator, the time limits, and the firm's holiday calendar.

How days are counted: the start day isn't counted; for periods of 6 days or
less, weekends and public holidays aren't counted; a period ending on a day the
registry is closed runs to the next working day. Fixed federal holidays and
Easter are built in. Firms add Sallah and Maulud holidays when declared, and
court vacations (a deadline that lands in a vacation is flagged, not moved).

Time limits: the appeal periods come from the Court of Appeal Act and the
Supreme Court Act. Every other day count (Lagos High Court, Federal High Court
and Court of Appeal rules) is a default that a partner must check against the
current rules and confirm, or correct, on the rules page. Unconfirmed rules are
labelled "Check before relying", and each deadline they create says so.

### Announcements

Platform admins post notices under **Platform → Announcements** to firm staff,
portal clients or both. Each shows as a banner after sign-in for 30 days, until
the person dismisses it or an admin withdraws it, and can also be emailed
(sent in the background; a restart resumes without emailing anyone twice).
Posting and withdrawing need the admin's authenticator code.

## Client account (trust money)

Money the firm holds for clients, kept matter by matter and per designated client bank account
(Workspace → **Client money**, and the **Client money** tab on each matter).

- **Money in** is recorded at once, with the date it reached the account, who paid it and why, and optional evidence from the Matter Vault. The client can be sent a timeline note; their portal money statement always shows every posted movement.
- **Money out** (payment to a third party, transfer of billed fees to the office account, refund) is a request. Someone **other than the requester** with `client_money:approve` must approve it. Where the firm requires MFA step-up, approval asks for an authenticator code.
- **No matter is ever overdrawn.** A request can't promise more than the client holds after other pending payouts. On approval, a database trigger locks that matter's money in that account and refuses any posting that would take the balance below zero, so one client's money can never pay for another, even when two approvals race.
- **Fees** can only be taken once billed (`INVOICED`), for no more than the fee, once. Approval marks the fee `PAID`, which is final. If the money goes back, record it as a receipt from the office account.
- **Nothing is edited or deleted.** The app role cannot delete entries. The trigger allows only one change: a pending payout being approved or rejected. A mistake is put right with a reversal, which is itself checked against the balance and can't be reversed again.
- **Reconciliation:** enter the closing balance from the bank statement. LegalOS shows the ledger at that date and the balance per matter, needs an explanation for any difference, and freezes the signed-off result (no update or delete). An account not reconciled for 31 days is flagged.
- **Dormant balances:** money that hasn't moved for a year is flagged so the firm returns it or gets instructions.
- **Client statement:** the portal shows clients with the CLIENT role every posted movement on their matter, with a running balance. It never shows approval notes or rejected requests.

Permissions:

| Permission | Who |
| --- | --- |
| `client_money:read` | Partners, lawyers, paralegals, finance, compliance officer |
| `client_money:record` | Partners, lawyers, paralegals, finance |
| `client_money:approve` (step-up) | Managing partner, partners |
| `client_money:reconcile` (accounts and reconciliation) | Managing partner, partners, finance |

LegalOS keeps the ledger. It does not move money at the bank. Check the firm's obligations under the
Rules of Professional Conduct and its regulators' guidance on client accounts.

## Fee notes

Bills to clients, numbered and kept matter by matter (Workspace → **Fee notes**, and the **Fees** tab on each matter).

- **Issuing:** tick the unbilled, billable fee and disbursement entries, say who is billed (individual, company or government) and issue. Numbers are gapless per firm and year (e.g. `FN/2026/0001`). The entries become `INVOICED` and can't go on a second fee note.
- **VAT and WHT:** when the firm is registered for VAT, VAT (7.5% by default) is charged on fees, not disbursements. For companies and government, the note shows the withholding tax they deduct from fees (10% by default; set the rate in settings) and the cash to pay. The WHT part is settled when the credit note arrives (record it as a "WHT credit note" payment).
- **Bank transfer first:** the managing partner saves the firm's office account(s) in **Fee notes → Settings → Where clients pay**. Changing them asks for a fresh authenticator code and is written to the audit ledger (showing only the last four digits), because a swapped account number is how fee payments get stolen. Each fee note keeps a copy of the account it was issued with, so a later change never alters a note already sent.
- **"I have paid":** on the portal the client sees the account number (with a copy button), the note number to quote, and a warning that the firm never changes its bank details by email, phone or WhatsApp. After paying, they tell the firm the amount, date and transfer reference, and can attach the receipt (if the firm lets that client upload files; receipts are quarantined like any portal upload). Nothing is recorded until the firm checks its bank statement. **Payments to confirm** on the Fee notes page lists these. Confirming records the payment on the note; rejecting tells the client why. A notice is decided once and never edited, and a client can have at most three waiting on one note.
- **Payments:** bank transfer, cheque, cash or POS can also be recorded directly, never more than is due. A note is part paid, awaiting the WHT credit note, or paid. When it is paid, its entries become `PAID`. A payment recorded by mistake is reversed with a reason, never edited or deleted.
- **From client money:** on the Client money tab, a transfer to the office account can pay an open fee note. When it is approved, the payment is recorded on the fee note.
- **Cancelling:** only a fee note with no payments can be cancelled. Its entries go back to unbilled; the number stays used.
- **Fixed once issued:** a database trigger refuses changes to an issued note's lines and totals.
- **Owed to the firm:** the Fee notes page shows aged debtors (not yet due, 1–30, 31–60, 61–90, over 90 days late) and WHT credit notes still awaited.
- **Scale fees:** settings can hold percentage scales (with a minimum). When recording a fee on a property matter, LegalOS works out the fee from the agreed price. Check the rates against the current Remuneration Order.
- **Printing:** each note opens as a document that prints cleanly on A4 or saves as PDF.
- **Portal:** the portal user with the CLIENT role sees the firm's fee notes on their matter and can open, print and pay them.

### Optional: card payments (Paystack)

Not needed to get paid. It only adds a "Pay by card" button to the portal, and the firm must first open a Paystack
business account and pass Paystack's checks. When that is done, the managing partner (or anyone with `fee:manage` and `tenant:manage_security`) connects the firm's own Paystack
secret key in **Fee notes → Settings**. LegalOS checks it with Paystack, stores it encrypted, and only shows the last
four characters. Clients can then press **Pay by card instead** on their portal; the money goes straight into the firm's
Paystack account. The payment is recorded when the client comes back from Paystack, or when Paystack calls the
webhook. In Paystack, set the webhook URL to the **API** address followed by `/api/v1/webhooks/paystack`. The webhook
is checked against Paystack's HMAC-SHA512 signature, every payment is confirmed with Paystack before it is
recorded, and a payment is never recorded twice. Anything paid over the amount due is kept aside as unapplied.

`PAYSTACK_API_BASE` changes the Paystack API address. Set it only in tests; leave it unset in production.

Permissions: `fee:read` to see fee notes; `fee:manage` to issue them, record payments and change settings.

## s.84 certificates and court bundles

Open a matter and choose **Evidence & bundles**. You need `vault:upload` to make changes. Anyone with `vault:read` can view and download.

**Evidence & bundles** in the sidebar lists every certificate and bundle across the firm. It shows drafts, final certificates still waiting for a signed copy, and bundles in progress or finished. Each row links to its matter. Restricted matters you cannot open, and matters you are walled off from, are left out.

### Electronic signatures

Open a matter and choose **Signatures**, then **Send a document for signature**. Pick a PDF from the Matter Vault and tick who signs: clients on the matter (through their portal) and colleagues who can open the matter. Tick **Sign in this order** if each person should wait for the one before. A client can only be asked to sign a document that is shared with them in their portal.

- Each signer downloads and reads the exact PDF (its SHA-256 fingerprint is shown), types their name, can draw a signature, and agrees to sign electronically. Staff also enter their authenticator code.
- When the last person signs, LegalOS adds a footer to every page and a signing certificate at the end, listing each signer, the time, how they were identified, their IP address and the document fingerprint. The signed PDF is saved as the next version of the same document.
- A signer can decline with a reason; anyone with `vault:upload` can cancel a request that is still open. A finished, declined or cancelled request never changes.
- A final s.84 certificate can be sent for signature from **Evidence & bundles**. LegalOS turns it into a PDF, shares it with the client signers, and attaches the signed PDF as the certificate's signed copy.
- **Signatures** in the sidebar shows what is waiting for you and everything out for signature across the firm. Clients see **To sign** in their portal.
- The database enforces that only the named signer can sign their line, and only LegalOS can mark a request complete.

Electronic signatures are recognised in Nigeria (Evidence Act 2011 s.93; Cybercrimes Act 2015 s.17), but not for every document: wills and other testamentary documents, birth and death certificates, and, on some readings, court processes and affidavits are excluded. LegalOS shows this warning; the firm decides.


- **s.84 certificate:** pick the computer-generated documents from the Matter Vault. Enter who signs, what the computer was used for, the period, the devices, how the documents were produced, and whether the computer worked properly. LegalOS drafts the certificate to cover s.84(2)(a) to (d) and s.84(4) of the Evidence Act 2011. It lists each document by its SHA-256 fingerprint.
  - **Finalise and lock** dates the certificate and fixes the wording. The database refuses later edits.
  - Print it, have it signed, upload the signed scan, and attach it with **Attach signed copy**.
  - A certificate can be withdrawn with a reason. It cannot be withdrawn while a draft bundle uses it.
  - The wording is a starting point: settle it yourself. The Act was amended in 2023, and courts' practice differs.
- **Court bundle:** start a bundle (title, optional case heading, exhibit prefix such as `C`), then add documents in order. You can move items up and down and remove them while the bundle is a draft. Exhibits are renumbered automatically.
  - Accepted files: PDF, PNG, JPEG and plain text. Save Word files as PDF first. A bundle can hold up to 300 documents and 80 MB of source files.
  - **Download draft** gives a PDF watermarked DRAFT on every page.
  - **Finish bundle** builds the final PDF: cover, index with page ranges, each exhibit stamped "Exhibit C1" with "Page N of M", each s.84 certificate after the first exhibit it covers, and an integrity schedule of SHA-256 fingerprints. The PDF is saved to the Matter Vault as an internal Court process document, and the bundle is locked. To change a finished bundle, start a new one.
- Every step is written to the audit trail.

## Property completion tracker

Open a property matter and choose **Completion**. Ten steps take the matter from accepted offer to registered title and possession:

1. Offer accepted
2. Searches done
3. Contract signed
4. Price paid
5. Deed executed
6. Deed stamped
7. Consent applied for
8. Consent granted
9. Registered
10. Possession handed over

For each step you can:
- record the date it was done, with an optional reference, a note for the team, and proof from Documents;
- mark it **not needed** on this matter, with a reason (for example, no consent on a direct state allocation);
- reopen it.

You need `matter:update` and `obligation:manage` to record steps. Anyone with `matter:read` can view them.

**Deadlines.** Recording one step starts the clock on the next. Each deadline goes into **Deadlines**, with email reminders 7, 3 and 1 days before it is due. A deadline is met when its step is recorded, and cancelled when the step is reopened or marked not needed.
- **Deed executed:** stamp it within 30 days (Stamp Duties Act).
- **Deed stamped:** apply for Governor's consent within 30 days. This is a firm target, not a legal limit, and is labelled as one.
- **Consent granted:** register the deed within 30 days. Also a firm target.

**Completions page** (`/workspace/property`): every open property matter, showing the next step, progress, the next deadline, and matters with no progress in 30 days. You can filter by overdue, stalled or complete, and by the step each matter is waiting on.

**Client view.** Portal parties see the steps and their dates on their matter page. They never see your notes, references or proof. By default the client and the buyer see it; the seller (usually the other side on a purchase) only if you tick it. Change this, or turn sharing off, per matter under **Target date and client view**, where you can also set a target completion date.


## Company secretarial (CAC)

Open a compliance or contracts matter and choose **Company secretarial**. Add the client's private or public company, company limited by guarantee, business name or incorporated trustees, with:
- its CAC number (RC, BN or IT);
- its date of registration and registered address;
- optionally, the last annual return filed and the date of the last AGM.

**Filings LegalOS schedules.** Every filing that is due is also an obligation of type FILING, due at 16:00 Lagos time. It appears in Deadlines and sends email reminders 30, 14, 7 and 1 days before it is due.
- **Annual return:** due on the anniversary of registration, starting the year after registration. Recording one as filed (or not needed) schedules the next year's.
- **AGM (companies not marked exempt):** due 18 months after incorporation, then no more than 15 months after the last one (CAMA 2020).
- **Change filings:** a new or departing director, secretary or person with significant control, an allotment or transfer of shares, or a new registered address each adds a filing, due 14 days after the change (15 for a return of allotment). Where a period is the usual practice rather than a statutory rule, the screen says so. Any due date can be changed.

**Registers.** The registers of directors, secretary, shareholders, persons with significant control, proprietors or partners, and trustees keep their history:
- People who leave stay on the register with the date and reason.
- An entry can only be closed, never rewritten. The database blocks any other change.
- Rows are never deleted.
- A company cannot lose its last director (or, for a Plc, go below two) until a replacement is added.
- A company can have only one current secretary.

**Status.** Marking a company struck off or wound up closes everything still due.

**Who sees what.**
- The firm-wide **Company secretarial** page lists every company, its next filing and what is overdue or due in the next 90 days.
- If sharing is on, the client sees each filing's title, due date and whether it has been filed. They never see notes, CAC references or the registers.
- You need `matter:update` and `obligation:manage` to make changes. Anyone with `matter:read` can view.


## Client updates and WhatsApp

Every matter has a **Client updates** tab. An update is a short message to the people on the matter. You choose who gets it: the client, buyer, seller, agent, surveyor or external counsel. The other side's counsel and regulators are never offered.
- Every update appears under **Updates from your lawyer** in the recipient's portal.
- People who have agreed to WhatsApp also get it there. The WhatsApp message carries the firm's name, the matter reference, a link back to the portal and a warning about payment scams.
- A matter can send at most 20 manual updates a day.
- Updates are never edited or deleted.

**Consent.** Nothing goes to WhatsApp until the person agrees.
- Staff can record agreement, with the number and a note of how they agreed (for example "signed engagement letter, 3 Dec").
- Clients can turn WhatsApp on or off themselves in the portal.
- If a client turns it off, only they can turn it back on. The database enforces this.
- Messages already queued for someone who opts out, changes number, or is no longer in the audience are not sent.
- Numbers like 0803 123 4567 are stored as +2348031234567.

**Automatic updates.** These are off by default and switched on per matter. When on, the client is told about:
- court dates set or cancelled, and court outcomes;
- fee notes issued and payments received. These messages never carry bank details: the client is sent to the portal to pay.
- property completion steps done;
- CAC filings made.

Only events the client can already see in the portal are sent.

**Delivery.** A background sender delivers WhatsApp messages and retries failures up to five times. The tab shows each person's delivery status. If WhatsApp isn't configured, updates still reach the portal and the tab says so.

**Setting up WhatsApp (Termii).**
1. WhatsApp only lets a business start a conversation with an approved template. Create a utility template in Termii with the placeholders `firm`, `reference`, `message` and `link`.
2. Once it is approved, set `TERMII_API_KEY`, `TERMII_WHATSAPP_TEMPLATE_ID` and `TERMII_WHATSAPP_DEVICE_ID` (from the Manage Device page).
3. Check Termii's current docs before going live. The field names for the template endpoint have differed between their documentation pages.
4. Without the template settings, `TERMII_API_KEY` and `TERMII_SENDER_ID` send plain WhatsApp text. WhatsApp may not deliver that outside a conversation the client started.

Replies are not read by LegalOS. The message tells clients to use the portal or call the firm.

## Compliance and conflict check

**Conflict check** (Compliance page, or a matter's Compliance tab). Enter the names involved and who each one is: the proposed client, the other side, or someone related. LegalOS searches every name the firm holds:

- clients and other parties on matters
- the other side in court cases
- contract counterparties
- CAC companies, directors and shareholders
- names billed on fee notes
- client-money payers and payees
- names from enquiries the firm declined

Matching ignores titles and company words (Chief, Alhaji, Ltd, Plc) and allows one-letter slips in longer names. A match is marked **adverse** when the new work would put the firm against someone it acts or acted for, or on behalf of someone it was against.

- **No matches:** the check is cleared automatically.
- **Any matches:** a partner, compliance officer or managing partner decides. The choices are clear, waived with consent (a note is required) or declined (a note is required). The decision is final. If something changes, run a new check.
- **Matches in restricted matters:** these are counted for everyone, but the matter and the name on file are shown only to people who can open that matter. Only someone who can see every match can clear or waive the check.
- **Declined enquiries:** the names are kept and found by later searches.

**Requiring a check before a matter is opened** (Compliance → Settings). The new-matter form then asks for a check that is cleared or waived, less than 90 days old and not yet used. Each check opens one matter. Matters created by a cross-module handoff are exempt.

**Client due diligence.** Record due diligence for each client on the matter's Compliance tab:

- the ID seen (only its last 4 characters are stored; the copy itself goes in Documents)
- the date it was checked
- the risk level
- whether the client is a politically exposed person (PEP)
- for companies, who owns or controls them

PEPs are always high risk. High-risk clients need a source of funds and approval by a partner or compliance officer who did not record the check. Reviews fall due after 12 months for high-risk clients and 36 months for others (configurable). Earlier records are kept, never edited.

**Cash.** Client-money receipts record how the money arrived. Cash needs a written reason when either:

- cash from the same payer on the matter over 7 days goes over ₦5m, or
- it is not in naira.

The ₦5m limit is configurable. This follows the Money Laundering (Prevention and Prohibition) Act 2022, s.2, which sets ₦5m for individuals and ₦10m for companies. Flagged cash is listed on the Compliance page. LegalOS does not file reports with the NFIU or SCUML; that decision stays with your compliance officer. Check the limits against current rules.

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
| `TERMII_*`, `NOTIFY_EMAIL_WEBHOOK_*` | optional; SMS and WhatsApp (`TERMII_WHATSAPP_TEMPLATE_ID` + `TERMII_WHATSAPP_DEVICE_ID` for client updates), or an email webhook when Resend isn't set |
| `CLIENT_UPDATE_SWEEP_INTERVAL_MS` | optional; how often queued WhatsApp updates are sent (default 30000; 0 turns it off) |

Web service: `LEGALOS_API_URL=http://${{@legalos/api.RAILWAY_PRIVATE_DOMAIN}}:4200`,
`LEGALOS_WEB_FORWARD_CLIENT_IP=true`, and once a custom domain is attached
`LEGALOS_PUBLIC_URL=https://your-domain` — page visits on any other hostname
(e.g. the `*.up.railway.app` address) then get a 308 redirect to it, and it is
used for canonical links, `robots.txt` and `sitemap.xml` (read at build time,
so redeploy after changing it). Set the API's `CORS_ORIGINS` to the same URL.
