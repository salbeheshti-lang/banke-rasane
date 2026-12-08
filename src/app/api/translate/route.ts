import { NextRequest, NextResponse } from 'next/server';
import ZAI from 'z-ai-web-dev-sdk';
import { gatePermissionAny, getApiBaseForRequest, getConfiguredApiBase } from '@/lib/server-auth';
import { fixZwnj } from '@/lib/persian-text';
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
  'videos', 'tags', 'isFilm', 'imageSource', 'country',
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
async function translateWithLlm(toTranslate: Record<string, string>): Promise<Record<string, string> | null> {
  try {
    const zai = await ZAI.create();
    const fieldsJson = JSON.stringify(toTranslate, null, 2);
    const completion = await zai.chat.completions.create({
      messages: [
        {
          role: 'assistant',
          content: [
            'You are a professional translator for a Persian-language TV-program archive (بانک رسانه).',
            'You will receive a JSON object whose values are text in various languages (English, Japanese, Arabic, Turkish, French, German…).',
            'Translate each value into fluent, natural Persian (فارسی).',
            '',
            'Rules:',
            '1. Preserve all proper nouns (person names, network names, brand names) in their original form.',
            '2. Preserve all URLs (http://, https://) exactly as-is.',
            '3. Preserve numbers (years, episode counts, ratings) as-is.',
            '4. If a value is already in Persian, return it unchanged.',
            '5. If a value is empty or whitespace-only, return an empty string.',
            '6. Use correct Persian orthography with the ZERO WIDTH NON-JOINER (نیم‌فاصله): «می‌شود»، «برنامه‌ای»، «تخته‌سیاه»، «گفت‌وگویی» — never «میشود»، «برنامهای»، «تختهسیاه».',
            '7. Use Persian digits sparingly — keep source digits as they are.',
            '',
            'CRITICAL: Respond with ONLY a valid JSON object — no markdown, no code fences, no commentary.',
            'The JSON object must have the EXACT same keys as the input, with translated values.',
            'Example input: {"summary": "Hello world"}',
            'Example output: {"summary": "سلام دنیا"}',
          ].join('\n'),
        },
        {
          role: 'user',
          content: fieldsJson,
        },
      ],
      thinking: { type: 'disabled' },
    });

    const raw = completion.choices[0]?.message?.content?.trim() || '';
    if (!raw) return null;

    // Strip markdown code fences wherever they appear (the model sometimes
    // emits only a trailing ``` or wraps the JSON with ```json … ```).
    const cleaned = raw
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/```\s*$/,'')
      .trim();
    // Some models prepend prose. Fall back to the outermost {...} span.
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    const candidate = start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned;

    const parsed = JSON.parse(candidate) as Record<string, unknown>;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') out[key] = value;
    }
    return out;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[translate] LLM engine unavailable, falling back to MyMemory:', msg);
    return null;
  }
}

/**
 * Free per-field fallback (MyMemory). Its anonymous quota is per-IP and
 * limited — treat every failure as a real failure (the caller reports it).
 */
export async function translateWithGoogle(value: string): Promise<string | null> {
  try {
    const url = new URL('https://translate.googleapis.com/translate_a/single');
    url.searchParams.set('client', 'gtx');
    url.searchParams.set('sl', 'auto');
    url.searchParams.set('tl', 'fa');
    url.searchParams.set('dt', 't');
    url.searchParams.set('q', value);
    const response = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) return null;
    const payload = await response.json() as unknown;
    if (!Array.isArray(payload) || !Array.isArray(payload[0])) return null;
    const translated = payload[0]
      .filter((part): part is unknown[] => Array.isArray(part))
      .map((part) => typeof part[0] === 'string' ? part[0] : '')
      .join('')
      .trim();
    if (!translated || !PERSIAN_RE.test(translated)) return null;
    return fixZwnj(translated);
  } catch {
    return null;
  }
}

async function translateWithMyMemory(key: string, value: string): Promise<string | null> {
  try {
    const params = new URLSearchParams({ q: value, langpair: 'autodetect|fa' });
    const response = await fetch(
      `https://api.mymemory.translated.net/get?${params.toString()}`,
      { signal: AbortSignal.timeout(12000), headers: { Accept: 'application/json' } }
    );
    if (!response.ok) return null;
    const payload = await response.json() as {
      responseStatus?: number;
      responseData?: { translatedText?: string };
    };
    const translated = payload.responseData?.translatedText?.trim() || '';
    if (payload.responseStatus !== 200 || !translated || !PERSIAN_RE.test(translated)) return null;
    // MyMemory output frequently mangles نیم‌فاصله — repair before returning.
    return fixZwnj(translated);
  } catch {
    return null;
  }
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

    // --- 5. Primary engine: server-side LLM, one call for every field ---
    let parsed: Record<string, string> | null = await translateWithLlm(toTranslate);

    // --- 6. Fallback engine: free MyMemory, per field ---
    let usedFallback = false;
    let usedGoogleFallback = false;
    if (!parsed) {
      usedFallback = true;
      parsed = {};
      for (const [key, value] of Object.entries(toTranslate)) {
        let translated = await translateWithMyMemory(key, value);
        if (translated === null) {
          // A second independent provider prevents MyMemory quota/outage from
          // making the Persian-translation action silently unusable.
          translated = await translateWithGoogle(value);
          if (translated !== null) usedGoogleFallback = true;
        }
        if (translated === null) {
          warnings.push(`field "${key}": سرویس‌های ترجمه پاسخ ندادند؛ متن اصلی حفظ شد`);
          continue;
        }
        parsed[key] = translated;
      }
    }

    // --- 7. Merge + output sanity check + نیم‌فاصله repair ---
    let translatedAny = false;
    for (const [key, value] of Object.entries(toTranslate)) {
      const translated = parsed[key];
      if (typeof translated !== 'string' || !translated.trim()) {
        translations[key] = value;
        if (!usedFallback) warnings.push(`field "${key}": ترجمه دریافت نشد؛ متن اصلی حفظ شد`);
        continue;
      }
      // Reject translations that contain NO Persian/Arabic characters —
      // this catches cases where the model returned English, echoed the
      // system prompt, or returned garbage. Keep the original instead.
      if (!PERSIAN_RE.test(translated)) {
        translations[key] = value;
        warnings.push(`field "${key}": خروجی ترجمه فارسی نبود؛ متن اصلی حفظ شد`);
        continue;
      }
      translations[key] = fixZwnj(translated.trim());
      translatedAny = true;
    }

    // Honest failure flag: nothing translated at all AND at least one field
    // was sent. The UI shows the warnings instead of the misleading
    // «متن از قبل فارسی است» toast.
    const serviceError = !translatedAny && Object.keys(toTranslate).length > 0;

    return NextResponse.json({
      translations,
      warnings,
      serviceError,
      engine: usedGoogleFallback ? 'google-gtx' : usedFallback ? 'mymemory' : 'llm',
      translatedCount: Object.keys(translations).length,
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
