# QA branch and release coordination

Last reviewed: 2026-12-14

## Single source of truth

- Product development and acceptance branch: `fix/qa-reports-users-activity-2026-12-09`.
- QA Worker: `bankresaneh-visual-preview-qa` (Cloudflare QA only).
- QA D1: `bankresaneh-central-qa` (never Main D1).
- Main is a release destination only after QA acceptance.
- Do not build EXE/APK or change Main before explicit QA approval.

## PR ledger

- **#181** — existing QA acceptance/review PR. Keep it as a review record; continue all new product work on the canonical QA branch. Do not merge it into Main.
- **#232** — merged into the canonical QA branch. Its B2 safety changes are already present; do not replay them from the old integration branch.
- **#207** — Main integration PR. Park until QA acceptance and a deliberate Main diff review.
- **#229** — Main D1/B2 routing PR. Park until QA acceptance and separate Main infrastructure gates.
- **#230** — Main B2 storage safety PR. Review against the already-integrated QA safety work before any Main merge; do not copy it back into QA.
- **#231** — B2-branch selective-sync PR. Do not merge into QA; compare for unique changes only if a later release review requires them.

## Confirmed password-reset behavior

- Existing password hashes are never displayed or reversed.
- A manager/admin with permission can set a new password for eligible accounts.
- The newly assigned password is shown only in the same authorized session, in a transient UI modal, and is not stored in the database or activity log.
- The protected owner account and self-reset exclusions remain enforced.

## Saved programmes feature

- Each authenticated account has its own `user_favorites` records in QA D1.
- Users can add/remove a programme from its detail view and open the saved-programmes page from the navigation drawer.
- Favorites are keyed by authenticated user ID; the client cannot select another user's ID.
- QA D1 schema migration 0011 is additive. The QA deployment workflow applies migrations only to the configured QA database.

## Release gate

Before Main/EXE/APK/PWA release, review the canonical QA head, CI, live browser acceptance, D1/B2 parity, and open PR differences. No old preview branch is a development source.
