# QA Smart Assistant provider configuration

The smart-assistant route uses an OpenAI-compatible Chat Completions endpoint. It does not silently substitute the metadata-only recovery path when the model is unavailable.

Configure these values on the Cloudflare Worker `bankresaneh-visual-preview-qa`:

- `BANKRESANEH_AI_BASE_URL` — plain-text variable containing the HTTPS API base URL, including its version path when required (for example, ending in `/v1`). The route appends `/chat/completions`.
- `BANKRESANEH_AI_MODEL` — plain-text variable containing the exact model identifier supported by that endpoint.
- `BANKRESANEH_AI_API_KEY` — Worker secret. Never put this value in Git, `wrangler.jsonc`, source code, or chat messages.

The endpoint must accept a standard OpenAI-compatible request with Bearer authentication and return `choices[0].message.content` containing the JSON requested by the assistant prompt.

Until all three settings are configured, the route returns HTTP 503 with `AI_PROVIDER_NOT_CONFIGURED`; it does not claim that existing descriptions or other fields are sufficient. Provider failures return an explicit error and leave the form unchanged.

After configuration, verify the live Worker route with an authenticated review and confirm that all 12 field reviews are returned before relying on suggestions.
