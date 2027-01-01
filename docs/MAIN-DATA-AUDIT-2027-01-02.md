# Main D1 and B2 inventory supplement — 2027-01-02

- Audit date: 2027-01-02 (UTC+3:30)
- Product source of truth: `main`
- This is a read-only supplement to the 2026-12-29 baseline. No D1, B2, Worker secret, or user data was modified.
- Main Worker commit deployed: `6715785649ee6ca3a8bd9bb94a84280da082db0b`
- Main Worker deployment: version 233; Main health check passed; two bounded B2 media HEAD probes returned HTTP 200.

## All Cloudflare D1 databases found

| Database | Read-only result | Interpretation |
|---|---:|---|
| `bankresaneh-central` | 1,310 shows; 37 categories; 4 active users (1 super-admin); 378 active media rows; 538 activity rows; 6 sessions; 26 show revisions | Current Main source of truth |
| `bankresaneh-central-qa` | 1,309 shows; 37 categories; 4 active users (1 super-admin); 510 active media rows; 1,047 activity rows; 8 sessions | Historical QA data only; do not revive QA or use it as product source |
| `bankresaneh-test` | 0 shows; 0 users; 0 media rows; 0 activity rows; 0 sessions | Legacy empty test database |
| `bankresaneh-main-preview` | No application tables | Empty/unused preview database |
| `bankresaneh-media-preview-20261226` | 0 shows; 1 active user (1 super-admin); 2 media rows (5,688,956 bytes); 3 activity rows; 1 session | Isolated compression experiment; not production |

Main media metadata totals 150,676,903 bytes. Active media by type: backups 1, image 90, images 267, social-videos 4, video 16.

Main media metadata checks found:
- 0 missing object keys;
- 0 invalid/missing SHA-256 values;
- 0 invalid/non-positive sizes;
- 0 duplicate active object-key groups;
- 0 active media references to a missing show.

These checks validate D1 metadata only; they do not prove every object currently exists in B2. The 37 category labels also remain a separate reconciliation item against older documentation that referred to 40.

## Backblaze B2 Worker configuration inventory

The Cloudflare Worker configuration exposes three B2 bucket targets:

| Worker | Configured bucket | Region | D1 |
|---|---|---|---|
| `bankresaneh-visual-preview` (Main) | `bankresaneh-media-prod` | `us-east-005` | `bankresaneh-central` |
| `bankresaneh-visual-preview-qa` (historical only) | `bankresaneh-media-test` | `us-east-005` | `bankresaneh-central-qa` |
| `bankresaneh-media-compression-preview` (isolated experiment) | `bankresaneh-media-compression-preview` | `us-east-005` | `bankresaneh-media-preview-20261226` |

The Main, historical QA and compression-preview Workers each have the expected generic B2 key secret bindings (`B2_KEY_ID`, `B2_APPLICATION_KEY`). Secret values were not read or exposed. Other inspected preview/migration Workers do not have B2 bindings.

### B2 object inventory status

- Main deployment pipeline verified Main health and two existing media objects using bounded HEAD requests; both returned HTTP 200.
- Full bucket inventory is **not yet complete**. The manager-only read-only endpoint `GET /api/central/v1/media/bucket-audit` uses S3 ListObjectsV2 and returns bucket, object count, total bytes, pages scanned, completion status, and aggregate prefix totals without returning object keys.
- That endpoint requires an authenticated manager session. No session token or B2 secret was read, requested, or stored during this audit.
- Run the endpoint separately on each bucket's own Worker/session if historical buckets are to be inventoried. Do not treat the D1 media-row count as the B2 object count.
- No B2 upload, overwrite, deletion, copy, lifecycle change, or versioning change was performed.

## VPS track

- Active preparation branch: `feat/vps-first-release-architecture-2026-12-29`.
- It remains a documentation-only branch. Before this audit supplement it was 11 commits ahead and 19 behind Main; after this supplement it is 12 commits ahead and 19 behind Main. Its unique changes are release/VPS planning and D1 dependency/data audit documents.
- Older plan branch: `docs/vps-full-migration-plan-2026-12-23`; retained for historical reference only.
- Neither VPS branch is merged into Main. No VPS was purchased/provisioned and no DNS/API cutover was performed.
- Current release remains Main Worker + Main D1 + existing private B2. VPS/PostgreSQL migration remains a later, separately gated phase; B2 remains the initial object store after that migration unless separately approved.
- No 100 GB media cap is introduced.

## Actions still required

1. Complete authenticated read-only ListObjectsV2 inventory for each bucket to reconcile actual B2 objects/bytes with D1 media metadata.
2. Verify B2 object existence and checksums for all referenced Main media; investigate orphan objects and missing references.
3. Preserve Main D1 and all B2 sources; no deletion or bulk rewrite until a separate approved migration/cutover.
4. Keep VPS backend work separate from the Main release and update this branch only with reviewable migration preparation.
