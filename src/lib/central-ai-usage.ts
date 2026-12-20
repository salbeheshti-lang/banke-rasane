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

/**
 * Records one successful Workers AI inference without storing prompts, images,
 * programme content, or provider credentials. Neurons are calculated from the
 * exact token counts returned by Workers AI and Cloudflare's published model rates.
 */
export async function recordCentralWorkersAiUsage(
  db: UsageDb,
  actor: UsageActor,
  model: string,
  usage: unknown,
  operation: string,
): Promise<void> {
  const raw = usage && typeof usage === 'object' ? usage as Record<string, unknown> : {};
  const prompt = finiteToken(raw.prompt_tokens ?? raw.input_tokens ?? raw.promptTokenCount ?? raw.promptTokens);
  const completion = finiteToken(raw.completion_tokens ?? raw.output_tokens ?? raw.candidatesTokenCount ?? raw.completionTokens);
  const explicitTotal = finiteToken(raw.total_tokens ?? raw.totalTokenCount ?? raw.totalTokens);
  const promptTokens = prompt ?? 0;
  const completionTokens = completion ?? 0;
  const totalTokens = explicitTotal ?? (promptTokens + completionTokens);
  const totalTokensAvailable = prompt !== null || completion !== null || explicitTotal !== null;
  const usageAvailable = prompt !== null && completion !== null;
  const rate = WORKERS_AI_NEURON_RATES[model];
  const neurons = usageAvailable && rate
    ? Number(((promptTokens * rate.input + completionTokens * rate.output) / 1_000_000).toFixed(6))
    : null;
  const now = Math.floor(Date.now() / 1000);
  const dayUtc = new Date(now * 1000).toISOString().slice(0, 10);
  await db.prepare(`INSERT INTO ai_usage_events
    (day_utc, user_id, username, role, operation, model, prompt_tokens, completion_tokens,
     total_tokens, estimated_neurons, usage_available, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(dayUtc, actor.id, actor.username, actor.role, operation.slice(0, 80), model.slice(0, 160),
      prompt !== null ? promptTokens : null, completion !== null ? completionTokens : null,
      totalTokensAvailable ? totalTokens : null, neurons, usageAvailable && rate ? 1 : 0, now)
    .run();
}

/** Stores model-call outcomes without prompts, images, credentials, or raw provider messages. */
/** Records exact provider-reported DeepSeek token usage; it is never converted to Workers AI Neurons. */
export async function recordCentralDeepSeekUsage(
  db: UsageDb,
  actor: UsageActor,
  model: string,
  usage: unknown,
  operation: string,
): Promise<void> {
  const raw = usage && typeof usage === 'object' ? usage as Record<string, unknown> : {};
  const prompt = finiteToken(raw.prompt_tokens ?? raw.input_tokens);
  const completion = finiteToken(raw.completion_tokens ?? raw.output_tokens);
  const explicitTotal = finiteToken(raw.total_tokens);
  const promptTokens = prompt ?? 0;
  const completionTokens = completion ?? 0;
  const totalTokens = explicitTotal ?? (promptTokens + completionTokens);
  const usageAvailable = prompt !== null && completion !== null;
  const now = Math.floor(Date.now() / 1000);
  const dayUtc = new Date(now * 1000).toISOString().slice(0, 10);
  await db.prepare(`INSERT INTO ai_usage_events
    (provider, day_utc, user_id, username, role, operation, model, prompt_tokens, completion_tokens,
     total_tokens, estimated_neurons, usage_available, created_at)
    VALUES ('deepseek', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`)
    .bind(dayUtc, actor.id, actor.username, actor.role, operation.slice(0, 80), model.slice(0, 160),
      prompt !== null ? promptTokens : null, completion !== null ? completionTokens : null,
      usageAvailable ? totalTokens : null, usageAvailable ? 1 : 0, now)
    .run();
}

/** Stores model-call outcomes without prompts, images, credentials, or raw provider messages. */
export async function recordCentralWorkersAiAttempt(
  db: UsageDb,
  actor: UsageActor,
  model: string,
  operation: string,
  outcome: 'success' | 'failed',
  error?: unknown,
): Promise<void> {
  const value = error && typeof error === 'object' ? error as Record<string, unknown> : {};
  const rawMessage = error instanceof Error ? error.message : typeof value.message === 'string' ? value.message : '';
  const status = Number(value.status ?? value.statusCode ?? value.httpStatus);
  const providerCode = typeof value.code === 'string' ? value.code : '';
  const codeMatch = (providerCode + ' ' + rawMessage).match(/\b(?:3036|4006|3040|5035|AI_[A-Z0-9_]+|HTTP[_ ]?\d{3})\b/i);
  const errorCode = codeMatch?.[0] || (outcome === 'failed' ? 'PROVIDER_ERROR' : null);
  const now = Math.floor(Date.now() / 1000);
  const dayUtc = new Date(now * 1000).toISOString().slice(0, 10);
  await db.prepare(`INSERT INTO ai_usage_attempts
    (day_utc, user_id, username, role, operation, model, outcome, http_status, error_code, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(dayUtc, actor.id, actor.username, actor.role, operation.slice(0, 80), model.slice(0, 160),
      outcome, Number.isSafeInteger(status) && status >= 100 && status <= 599 ? status : null,
      errorCode, now)
    .run();
}
