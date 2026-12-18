import { getCloudflareContext } from '@opennextjs/cloudflare';

type TextProvider = 'gemini' | 'openai';
type CredentialProvider = TextProvider | 'qwen';
type Database = { prepare: (sql: string) => any };

function getEncryptionSecret(): string {
  let env: Record<string, unknown> = {};
  try { env = getCloudflareContext().env as Record<string, unknown>; } catch { /* local tests */ }
  const value = env.BANKRESANEH_AI_ENCRYPTION_KEY ?? process.env.BANKRESANEH_AI_ENCRYPTION_KEY;
  return typeof value === 'string' ? value.trim() : '';
}

function decodeHex(value: string): Uint8Array {
  if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error('AI_SECRET_ENCRYPTION_NOT_CONFIGURED');
  return new Uint8Array(value.match(/.{2}/g)!.map((part) => parseInt(part, 16)));
}

function toBase64(value: Uint8Array): string {
  let binary = '';
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  return new Uint8Array(Array.from(binary, (char) => char.charCodeAt(0)));
}

function asArrayBuffer(value: Uint8Array): ArrayBuffer {
  return value.slice().buffer as ArrayBuffer;
}

async function getCryptoKey() {
  const secret = getEncryptionSecret();
  if (!secret) throw new Error('AI_SECRET_ENCRYPTION_NOT_CONFIGURED');
  return crypto.subtle.importKey('raw', asArrayBuffer(decodeHex(secret)), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptApiKey(value: string): Promise<string> {
  const key = await getCryptoKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: asArrayBuffer(iv) }, key, asArrayBuffer(new TextEncoder().encode(value)));
  return JSON.stringify({ version: 1, iv: toBase64(iv), data: toBase64(new Uint8Array(encrypted)) });
}

async function decryptApiKey(value: string): Promise<string> {
  const record = JSON.parse(value) as { version?: number; iv?: string; data?: string };
  if (record.version !== 1 || !record.iv || !record.data) throw new Error('AI_SECRET_RECORD_INVALID');
  const key = await getCryptoKey();
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: asArrayBuffer(fromBase64(record.iv)) }, key, asArrayBuffer(fromBase64(record.data)));
  return new TextDecoder().decode(decrypted);
}

async function readCredentialRecord(db: Database): Promise<Record<string, string>> {
  const row = await db.prepare("SELECT setting_json FROM app_settings WHERE setting_key = 'ai_provider_credentials'").first() as { setting_json: string } | null;
  try {
    const value = row?.setting_json ? JSON.parse(row.setting_json) : {};
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

export async function getAiProviderKey(db: Database, provider: CredentialProvider): Promise<string> {
  const record = await readCredentialRecord(db);
  const encrypted = record[provider];
  if (typeof encrypted !== 'string' || !encrypted) return '';
  try { return await decryptApiKey(encrypted); }
  catch (error) {
    console.error('[ai-provider] stored credential could not be decrypted', provider);
    throw error;
  }
}

export async function getAiProviderStatus(db: Database) {
  const record = await readCredentialRecord(db);
  return {
    gemini: typeof record.gemini === 'string' && !!record.gemini,
    openai: typeof record.openai === 'string' && !!record.openai,
    qwen: typeof record.qwen === 'string' && !!record.qwen,
  };
}

export async function saveAiProviderKeys(
  db: Database,
  updatedBy: string,
  input: { geminiApiKey?: string; openaiApiKey?: string; qwenApiKey?: string; removeGeminiKey?: boolean; removeOpenaiKey?: boolean; removeQwenKey?: boolean },
): Promise<{ gemini: boolean; openai: boolean; qwen: boolean }> {
  const record = await readCredentialRecord(db);
  if (input.removeGeminiKey) delete record.gemini;
  if (input.removeOpenaiKey) delete record.openai;
  if (input.removeQwenKey) delete record.qwen;
  const gemini = typeof input.geminiApiKey === 'string' ? input.geminiApiKey.trim() : '';
  const openai = typeof input.openaiApiKey === 'string' ? input.openaiApiKey.trim() : '';
  const qwen = typeof input.qwenApiKey === 'string' ? input.qwenApiKey.trim() : '';
  if (gemini) record.gemini = await encryptApiKey(gemini);
  if (openai) record.openai = await encryptApiKey(openai);
  if (qwen) record.qwen = await encryptApiKey(qwen);
  const now = Math.floor(Date.now() / 1000);
  await db.prepare(`INSERT INTO app_settings (setting_key, setting_json, updated_by, updated_at)
    VALUES ('ai_provider_credentials', ?, ?, ?)
    ON CONFLICT(setting_key) DO UPDATE SET setting_json=excluded.setting_json, updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
    .bind(JSON.stringify(record), updatedBy, now).run();
  return getAiProviderStatus(db);
}

export async function requestExternalAiJson(
  provider: TextProvider,
  apiKey: string,
  model: string,
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
  maxTokens = 4500,
): Promise<{ content: string; model: string; usage?: any }> {
  if (!apiKey) throw new Error(provider === 'gemini' ? 'AI_GEMINI_KEY_MISSING' : 'AI_OPENAI_KEY_MISSING');
  let response: Response;
  if (provider === 'openai') {
    response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, temperature: 0.1, max_tokens: maxTokens, response_format: { type: 'json_object' } }),
      signal: AbortSignal.timeout(105_000),
      cache: 'no-store',
    });
  } else {
    const system = messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n\n');
    const contents = messages.filter((message) => message.role !== 'system').map((message) => ({
      role: message.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: message.content }],
    }));
    response = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        contents,
        generationConfig: { temperature: 0.1, maxOutputTokens: maxTokens, responseMimeType: 'application/json' },
      }),
      signal: AbortSignal.timeout(105_000),
      cache: 'no-store',
    });
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 500);
    console.error('[ai-provider] request failed', provider, response.status, detail.slice(0, 180));
    if (response.status === 401 || response.status === 403) throw new Error(provider === 'gemini' ? 'AI_GEMINI_AUTH_FAILED' : 'AI_OPENAI_AUTH_FAILED');
    if (response.status === 402 || response.status === 429) throw new Error(provider === 'gemini' ? 'AI_GEMINI_QUOTA_EXCEEDED' : 'AI_OPENAI_QUOTA_EXCEEDED');
    throw new Error(provider === 'gemini' ? 'AI_GEMINI_UNAVAILABLE' : 'AI_OPENAI_UNAVAILABLE');
  }
  const payload = await response.json() as any;
  const content = provider === 'openai'
    ? payload?.choices?.[0]?.message?.content
    : payload?.candidates?.[0]?.content?.parts?.map((part: any) => typeof part?.text === 'string' ? part.text : '').join('');
  if (typeof content !== 'string' || !content.trim()) throw new Error(provider === 'gemini' ? 'AI_GEMINI_UNAVAILABLE' : 'AI_OPENAI_UNAVAILABLE');
  return { content, model: String(payload?.model || model), usage: payload?.usage || payload?.usageMetadata || null };
}

export async function requestExternalAiVisionJson(
  provider: CredentialProvider,
  apiKey: string,
  model: string,
  prompt: string,
  images: string[],
  maxTokens = 4200,
  qwenEndpoint = '',
): Promise<{ content: string; model: string; usage?: any }> {
  if (!apiKey) throw new Error(provider === 'gemini' ? 'AI_GEMINI_KEY_MISSING' : provider === 'openai' ? 'AI_OPENAI_KEY_MISSING' : 'AI_QWEN_KEY_MISSING');
  if (!images.length || images.length > 4) throw new Error('AI_VISION_IMAGE_COUNT_INVALID');
  let response: Response;
  if (provider === 'gemini') {
    const parts: any[] = [{ text: prompt }];
    for (const image of images) {
      const match = image.match(/^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/i);
      if (!match) throw new Error('AI_VISION_IMAGE_FORMAT_INVALID');
      parts.push({ inlineData: { mimeType: match[1].toLowerCase(), data: match[2] } });
    }
    response = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { temperature: 0.1, maxOutputTokens: maxTokens, responseMimeType: 'application/json' } }),
      signal: AbortSignal.timeout(105_000),
      cache: 'no-store',
    });
  } else {
    const content: any[] = [{ type: 'text', text: prompt }];
    for (const url of images) content.push(provider === 'qwen'
      ? { type: 'image_url', image_url: { url } }
      : { type: 'image_url', image_url: { url, detail: 'high' } });
    const endpoint = provider === 'qwen'
      ? (qwenEndpoint.trim().replace(/\/+$/, '') + '/chat/completions')
      : 'https://api.openai.com/v1/chat/completions';
    if (provider === 'qwen' && !/^https:\/\/[a-z0-9.-]+\.maas\.aliyuncs\.com\/compatible-mode\/v1$/i.test(qwenEndpoint.trim().replace(/\/+$/, ''))) {
      throw new Error('AI_QWEN_ENDPOINT_MISSING');
    }
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content }], temperature: 0.1, max_tokens: maxTokens, response_format: { type: 'json_object' } }),
      signal: AbortSignal.timeout(105_000),
      cache: 'no-store',
    });
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 500);
    console.error('[ai-vision-provider] request failed', provider, response.status, detail.slice(0, 180));
    if (response.status === 401 || response.status === 403) throw new Error(provider === 'gemini' ? 'AI_GEMINI_AUTH_FAILED' : provider === 'openai' ? 'AI_OPENAI_AUTH_FAILED' : 'AI_QWEN_AUTH_FAILED');
    if (response.status === 402 || response.status === 429) throw new Error(provider === 'gemini' ? 'AI_GEMINI_QUOTA_EXCEEDED' : provider === 'openai' ? 'AI_OPENAI_QUOTA_EXCEEDED' : 'AI_QWEN_QUOTA_EXCEEDED');
    throw new Error(provider === 'gemini' ? 'AI_GEMINI_UNAVAILABLE' : provider === 'openai' ? 'AI_OPENAI_UNAVAILABLE' : 'AI_QWEN_UNAVAILABLE');
  }
  const payload = await response.json() as any;
  const content = provider === 'gemini'
    ? payload?.candidates?.[0]?.content?.parts?.map((part: any) => typeof part?.text === 'string' ? part.text : '').join('')
    : payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error(provider === 'gemini' ? 'AI_GEMINI_UNAVAILABLE' : provider === 'openai' ? 'AI_OPENAI_UNAVAILABLE' : 'AI_QWEN_UNAVAILABLE');
  return { content, model: String(payload?.model || model), usage: payload?.usage || payload?.usageMetadata || null };
}
