# Main D1 dependency inventory for VPS migration

Date: 2026-12-29
Source branch: `main` at `abb45ac1d27da28a1764def61c85fab88d97abc7`

This inventory was produced from GitHub code search for `getCentralDatabase` in `salbeheshti-lang/banke-rasane`. It found **60 source/test files**. This is a coupling inventory, not a claim that every file is a public endpoint.

- `src/lib/central-d1.ts` is the current D1 access/authentication boundary. It exposes D1-specific statement semantics and session lookup.
- Main API route handlers call the D1 helper directly; there is no single remote Bun API proxy that can be swapped to PostgreSQL by changing one URL.
- `src/app/api/central/v1/health/route.ts` hard-codes `provider: cloudflare-d1` and queries SQLite/D1 system tables.
- `src/app/api/[...path]/route.ts` intentionally returns HTTP 503 inside the Cloudflare runtime; its generic proxy is for local Node/Electron only.
- `mini-services/api-service/index.js` is Bun + `bun:sqlite`; its `migration-manifest.mjs` lists that service's SQLite tables. It is not the full Main D1 schema or a drop-in backend.
- A VPS cutover therefore needs a backend-neutral data/repository layer and PostgreSQL implementation while preserving route contracts and permission enforcement. The D1 implementation should remain available until parity and rollback checks pass.

## Core data and user access

- `src/lib/central-d1.ts`
- `src/app/api/central/v1/profile/route.ts`
- `src/app/api/central/v1/auth/me/route.ts`
- `src/lib/central-auth.ts`
- `src/app/api/central/v1/shows/[num]/route.ts`
- `src/app/api/central/v1/permissions/route.ts`
- `src/app/api/central/v1/auth/logout/route.ts`
- `src/app/api/central/v1/auth/qa-reset/route.ts`
- `src/app/api/central/v1/users/route.ts`
- `src/app/api/central/v1/shows/[num]/history/route.ts`
- `src/app/api/central/v1/auth/password-challenge/route.ts`
- `src/app/api/central/v1/auth/challenge/route.ts`
- `src/app/api/central/v1/auth/login/route.ts`
- `src/app/api/central/v1/shows/[num]/image/route.ts`
- `src/lib/server-auth.ts`
- `src/app/api/central/v1/profile/avatar/route.ts`
- `src/app/api/central/v1/auth/change-password/route.ts`
- `src/app/api/central/v1/users/[id]/route.ts`

## Archive and shared records

- `src/app/api/central/v1/shows/route.ts`
- `src/app/api/central/v1/genres/route.ts`
- `src/app/api/central/v1/favorites/route.ts`
- `src/app/api/central/v1/suggestions/route.ts`
- `src/app/api/central/v1/analytics/track/route.ts`
- `src/app/api/genres/[id]/file/route.ts`
- `src/app/api/central/v1/activity/route.ts`
- `src/app/api/central/v1/settings/suggestions/route.ts`
- `src/app/api/central/v1/shows/[num]/history/route.ts`
- `src/app/api/central/v1/genres/[id]/file/route.ts`
- `src/app/api/central/v1/analytics/report/route.ts`

## Settings, reports and usage

- `src/app/api/central/v1/research-usage/route.ts`
- `src/app/api/central/v1/settings/report/route.ts`
- `src/app/api/central/v1/settings/suggestions/route.ts`
- `src/app/api/central/v1/settings/social-publishing/route.ts`
- `src/app/api/central/v1/settings/media-optimization/route.ts`
- `src/app/api/central/v1/settings/logo/route.ts`
- `src/app/api/central/v1/settings/ai/route.ts`
- `src/app/api/export-pdf/route.ts`
- `src/app/api/export-pdf-file/route.ts`
- `src/app/api/central/v1/ai-usage/route.ts`
- `src/app/api/central/v1/settings/ai/test/route.ts`

## Media and storage

- `src/app/api/media/[id]/route.ts`
- `src/app/api/genres/[id]/file/route.ts`
- `src/app/api/central/v1/media/audit/route.ts`
- `src/app/api/central/v1/media/route.ts`
- `src/app/api/central/v1/shows/[num]/image/route.ts`
- `src/app/api/central/v1/profile/avatar/route.ts`
- `src/app/api/central/v1/genres/[id]/file/route.ts`
- `src/app/api/central/v1/media/import-image/route.ts`

## AI, research and external integrations

- `src/app/api/central/v1/translate/route.ts`
- `src/app/api/central/v1/developer-contact/inbox/route.ts`
- `src/app/api/central/v1/decor-source-reviews/route.ts`
- `src/app/api/central/v1/developer-contact/webhook/route.ts`
- `src/app/api/central/v1/social-bot/discover/route.ts`
- `src/app/api/central/v1/social-bot/official-publishers/route.ts`
- `src/app/api/central/v1/social-bot/config/route.ts`
- `src/app/api/central/v1/developer-contact/route.ts`
- `src/app/api/central/v1/decor-ai-analysis/route.ts`
- `src/app/api/central/v1/social-bot/publish/route.tsx`
- `src/app/api/central/v1/decor-specialist-research/route.ts`
- `src/app/api/central/v1/optimize-decor-text/route.ts`
- `src/app/api/central/v1/optimize-program-text/route.ts`
- `src/app/api/central/v1/program-analysis/route.ts`
- `src/app/api/central/v1/fetch-show-info/route.ts`

## Routing tests

- `scripts/test-cloudflare-central-routing.cjs`
- `scripts/test-preview-output-contracts.cjs`

## Migration test requirements

- Route-by-route response contract tests against D1 and PostgreSQL implementations.
- Login/session expiry/password challenge/logout parity.
- Owner/super-admin immutable account tests across every user-management operation.
- Stable primary-key preservation and sequence reset after import.
- Row counts, relationships, null/empty handling, JSON/BLOB handling, timestamps, and deterministic checksums.
- Concurrent writes, transaction rollback, unique constraints, pagination/search, and audit-log ordering.
- Full restore test from an encrypted backup created outside the VPS.
