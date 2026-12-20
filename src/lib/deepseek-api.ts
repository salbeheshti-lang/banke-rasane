import { getCloudflareContext } from '@opennextjs/cloudflare';

export type DeepSeekChatMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string | Array<Record<string, unknown>>;
};

function providerError(code: string, status?: number): Error {
  const error = new Error(code) as Error & { status?: number; providerCode?: string };
  if (status) error.status = status;
  error.providerCode = code;
  return error;
}

export function getDeepSeekTextApiKey(): string {
  let env: Record<string, unknown> = {};
  try { env = getCloudflareContext().env as Record<string, unknown>; } catch { /* Node/test runtime */ }
  const candidates = [
    env.DEEPSEEK_TEXT_API_KEY, env.DEEPSEEK_API_KEY, env.DEEPSEEK_KEY,
    process.env.DEEPSEEK_TEXT_API_KEY, process.env.DEEPSEEK_API_KEY, process.env.DEEPSEEK_KEY,
  ];
  const value = candidates.find((candidate) => typeof candidate === 'string' && candidate.trim());
  return typeof value === 'string' ? value.trim() : '';
}

export async function requestDeepSeekChatCompletion(options: {
  apiKey: string;
  messages: DeepSeekChatMessage[];
  model?: 'deepseek-flash' | 'deepseek-v4-pro';
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
}) {
  if (!options.apiKey) throw providerError('AI_DEEPSEEK_KEY_MISSING');
  const model = options.model || 'deepseek-flash';
  let response: Response;
  try {
    response = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + options.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: options.messages,
        thinking: { type: 'enabled' },
        reasoning_effort: 'high',
        response_format: { type: 'json_object' },
        max_tokens: options.maxTokens ?? 4500,
        temperature: options.temperature ?? 0.1,
        stream: false,
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 105_000),
      cache: 'no-store',
    });
  } catch (error) {
    if (error instanceof Error && /timeout|timed out|abort/i.test(error.message)) {
      throw providerError('AI_DEEPSEEK_TIMEOUT');
    }
    throw providerError('AI_DEEPSEEK_UNAVAILABLE');
  }

  if (!response.ok) {
    const status = response.status;
    const detail = (await response.text().catch(() => '')).slice(0, 500);
    if (status === 402) throw providerError('AI_DEEPSEEK_QUOTA_EXCEEDED', status);
    if (status === 429) throw providerError('AI_DEEPSEEK_RATE_LIMITED', status);
    if (status === 401 || status === 403) throw providerError('AI_DEEPSEEK_AUTH_FAILED', status);
    if (status === 400) throw providerError('AI_DEEPSEEK_INVALID_REQUEST', status);
    console.warn('[deepseek] provider request failed', { status, detail: detail.slice(0, 180) });
    throw providerError(status >= 500 ? 'AI_DEEPSEEK_UNAVAILABLE' : 'AI_DEEPSEEK_REQUEST_FAILED', status);
  }

  const result = await response.json() as any;
  const content = result?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw providerError('AI_DEEPSEEK_EMPTY_RESPONSE');
  return {
    result,
    content,
    model: String(result.model || model),
    usage: result.usage && typeof result.usage === 'object' ? result.usage : null,
  };
}
