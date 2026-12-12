import { NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { fixZwnj } from '@/lib/persian-text';
import { translateWithGoogle } from '@/lib/translation-fallback';
import { translateFieldsWithFallback } from '@/lib/translation-pipeline';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface TranslateRequest { fields: Record<string, string> }
type AIClient = { run: (model: string, input: Record<string, unknown>) => Promise<any> };
const TEXT_MODEL = '@cf/ibm-granite/granite-4.0-h-micro';
const PRESERVED_FIELDS = new Set([
  'youtube', 'imdb', 'wikipedia', 'socialPost', 'num', 'source', 'images',
  'videos', 'tags', 'isFilm', 'imageSource', 'country', 'category', 'format',
]);
const MAX_FIELDS = 25;
const MAX_FIELD_CHARS = 5000;
const MAX_TOTAL_BYTES = 100 * 1024;
const PERSIAN_RE = /[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/;

function fail(error: string, status: number, retryAfter?: number) {
  const headers = new Headers({ 'Cache-Control': 'no-store, private' });
  if (retryAfter) headers.set('Retry-After', String(retryAfter));
  return NextResponse.json({ error }, { status, headers });
}
function getAI(): AIClient | null {
  try {
    const env = getCloudflareContext().env as { AI?: AIClient };
    return env.AI && typeof env.AI.run === 'function' ? env.AI : null;
  } catch { return null; }
}
async function translateWithCloudflareAI(values: Record<string, string>): Promise<Record<string, string> | null> {
  try {
    const ai = getAI();
    if (!ai) return null;
    const result = await ai.run(TEXT_MODEL, {
      messages: [
        { role: 'system', content: [
          'You are a professional translator for a Persian-language TV-program archive (بانک رسانه).',
          'Translate every value in the supplied JSON object into fluent, natural Persian (فارسی).',
          'Preserve proper nouns, names, brand names, URLs, IDs and all numbers exactly.',
          'If a value is already Persian, return it unchanged.',
          'Use correct Persian orthography and نیم‌فاصله.',
          'Translate idioms and sarcasm by their intended meaning; never translate them word-for-word.',
          'Keep film and programme titles recognizable in their original form; do not turn names into unrelated common nouns.',
          'Preserve every sentence, joke, quotation, negation, speaker, and factual relationship.',
          'Never invent a replacement person, animal, object, event, or metaphor. If uncertain, keep the source phrase rather than guessing.',
          'Do not omit, summarize, explain, or add facts. Preserve every input key exactly.',
          'Return ONLY one valid JSON object with the exact same keys and translated string values.',
        ].join('\n') },
        { role: 'user', content: JSON.stringify(values) },
      ],
      temperature: 0.1,
      max_tokens: 4500,
    });
    const raw = typeof result === 'string' ? result
      : typeof result?.response === 'string' ? result.response
      : typeof result?.choices?.[0]?.message?.content === 'string' ? result.choices[0].message.content : '';
    if (!raw.trim()) return null;
    const cleaned = raw.trim().replace(/^\x60\x60\x60(?:json)?\s*/i, '').replace(/\s*\x60\x60\x60$/, '');
    const first = cleaned.indexOf('{');
    const last = cleaned.lastIndexOf('}');
    if (first < 0 || last <= first) return null;
    const parsed = JSON.parse(cleaned.slice(first, last + 1)) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const output: Record<string, string> = {};
    for (const [key, original] of Object.entries(values)) {
      const candidate = parsed[key];
      if (typeof candidate === 'string' && candidate.trim() && PERSIAN_RE.test(candidate)) output[key] = fixZwnj(candidate.trim());
      else if (PERSIAN_RE.test(original)) output[key] = fixZwnj(original);
    }
    return Object.keys(output).length ? output : null;
  } catch { return null; }
}
async function translateWithMyMemory(_key: string, value: string): Promise<string | null> {
  const pairs = /[A-Za-z]/.test(value) ? ['en|fa', 'autodetect|fa'] : ['autodetect|fa'];
  const results = await Promise.all(pairs.map(async langpair => {
    try {
      const params = new URLSearchParams({ q: value, langpair });
      const response = await fetch('https://api.mymemory.translated.net/get?' + params.toString(), {
        signal: AbortSignal.timeout(6000), headers: { Accept: 'application/json' }, cache: 'no-store',
      });
      if (!response.ok) return null;
      const payload = await response.json() as { responseStatus?: number; responseData?: { translatedText?: string } };
      const translated = payload.responseData?.translatedText?.trim() || '';
      return payload.responseStatus === 200 && translated && PERSIAN_RE.test(translated) ? fixZwnj(translated) : null;
    } catch { return null; }
  }));
  return results.find((value): value is string => Boolean(value)) ?? null;
}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('احراز هویت لازم است', 401);
  if (!hasCentralPermission(user, 'add_shows') && !hasCentralPermission(user, 'edit_shows')) {
    return fail('دسترسی غیرمجاز — نیاز به مجوز ویرایش برنامه', 403);
  }

  const now = Math.floor(Date.now() / 1000);
  const resetAt = Math.floor(now / 60) * 60 + 60;
  const allowed = await db.prepare(`INSERT INTO translation_rate_buckets (user_id, count, reset_at)
    VALUES (?, 1, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      count = CASE WHEN translation_rate_buckets.reset_at <= ? THEN 1 ELSE translation_rate_buckets.count + 1 END,
      reset_at = CASE WHEN translation_rate_buckets.reset_at <= ? THEN ? ELSE translation_rate_buckets.reset_at END
    WHERE translation_rate_buckets.reset_at <= ? OR translation_rate_buckets.count < 10
    RETURNING count, reset_at`).bind(user.id, resetAt, now, now, resetAt, now).first<{ count: number; reset_at: number }>();
  if (!allowed) {
    const current = await db.prepare('SELECT reset_at FROM translation_rate_buckets WHERE user_id = ?')
      .bind(user.id).first<{ reset_at: number }>();
    return fail('سقف ترجمهٔ این حساب پر شده است؛ یک دقیقه دیگر دوباره تلاش کنید', 429,
      Math.max(1, Number(current?.reset_at || resetAt) - now));
  }

  let raw: string;
  try { raw = await request.text(); } catch { return fail('JSON نامعتبر', 400); }
  const rawBytes = new TextEncoder().encode(raw).byteLength;
  if (rawBytes > MAX_TOTAL_BYTES) return fail('حجم درخواست بیش از حد است (حداکثر ۱۰۰ کیلوبایت)', 413);
  let body: TranslateRequest;
  try { body = JSON.parse(raw) as TranslateRequest; } catch { return fail('JSON نامعتبر', 400); }
  const fields = body?.fields;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return fail('fields باید یک object باشد', 400);
  const keys = Object.keys(fields);
  if (!keys.length) return fail('حداقل یک فیلد برای ترجمه لازم است', 400);
  if (keys.length > MAX_FIELDS) return fail('تعداد فیلدها بیش از حد است (حداکثر ۲۵ فیلد)', 400);

  const toTranslate: Record<string, string> = {};
  const translations: Record<string, string> = {};
  const warnings: string[] = [];
  for (const key of keys) {
    const value = fields[key];
    if (typeof value !== 'string') continue;
    if (value.length > MAX_FIELD_CHARS) {
      warnings.push(`field "${key}": طول بیش از حد؛ نادیده گرفته شد`);
      continue;
    }
    if (!value.trim() || PRESERVED_FIELDS.has(key)) continue;
    if (key === 'name') { translations[key] = value; continue; }
    toTranslate[key] = value;
  }
  if (!Object.keys(toTranslate).length) {
    return NextResponse.json({ translations, warnings, translatedCount: 0,
      preservedFields: Array.from(PRESERVED_FIELDS), originalTitlePreserved: true },
      { headers: { 'Cache-Control': 'no-store, private' } });
  }

  try {
    const pipeline = await translateFieldsWithFallback(toTranslate, translateWithCloudflareAI, translateWithMyMemory, translateWithGoogle);
    Object.assign(translations, pipeline.translations);
    warnings.push(...pipeline.warnings);
    return NextResponse.json({
      translations, warnings, serviceError: pipeline.serviceError, engine: pipeline.engine,
      translatedCount: pipeline.translatedCount, preservedFields: Array.from(PRESERVED_FIELDS), originalTitlePreserved: true,
    }, { headers: { 'Cache-Control': 'no-store, private' } });
  } catch (error) {
    console.error('[central-translate] failed', error);
    return fail('سرویس ترجمه موقتاً در دسترس نیست', 503);
  }
}
