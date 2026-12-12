import { NextRequest, NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { gatePermissionAny, getApiBaseForRequest, getConfiguredApiBase } from '@/lib/server-auth';
import { fixZwnj } from '@/lib/persian-text';
import { translateWithGoogle } from '@/lib/translation-fallback';
import { translateFieldsWithFallback } from '@/lib/translation-pipeline';
export const runtime = 'nodejs';

// Translation endpoint for the BankResaneh show editor.
//
// Security design (per Phase 2 audit + Phase 1 hardening):
//   1. Authentication + permission required — caller must have either
//      `add_shows` OR `edit_shows` permission (admin/editor by default).
//      Viewers cannot use the translation service (they can't edit shows
//      anyway, so translating makes no sense and would waste the quota).
//   2. Rate limited — per-user PERSISTENT token bucket: max 10 requests /
//      minute. Stored on disk so it survives server restarts.
//   3. Input size capped — max 25 fields per request, max 5 000 chars per
//      field, max 100 KB total payload (measured in UTF-8 BYTES).
//   4. Output sanity-checked — every returned value must contain at least
//      one Persian/Arabic character; non-Persian results are rejected.
//   5. Server-side only — the SDK key never reaches the client.
//   6. Auto-detect source language — the model handles detection.
//   7. Preserve proper nouns: original title, URLs, IDs, and image fields
//      are never translated.
//   8. Never clobber — the endpoint only RETURNS translations; it never
//      writes to the DB. The frontend shows a preview before applying.
//   9. Persian typography — every accepted translation is passed through
//      fixZwnj so the نیم‌فاصله is correct BEFORE it reaches the form.
//  10. Two engines, one request — the primary engine is the server-side LLM
//      (single call for all fields); the free MyMemory web service is only
//      a per-field fallback for environments where the LLM is unavailable.
//      MyMemory's anonymous quota is per-IP and runs out fast, which is why
//      it must never be the primary engine: when it 429s, the old code
//      silently echoed every field back and the UI wrongly said
//      «متن از قبل فارسی است». Failures are now reported honestly via
//      `warnings` + `serviceError`.

interface TranslateRequest {
  fields: Record<string, string>;
}

// Fields that should NEVER be translated (URLs, IDs).
const PRESERVED_FIELDS = new Set([
  'youtube', 'imdb', 'wikipedia', 'socialPost', 'num', 'source', 'images',
  'videos', 'tags', 'isFilm', 'imageSource', 'country', 'category', 'format',
]);

// The original title is preserved by convention — the user explicitly said
// "عنوان اصلی تغییر نکند" (the original title must not change).
const PRESERVE_ORIGINAL_TITLE = true;

// === Input validation caps ===
const MAX_FIELDS = 25;
const MAX_FIELD_CHARS = 5000;
const MAX_TOTAL_BYTES = 100 * 1024; // 100 KB (in UTF-8 bytes, not chars)

// === Output sanity check: must contain at least one Persian/Arabic letter ===
// Catches the case where the model returns English text, echoes the system
// prompt, or fails silently. Persian/Arabic Unicode ranges:
//   Arabic:        U+0600–U+06FF
//   Arabic Supplement: U+0750–U+077F
//   Arabic Presentation Forms-B: U+FE70–U+FEFF
const PERSIAN_RE = /[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/;

/**
 * Single LLM call: send all fields as one JSON object, ask for JSON back.
 * Returns the parsed map, or null when the LLM is unavailable / returned
 * something unparseable. Never throws.
 */
const TEXT_MODEL = '@cf/ibm-granite/granite-4.0-h-micro';
type AIClient = { run: (model: string, input: Record<string, unknown>) => Promise<any> };

function getAI() {
  try {
    const env = getCloudflareContext().env as Record<string, unknown>;
    const ai = env.AI as AIClient | undefined;
    if (ai && typeof ai.run === 'function') return { kind: 'binding' as const, ai };
  } catch { /* Non-Cloudflare runtime */ }
  const accountId = String(process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  const apiToken = String(process.env.CLOUDFLARE_AI_API_TOKEN || '').trim();
  return accountId && apiToken ? { kind: 'rest' as const, accountId, apiToken } : null;
}

/**
 * Use the same Cloudflare Workers AI connection as the working program-analysis
 * endpoint. This avoids the unavailable ZAI SDK configuration on Render.
 */
async function translateWithCloudflareAI(toTranslate: Record<string, string>): Promise<Record<string, string> | null> {
  try {
    const ai = getAI();
    if (!ai) {
      console.warn('[translate] Cloudflare AI is not configured; trying public fallbacks');
      return null;
    }
    const input = {
      messages: [
        {
          role: 'system',
          content: [
            'You are a professional translator for a Persian-language TV-program archive (بانک رسانه).',
            'Translate every value in the supplied JSON object into fluent, natural Persian (فارسی).',
            'Preserve proper nouns, names, brand names, URLs, IDs and all numbers exactly.',
            'If a value is already Persian, return it unchanged.',
            'Use correct Persian orthography and نیم‌فاصله, for example می‌شود، برنامه‌ای، گفت‌وگویی.',
            'Translate idioms and sarcasm by their intended meaning; never translate them word-for-word.',
            'Keep film and programme titles recognizable in their original form; do not turn names into unrelated common nouns.',
            'Preserve every sentence, joke, quotation, negation, speaker, and factual relationship.',
            'Never invent a replacement person, animal, object, event, or metaphor. If uncertain, keep the source phrase rather than guessing.',
            'Do not omit, summarize, explain, or add facts. Preserve every input key exactly.',
            'Return ONLY one valid JSON object with the exact same keys and translated string values.',
          ].join('\n'),
        },
        { role: 'user', content: JSON.stringify(toTranslate) },
      ],
      temperature: 0.1,
      max_tokens: 4500,
    };
    let result: any;
    if (ai.kind === 'binding') {
      result = await ai.ai.run(TEXT_MODEL, input);
    } else {
      const response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(ai.accountId)}/ai/run/${TEXT_MODEL.split('/').map(encodeURIComponent).join('/')}`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + ai.apiToken, 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
          cache: 'no-store',
          signal: AbortSignal.timeout(45_000),
        },
      );
      if (!response.ok) {
        console.warn('[translate] Cloudflare AI returned HTTP', response.status);
        return null;
      }
      const payload = await response.json() as any;
      if (payload?.success === false) {
        console.warn('[translate] Cloudflare AI returned an unsuccessful response');
        return null;
      }
      result = payload?.result;
    }

    const raw = typeof result === 'string' ? result
      : typeof result?.response === 'string' ? result.response
      : typeof result?.choices?.[0]?.message?.content === 'string' ? result.choices[0].message.content
      : '';
    if (!raw.trim()) return null;
    const cleaned = raw.trim()
      .replace(/^\x60\x60\x60(?:json)?\s*/i, '')
      .replace(/\s*\x60\x60\x60$/, '');
    const first = cleaned.indexOf('{');
    const last = cleaned.lastIndexOf('}');
    if (first < 0 || last <= first) return null;
    const parsed = JSON.parse(cleaned.slice(first, last + 1)) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const output: Record<string, string> = {};
    for (const [key, original] of Object.entries(toTranslate)) {
      const candidate = parsed[key];
      if (typeof candidate === 'string' && candidate.trim() && PERSIAN_RE.test(candidate)) {
        output[key] = fixZwnj(candidate.trim());
      } else if (PERSIAN_RE.test(original)) {
        output[key] = fixZwnj(original);
      }
    }
    return Object.keys(output).length ? output : null;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn('[translate] Cloudflare AI unavailable; trying public fallbacks:', message);
    return null;
  }
}

/**
 * Free per-field fallback (MyMemory). Its anonymous quota is per-IP and
 * limited — treat every failure as a real failure (the caller reports it).
 */
async function translateWithMyMemory(key: string, value: string): Promise<string | null> {
  // MyMemory's autodetect can echo English source text in some regions.
  // Retry Latin-script input with an explicit English → Persian language pair.
  const languagePairs = /[A-Za-z]/.test(value)
    ? ['en|fa', 'autodetect|fa']
    : ['autodetect|fa'];
  const attempts = await Promise.all(languagePairs.map(async (langpair) => {
    try {
      const params = new URLSearchParams({ q: value, langpair });
      const response = await fetch(
        `https://api.mymemory.translated.net/get?${params.toString()}`,
        { signal: AbortSignal.timeout(6_000), headers: { Accept: 'application/json' }, cache: 'no-store' }
      );
      if (!response.ok) return null;
      const payload = await response.json() as {
        responseStatus?: number;
        responseData?: { translatedText?: string };
      };
      const translated = payload.responseData?.translatedText?.trim() || '';
      if (payload.responseStatus !== 200 || !translated || !PERSIAN_RE.test(translated)) return null;
      return fixZwnj(translated);
    } catch {
      return null;
    }
  }));
  return attempts.find((translated): translated is string => Boolean(translated)) ?? null;
}

export async function POST(request: NextRequest) {
  // --- 1. Authentication + permission ---
  // Only users who can edit/add shows should be able to translate them.
  const gate = await gatePermissionAny(request, 'add_shows', 'edit_shows');
  if (!gate.ok) {
    return NextResponse.json({ error: gate.status === 401 ? 'احراز هویت لازم است' : gate.status === 503 ? 'سرویس احراز هویت موقتاً در دسترس نیست؛ چند لحظه بعد دوباره تلاش کنید' : 'دسترسی غیرمجاز — نیاز به مجوز ویرایش برنامه' }, { status: gate.status });
  }
  // Rate limiting lives on the backend that owns the session; fall back to
  // the configured backend on an allow-list mismatch instead of a phantom 403.
  const apiBase = getApiBaseForRequest(request) || getConfiguredApiBase();
  if (!apiBase) return NextResponse.json({ error: 'سرور انتخاب‌شده در فهرست سرورهای مجاز نیست' }, { status: 403 });

  const authorization = request.headers.get('Authorization') || '';
  let rateResponse: Response;
  try {
    rateResponse = await fetch(apiBase + '/api/rate-limit/translate', {
      method: 'POST',
      headers: { Authorization: authorization },
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    return NextResponse.json({ error: 'سرویس محدودیت ترجمه در سرور انتخاب‌شده در دسترس نیست' }, { status: 503 });
  }
  if (!rateResponse.ok) {
    const payload = await rateResponse.json().catch(() => ({}));
    return NextResponse.json(
      { error: payload.error || 'محدودیت ترجمه اعمال شد' },
      { status: rateResponse.status, headers: rateResponse.headers.get('Retry-After') ? { 'Retry-After': rateResponse.headers.get('Retry-After')! } : undefined }
    );
  }

  try {
    // --- 3. Parse + validate input ---
    const raw = await request.text();
    // Measure in UTF-8 BYTES, not characters — Persian is 2 bytes/char.
    const rawBytes = Buffer.byteLength(raw, 'utf8');
    if (rawBytes > MAX_TOTAL_BYTES) {
      return NextResponse.json(
        { error: `حجم درخواست بیش از حد است (حداکثر ${MAX_TOTAL_BYTES} بایت، ارسال‌شده: ${rawBytes} بایت)` },
        { status: 413 }
      );
    }
    let body: TranslateRequest;
    try {
      body = JSON.parse(raw) as TranslateRequest;
    } catch {
      return NextResponse.json({ error: 'JSON نامعتبر' }, { status: 400 });
    }

    const fields = body?.fields || {};
    if (typeof fields !== 'object' || Array.isArray(fields)) {
      return NextResponse.json({ error: 'fields باید یک object باشد' }, { status: 400 });
    }
    const fieldKeys = Object.keys(fields);
    if (fieldKeys.length === 0) {
      return NextResponse.json({ error: 'fields object is required' }, { status: 400 });
    }
    if (fieldKeys.length > MAX_FIELDS) {
      return NextResponse.json(
        { error: `تعداد فیلدها بیش از حد است (حداکثر ${MAX_FIELDS} فیلد)` },
        { status: 400 }
      );
    }

    // --- 4. Partition fields into translate vs. preserved ---
    const toTranslate: Record<string, string> = {};
    const translations: Record<string, string> = {};
    const warnings: string[] = [];

    for (const key of fieldKeys) {
      const value = fields[key];
      if (typeof value !== 'string') continue;
      if (value.length > MAX_FIELD_CHARS) {
        warnings.push(`field "${key}": طول بیش از حد (${value.length} > ${MAX_FIELD_CHARS}); نادیده گرفته شد`);
        continue;
      }
      if (!value.trim()) continue;
      if (PRESERVED_FIELDS.has(key)) continue;
      if (key === 'name' && PRESERVE_ORIGINAL_TITLE) {
        translations[key] = value;
        continue;
      }
      toTranslate[key] = value;
    }

    if (Object.keys(toTranslate).length === 0) {
      return NextResponse.json({
        translations,
        warnings,
        translatedCount: 0,
        preservedFields: Array.from(PRESERVED_FIELDS),
        originalTitlePreserved: PRESERVE_ORIGINAL_TITLE,
      });
    }

    // --- 5. Primary engine + per-field provider recovery ---
    const pipeline = await translateFieldsWithFallback(
      toTranslate,
      translateWithCloudflareAI,
      translateWithMyMemory,
      translateWithGoogle,
    );
    Object.assign(translations, pipeline.translations);
    warnings.push(...pipeline.warnings);

    return NextResponse.json({
      translations,
      warnings,
      serviceError: pipeline.serviceError,
      engine: pipeline.engine,
      translatedCount: pipeline.translatedCount,
      preservedFields: Array.from(PRESERVED_FIELDS),
      originalTitlePreserved: PRESERVE_ORIGINAL_TITLE,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[translate] endpoint error:', msg);
    return NextResponse.json(
      { error: 'Translation service unavailable: ' + msg },
      { status: 500 }
    );
  }
}
