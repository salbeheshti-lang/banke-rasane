# QA Smart Assistant and programme-analysis configuration

Both central AI features run through the Cloudflare Workers AI binding on the QA Worker:

- `/api/central/v1/smart-assistant` — evidence-based review of the programme form and field-level suggestions.
- `/api/central/v1/program-analysis` — the full content, format and production analysis, plus visual inspection of decor-gallery images.

## Required Worker binding

The QA Worker configuration in `wrangler.jsonc` must include:

```jsonc
"ai": {
  "binding": "AI"
}
```

The text-analysis model defaults to `@cf/meta/llama-3.3-70b-instruct-fp8-fast`. The decor-image vision classifier uses `@cf/moondream/moondream3.1-9B-A2B`.

No DeepSeek key, Z AI key, external OpenAI-compatible endpoint, or third-party model secret is required for these central routes. The model override `BANKRESANEH_AI_MODEL` applies only to the field-review Smart Assistant route; leave it unset to use its Cloudflare Workers AI default.

## Evidence and safety rules

- The assistant must evaluate the quality and sufficiency of existing values, not merely check whether a field is populated.
- Every actionable text suggestion must be tied to a source actually returned in the research bundle.
- No form field is changed automatically; the user reviews and explicitly applies proposals.
- Physical decor claims must be grounded in visual inspection of programme-specific images. IMDb, Wikipedia, plot summaries and generic search snippets do not prove physical set details.
- Only candidates with an explicitly reusable Commons license (CC0, CC BY, CC BY-SA or public domain) are eligible for automatic import; non-commercial, no-derivatives and unknown-rights candidates remain preview-only.
- Eligible candidates are auto-imported only after the vision model returns the exact decor label with high confidence and the source matches the programme. Medium/low-confidence results stay in the review queue.
- Source URL, license name/URL, creator and date are persisted in the D1 `media_attributions` table alongside the imported media object. Posters, participant portraits and unrelated event/location images must not be added as verified decor.
- Provider, binding, quota and timeout failures must be reported explicitly. A provider failure must not be presented as a successful analysis or as proof that current values are adequate.

## Verification

Run the repository checks:

- `bun run test:smart-assistant-ui`
- `bun run test:program-analysis-guardrails`
- `bun run test:decor-image-discovery`

Then test the authenticated routes on the QA Worker and confirm that all 13 field reviews are returned by the field-review assistant, that the full narrative analysis is returned by programme analysis, and that image-classification failures leave candidates pending rather than silently accepting them.

Workers AI usage is subject to the Cloudflare account's current model availability and usage limits; do not describe the service as unlimited or guaranteed free.
