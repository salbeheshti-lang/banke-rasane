# QA: reports, link descriptions and smart assistant — 2026-12-09

This work is isolated to `fix/qa-reports-users-activity-2026-12-09`, based on `fix/preview-real-acceptance-2026-12-08`. It is not deployed and must not be merged into main or the EXE release branch before user acceptance.

## Link description import
- A deliberate source-link import refreshes only `descriptionFa` when the source returns a non-empty description.
- It does not overwrite the program name, summary, category, or other curated fields.

## Smart assistant
- The first review-before-apply assistant uses the current form and metadata extracted from the submitted link.
- It must return `descriptionDecision`: `keep`, `revise`, or `insufficient_evidence`.
- A complete existing description should be kept with a clear Persian explanation.
- A link that only contributes an image/poster and has no reliable new description must not cause a description rewrite.
- Description suggestions are accepted only when the assistant explicitly decides `revise`.
- Suggestions remain a preview until the user explicitly applies them. Independent multi-source research/cross-checking remains future work.

## Excel
- The export embeds both official PNG logos with explicit 112×80 pixel extents, at left and right masthead anchors.
- The export-format integration test reopens a real generated XLSX and checks that both images and their anchors/extents survive serialization.

## Manager and viewer permissions
- Manager can view non-secret user profile fields, including phone, job title, deputy, avatar, creation date, last seen and online status.
- Manager activity view loads up to 200 events and supports text filtering.
- Viewer keeps read-only `export_reports` access by default; explicit `NONE` revokes it. The report logo GET route accepts `export_reports` for PDF generation.

## Validation and deployment
- Latest recorded CI before the final XLSX serialization test update: Cloudflare build, browser E2E, lint, preview-output contracts, native XLSX/PDF generation and preceding validation steps passed; production build was still running at the time of inspection.
- Re-run all workflows on the current head before deployment.
- Render auto-deploy is disabled; QA deployment must be explicitly performed and verified.
