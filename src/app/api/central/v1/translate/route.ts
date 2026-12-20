import { NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { translateWithGoogle } from '@/lib/translation-fallback';
import { translateFieldsWithFallback, translateFieldsWithM2M100 } from '@/lib/translation-pipeline';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface TranslateRequest { fields?: Record<string, string>; authorizeOnly?: boolean }
const PRESERVED_FIELDS = new Set([
  'youtube', 'imdb', 'wikipedia', 'socialPost', 'num', 'source', 'images',
  'videos', 'tags', 'isFilm', 'imageSource', 'country', 'category', 'format',
]);
const MAX_FIELDS = 25;
const MAX_FIELD_CHARS = 5000;
const MAX_TOTAL_BYTES = 100 * 1024;
const PERSIAN_RE = /[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/;

type WorkersAIClient = { run: (model: string, input: Record<string, unknown>) => Promise<unknown> };

async function translateWithWorkersAi(fields: Record<string, string>): Promise<Record<string, string> | null> {
  try {
    const env = getCloudflareContext().env as Record<string, unknown>;
    const ai = env.AI as WorkersAIClient | undefined;
    return await translateFieldsWithM2M100(fields, ai);
  } catch (error) {
    const value = error && typeof error === 'object' ? error as Record<string, unknown> : {};
    const message = error instanceof Error ? error.message : String(value.message || error || '');
    const code = typeof value.code === 'string' || typeof value.code === 'number'
      ? value.code
      : message.match(/\\b(3036|4006|3040|5035)\\b/)?.[1];
    const status = Number(value.status ?? value.statusCode ?? value.httpStatus);
    console.warn('[central-translate] M2M100 fallback unavailable', {
      code,
      status: Number.isFinite(status) && status > 0 ? status : undefined,
      message: message.slice(0, 300),
    });
    return null;
  }
}

function fail(error: string, status: number, retryAfter?: number) {
  const headers = new Headers({ 'Cache-Control': 'no-store, private' });
  if (retryAfter) headers.set('Retry-After', String(retryAfter));
  return NextResponse.json({ error }, { status, headers });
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
  if (body.authorizeOnly === true) {
    return NextResponse.json({ authorized: true }, { headers: { 'Cache-Control': 'no-store, private' } });
  }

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
    const pipeline = await translateFieldsWithFallback(toTranslate, translateWithWorkersAi, async () => null, translateWithGoogle);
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
