type UsageDb = {
  prepare: (sql: string) => {
    bind: (...values: unknown[]) => { run: () => Promise<unknown> };
  };
};

type UsageActor = { id: number; username: string; role: 'manager' | 'admin' };

const WORKERS_AI_NEURON_RATES: Record<string, { input: number; output: number }> = {
  '@cf/qwen/qwen3.8-27b': { input: 40909, output: 290909 },
  '@cf/moondream/moondream3.1-9B-A2B': { input: 27273, output: 90909 },
  '@cf/mistralai/mistral-small-3.1-24b-instruct': { input: 31876, output: 50488 },
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast': { input: 26668, output: 204805 },
};

function finiteToken(value: unknown): number | null {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function usageParts(usage: unknown) {
  const raw = usage && typeof usage === 'object' ? usage as Record<string, unknown> : {};
  const prompt = finiteToken(raw.prompt_tokens ?? raw.input_tokens ?? raw.promptTokenCount ?? raw.promptTokens);
  const completion = finiteToken(raw.completion_tokens ?? raw.output_tokens ?? raw.candidatesTokenCount ?? raw.completionTokens);
  const explicitTotal = finiteToken(raw.total_tokens ?? raw.totalTokenCount ?? raw.totalTokens);
  const promptTokens = prompt ?? 0;
  const completionTokens = completion ?? 0;
  const totalTokens = explicitTotal ?? (promptTokens + completionTokens);
  return {
    prompt, completion, promptTokens, completionTokens, totalTokens,
    totalAvailable: prompt !== null || completion !== null || explicitTotal !== null,
    usageAvailable: prompt !== null && completion !== null,
  };
}

/** Records exact or model-rate-derived Workers AI usage; no prompts or credentials are stored. */
export async function recordCentralWorkersAiUsage(
  db: UsageDb, actor: UsageActor, model: string, usage: unknown, operation: string,
): Promise<void> {
  const parts = usageParts(usage);
  const rate = WORKERS_AI_NEURON_RATES[model];
  const neurons = parts.usageAvailable && rate
    ? Number(((parts.promptTokens * rate.input + parts.completionTokens * rate.output) / 1_000_000).toFixed(6))
    : null;
  const now = Math.floor(Date.now() / 1000);
  const dayUtc = new Date(now * 1000).toISOString().slice(0, 10);
  await db.prepare(`INSERT INTO ai_usage_events
    (provider, day_utc, user_id, username, role, operation, model, prompt_tokens, completion_tokens,
     total_tokens, estimated_neurons, usage_available, created_at)
    VALUES ('cloudflare-workers-ai', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(dayUtc, actor.id, actor.username, actor.role, operation.slice(0, 80), model.slice(0, 160),
      parts.prompt !== null ? parts.promptTokens : null, parts.completion !== null ? parts.completionTokens : null,
      parts.totalAvailable ? parts.totalTokens : null, neurons, parts.usageAvailable && rate ? 1 : 0, now)
    .run();
}

/** Records provider-reported token counts without converting them into Cloudflare neurons. */
export async function recordCentralProviderUsage(
  db: UsageDb, actor: UsageActor, provider: 'gemini' | 'openai' | 'qwen' | 'deepseek',
  model: string, usage: unknown, operation: string,
): Promise<void> {
  const parts = usageParts(usage);
  const now = Math.floor(Date.now() / 1000);
  const dayUtc = new Date(now * 1000).toISOString().slice(0, 10);
  await db.prepare(`INSERT INTO ai_usage_events
    (provider, day_utc, user_id, username, role, operation, model, prompt_tokens, completion_tokens,
     total_tokens, estimated_neurons, usage_available, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`)
    .bind(provider, dayUtc, actor.id, actor.username, actor.role, operation.slice(0, 80), model.slice(0, 160),
      parts.prompt !== null ? parts.promptTokens : null, parts.completion !== null ? parts.completionTokens : null,
      parts.totalAvailable ? parts.totalTokens : null, parts.usageAvailable ? 1 : 0, now)
    .run();
}

/** Stores safe attempt telemetry only: provider, model, status and a bounded error code. */
export async function recordCentralAiAttempt(
  db: UsageDb, actor: UsageActor, provider: string, model: string, operation: string,
  outcome: 'success' | 'failed', errorCode?: string, httpStatus?: number,
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const dayUtc = new Date(now * 1000).toISOString().slice(0, 10);
  await db.prepare(`INSERT INTO ai_usage_attempts
    (day_utc, user_id, username, role, provider, operation, model, outcome, http_status, error_code, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(dayUtc, actor.id, actor.username, actor.role, provider.slice(0, 40), operation.slice(0, 80),
      model.slice(0, 160), outcome,
      Number.isSafeInteger(httpStatus) && Number(httpStatus) >= 100 && Number(httpStatus) <= 599 ? httpStatus : null,
      errorCode ? errorCode.slice(0, 80) : null, now)
    .run();
}
