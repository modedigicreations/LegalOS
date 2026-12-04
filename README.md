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

# Start API & Web
npm run dev:api
npm run dev:web
```
