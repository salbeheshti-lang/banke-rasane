# Main D1 read-only audit — 2026-12-29

Database: `bankresaneh-central`
Environment: current Main Cloudflare D1
Audit type: read-only; no INSERT/UPDATE/DELETE/DDL executed.
Purpose: refresh the release/migration baseline from the live Main database, replacing older QA-era assumptions.

## Snapshot counts

| Object | Count | Notes |
|---|---:|---|
| `shows` | 1,310 | All records have a non-empty category value |
| Distinct `shows.category` values | 37 | Does not match the older planning document's 40 genres; investigate whether three labels are missing, merged, or stored elsewhere |
| `users` | 4 | Four active user accounts |
| `sessions` | 4 | Snapshot count only; sessions may expire/change |
| `media_objects` | 354 | All 354 rows had `deleted_at IS NULL` |
| `activity_log` | 418 | Current activity history rows |
| `custom_genres` | 0 | No custom-genre rows |
| `genre_files` | 0 | No genre-file rows |

Media object breakdown:

| media_type | Total | Active | Deleted |
|---|---:|---:|---:|
| `backups` | 1 | 1 | 0 |
| `image` | 90 | 90 | 0 |
| `images` | 243 | 243 | 0 |
| `social-videos` | 4 | 4 | 0 |
| `video` | 16 | 16 | 0 |

The `size_bytes` sum in D1 is metadata, not proof of the exact current B2 bucket size or object availability. Reconcile object keys and checksums against B2 separately before any migration.

## User and role snapshot

Only non-secret account fields were queried; password hashes and authentication secrets were not selected.

| username | role | active | is_super_admin | permissions |
|---|---|---:|---:|---|
| `admin` | admin | yes | yes | system owner / super-admin |
| `user1` | admin | yes | no | `add_shows, edit_shows, delete_shows, manage_genres, view_activity, export_reports, manage_users` |
| `test` | viewer | yes | no | `export_reports` |
| `user2` | manager | yes | no | `manage_users, create_admins, suspend_users, add_shows, edit_shows, delete_shows, manage_genres, manage_settings, manage_ai_models, view_activity, view_user_phone, view_user_details, export_reports` |

Important follow-up:
- `user1` does not currently have `manage_settings`. The previously approved permission change has not yet been applied/verified in this snapshot.
- Keep `manage_ai_models` owner-only; do not grant it to `user1`.
- `admin` is the protected original owner account because `is_super_admin=1`, even though the displayed role column is `admin`.
- `user2` is a manager but is not the immutable original owner (`is_super_admin=0`).
- Verify owner protection across all account-management endpoints and not only the main user edit/delete route.

## Schema inventory

The database currently exposes 45 non-internal tables/views in the read-only sqlite_master inventory. Important business tables include:

- Accounts/security: `users`, `sessions`, `login_challenges`, `login_rate_limits`
- Archive: `shows`, `custom_genres`, `genre_files`, `seeded_shows`
- Media: `media_objects`, `media_attributions`, `media_upload_reservations`
- History/audit: `activity_log`, `activity_daily_rollups`, `show_revisions`
- Settings/integrations: `app_settings`, `social_bot_credentials`, `social_official_publishers`
- AI/research usage: `ai_usage_attempts`, `ai_usage_events`, `ai_usage_meta`, `research_provider_usage`, `research_provider_cache`

This is a table inventory, not yet a full schema/data export manifest. The migration plan must inspect every table, index, trigger, foreign-key relationship, and serialized field before defining PostgreSQL parity.

## Reconciliation against previous planning notes

- The older attached note said Main D1 was empty. This is false for the current snapshot.
- The previous project audit noted 1,309 shows and 325 active media metadata records. This fresh read-only count is now 1,310 shows and 354 media object rows; treat the latest audit as the current baseline and investigate the difference rather than assuming records are equivalent across tables.
- The attached note listed 40 categories. The current direct count of distinct `shows.category` values is 37. Reconcile the three-count difference before marking archive parity complete.
- QA-era counts and QA databases are historical only. Main remains the only canonical product environment; do not revive QA for reconciliation.

## Required next audit actions

- [ ] Compare all distinct category labels with the expected genre catalogue and explain the 37 vs 40 difference.
- [ ] Inspect `media_objects.object_key` references against the existing private B2 bucket without copying or deleting objects.
- [ ] Reconcile `shows.images`, `program_images`, `videos`, `image_key`, and `media_objects` links for orphaned/missing media.
- [ ] Count and inspect relevant settings keys without exposing secret values.
- [ ] Review activity and revision retention requirements.
- [ ] Export a fresh encrypted Main D1 backup and perform restore validation only against a disposable target.
- [ ] Re-run the audit immediately before VPS migration and compare stable IDs/checksums.

