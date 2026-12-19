# QA Smart Assistant and programme-analysis configuration

The central AI routes use separate text and vision providers:

- `/api/central/v1/smart-assistant` — evidence-based review of the programme form and field-level suggestions.
- `/api/central/v1/program-analysis` — content, format and production analysis, plus visual inspection of decor-gallery images.
- The initial single-image classification step continues to use Cloudflare Workers AI `@cf/moondream/moondream3.1-9B-A2B`.

## Text analysis

The text-analysis fallback model defaults to `@cf/meta/llama-3.3-70b-instruct-fp8-fast`. DeepSeek, Gemini and OpenAI text providers are configured separately in the manager AI settings. Provider keys are encrypted in D1 with `BANKRESANEH_AI_ENCRYPTION_KEY`.

## Decor image vision providers

The decor-gallery vision step can use one selected provider per analysis. Qwen 3.8 27B is available directly through the existing Cloudflare Workers AI binding and does not require an Alibaba/DashScope key. The same Qwen model can also be selected as the text provider for programme analysis and the Smart Assistant:

- DeepSeek Flash Vision (default)
- Cloudflare Workers AI / Qwen 3.8 27B (no separate Qwen API key; uses the existing AI binding)
- Cloudflare Workers AI / Mistral Small 3.1 24B
- Google Gemini Vision
- OpenAI Vision
- Qwen3-VL Plus (experimental; requires an encrypted DashScope key and the Workspace-specific Model Studio endpoint)

Gemini and OpenAI reuse their encrypted provider keys already stored in the manager AI settings. Qwen's endpoint must be the exact Workspace endpoint ending in `/compatible-mode/v1`; do not use a generic or guessed URL. The selected provider receives the actual image bytes, not just a textual image URL. The `qwen-workers-ai` selection uses `@cf/qwen/qwen3.8-27b` for both text and image analysis. Gemini and OpenAI remain available and unchanged. The Moondream first-pass classifier remains separate from this selected detailed-analysis provider.

Cloudflare Workers AI still requires the `AI` binding in `wrangler.jsonc`:

```jsonc
"ai": {
  "binding": "AI"
}
```

The model override `BANKRESANEH_AI_MODEL` applies only to the field-review Smart Assistant route.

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

Workers AI usage is subject to Cloudflare's current model availability and usage limits. The Free plan includes 10,000 Neurons per day; requests beyond the free allocation fail unless the account is on a paid Workers plan. Do not describe the service as unlimited or guaranteed free.
