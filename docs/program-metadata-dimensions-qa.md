# Programme metadata dimensions (QA)

## Goal

Keep the archive's existing `category` taxonomy unchanged while separating four independent metadata dimensions:

1. **Structure** (`format`): exactly one primary programme form, e.g. talk show, documentary, report, interview, debate, competition/reality show, film, series, news programme, educational programme, radio programme, podcast, video podcast, or analytical monitoring.
2. **Topics**: zero or more subject areas, e.g. historical, political/civic, religious, police/crime, war/crisis, travel/adventure, agriculture/rural life, books/reading.
3. **Purposes**: zero or more intended functions, e.g. education, awareness/culture-building, information, solidarity/PSA.
4. **Features**: zero or more production/distribution/analysis properties, e.g. live, seasonal/occasion-based, deep monitoring.

The existing `category` remains the archive's original category/genre value. It must not be renamed, merged, inferred into `format`, or rewritten by this feature.

## User-confirmed interpretation of existing categories

The following are classification hints only. They are not automatic rules for every programme in a category; each record must be checked against its own description and sources.

- 17 (mourning/funeral) and 18 (war/crisis): likely documentary, report/news coverage, or interview.
- 19 (electoral debates): debate or news coverage.
- 20 (advertisements): advertisement or PSA; use the solidarity / «مواسات» label only when the content actually has that meaning.
- 21 (tree planting): culture-building / awareness purpose.
- 22 (Christmas): seasonal or celebration/occasion feature.
- 23 (police): could be documentary, reality show, talk show, film, or series.
- 24 (Ramadan): religious topic.
- 25 (travel/adventure): could be talk show, documentary, reality show, film, or series depending on the record.
- 26 (school/students): documentary or report are possibilities; inspect individual programmes.
- 27 (film criticism): requires individual review; do not infer a format from category name alone.
- 28 (constitution): political/civic topic; inspect individual programmes.
- 29 (live broadcast): a live feature, not a programme structure by itself.
- 30 (fifth column) and 31 (prison/correction): could be documentary, reality show, talk show, film, or series.
- 32 (organ donation/transplant): educational purpose.
- 33 (history/civilization): historical topic in addition to the programme's actual structure.
- 34 (radio/podcast): radio programme, audio podcast, or video podcast.
- 35 (rural/agriculture), 36 (books/reading), and 37 (investment in production): educational purpose may apply in addition to the actual programme structure.
- 38 (analytical monitoring): analytical-monitoring structure; add «رصد عمیق» as a feature/tag.
- 39 (programme décor): cross-cutting décor-analysis view; it does not constrain programme structure.

Category 40 was a temporary experimental category and was removed by the user. Do not recreate it.

## Naming

Use «ویدئوپادکست» as the concise Persian equivalent for video podcast, with «پادکست تصویری» as a display synonym if helpful. Keep «مواسات» as the user's chosen Persian label; optionally expose the English gloss “Solidarity” in help text.

## Data and migration rules

- No existing archive category values may be changed.
- No historical rows may be auto-classified from category name alone.
- Structure is single-valued; topics, purposes, and features are multi-valued.
- Keep the existing generic `tags` field distinct; do not overload it with these typed dimensions.
- Existing `format` is the current single-value structure field and should remain backward-compatible.
- Add typed multi-value storage with explicit serialization, revision tracking, API round-trip, and UI controls before using it.
- Unknown or conflicting cases remain blank/pending review; never guess.
- QA only. No Main/production D1 writes or migrations without a separate explicit approval and backup.

## Rollout

1. Implement additive schema and API/UI support on a QA-only feature branch.
2. Test create/edit/read round trips, revisions, legacy compatibility, and local SQLite/central D1 parity.
3. Generate a dry-run classification report for typed topics/purposes/features.
4. Review exceptions and approve a QA-only write separately.
5. Only after QA validation, prepare a separate release/merge decision.
