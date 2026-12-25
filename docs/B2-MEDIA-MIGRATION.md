# Safe Backblaze B2 media migration

This workflow is intentionally separate from application startup and is **read-only by default**. It copies only objects referenced by the live Main D1 `media_objects` table. It never deletes source objects.

## Buckets

- Source: `bankresaneh-media-test` (QA B2 bucket)
- Destination: `bankresaneh-media-prod` (Main B2 bucket)
- Endpoint: `https://s3.us-east-005.backblazeb2.com`
- Region: `us-east-005`

Do not reuse credentials by assumption. Configure a source application key with read access to the source bucket and a destination key with read access for preflight/verification. Destination write access is needed only for the later apply step. Never put secrets in chat, Git, Worker variables, or the manifest file.

## Local credentials

Create `.env.b2-migration.local` in the repository root (it is git-ignored) with:

```dotenv
B2_ENDPOINT=https://s3.us-east-005.backblazeb2.com
B2_REGION=us-east-005
B2_SOURCE_BUCKET=bankresaneh-media-test
B2_SOURCE_KEY_ID=...
B2_SOURCE_APPLICATION_KEY=...
B2_DESTINATION_BUCKET=bankresaneh-media-prod
B2_DESTINATION_KEY_ID=...
B2_DESTINATION_APPLICATION_KEY=...
```

The source and destination key values must be obtained from Backblaze securely. Never commit this file.

## Export the Main D1 manifest

Use a Wrangler login that can read the production D1 database. The exporter runs only this query:

```sql
SELECT object_key, size_bytes, checksum_sha256, mime_type, media_type
FROM media_objects
WHERE deleted_at IS NULL
ORDER BY object_key;
```

Run:

```powershell
node --env-file=.env.b2-migration.local scripts/export-b2-media-manifest.mjs
```

The output is written to ignored local path `tool-results/b2-media-manifest.json`. It contains object keys, sizes, MIME/media types and SHA-256 values, not application rows or credentials.

## Export and reconcile QA-referenced media (read-only)

Export only QA media objects that have an active D1 reference through programme galleries, profile avatars, genre files, media attributions, or `show_num`. Then compare those rows with the complete Main manifest. The filter keeps only QA object keys absent from Main; if a key exists with a different size, MIME type or SHA-256, it stops instead of overwriting or guessing.

```powershell
node scripts/export-b2-media-manifest.mjs --database bankresaneh-central-qa --env qa --referenced-only --output tool-results/b2-media-manifest-qa-referenced.json
node scripts/filter-b2-media-manifest.mjs --source tool-results/b2-media-manifest-qa-referenced.json --destination tool-results/b2-media-manifest.json --output tool-results/b2-media-manifest-qa-missing.json
```

The latest read-only D1 comparison found 86 QA programme media references versus 74 in Main, with 12 QA-only image IDs and no missing D1 metadata rows. The generated filter manifest contains only those 12 QA-only references if the inventories remain unchanged at run time; it recalculates from live manifests and does not hardcode the IDs.

## Dry run (read-only)

Merge the complete Main manifest with the dynamically filtered QA-only manifest. Identical keys are removed from the supplement; conflicting metadata aborts before any B2 request.

```powershell
node --env-file=.env.b2-migration.local scripts/b2-media-migration.mjs --manifest tool-results/b2-media-manifest.json --supplement-manifest tool-results/b2-media-manifest-qa-missing.json
```

The tool downloads each expected source object and verifies its actual byte length and SHA-256 against Main D1. For destination objects, it downloads and hashes any existing object. It aborts before any writes if a source object is missing/corrupt, a manifest row is invalid, or an existing destination object differs. Identical destination objects are skipped. The report lists the exact objects that would be copied.

## Apply (separate explicit approval required)

Do not add the following flags until the dry-run report is clean and the migration has been explicitly approved:

```dotenv
B2_MIGRATION_CONFIRM=copy-missing-only
B2_MIGRATION_ALLOW_NON_ATOMIC_CREATE=YES
```

Then run:

```powershell
node --env-file=.env.b2-migration.local scripts/b2-media-migration.mjs --manifest tool-results/b2-media-manifest.json --supplement-manifest tool-results/b2-media-manifest-qa-missing.json --apply
```

Apply rechecks every destination key immediately before upload, copies missing objects serially, preserves MIME type and SHA-256/category metadata, then downloads and verifies each destination object. If a destination key appears after preflight, the tool stops rather than replacing it.

**Concurrency limitation:** Backblaze's documented S3 compatibility does not establish an atomic conditional `PutObject` guarantee. The preflight plus immediate recheck is not a distributed lock. Run only one migration process and prevent other writers from using the destination bucket during apply. If this operational exclusion cannot be guaranteed, do not apply.

There is no delete command in this tool. Source objects are retained. The tool does not update D1 rows, Worker configuration, Render settings, or deploy anything.
