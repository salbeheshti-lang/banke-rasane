import { fixZwnj } from '@/lib/persian-text';

const PERSIAN_RE = /[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/;

type TranslationMap = Record<string, string>;
type PrimaryProvider = (fields: TranslationMap) => Promise<TranslationMap | null>;
type MyMemoryProvider = (key: string, value: string) => Promise<string | null>;
type GoogleProvider = (value: string) => Promise<string | null>;

export interface TranslationPipelineResult {
  translations: TranslationMap;
  warnings: string[];
  engine: 'google-gtx' | 'workers-ai' | 'google-gtx+workers-ai' | 'none';
  serviceError: boolean;
  translatedCount: number;
}

/**
 * Google GTX is tried first. Failed fields are sent together to the configured
 * primary fallback (Cloudflare Workers AI in the central QA runtime). Pure
 * Persian fields are preserved and original text is never discarded.
 */
export async function translateFieldsWithFallback(
  fields: TranslationMap,
  primaryProvider: PrimaryProvider,
  _myMemoryProvider: MyMemoryProvider,
  googleProvider: GoogleProvider,
): Promise<TranslationPipelineResult> {
  const translations: TranslationMap = {};
  const warnings: string[] = [];
  let translatedCount = 0;
  const failedOriginals: TranslationMap = {};
  const entries = Object.entries(fields);

  // Process only two fields concurrently to reduce free Google GTX rate pressure.
  for (let offset = 0; offset < entries.length; offset += 2) {
    const batch = entries.slice(offset, offset + 2);
    const results = await Promise.all(batch.map(async ([key, original]) => {
      const hasLatinText = /[A-Za-z]/.test(original);
      const hasPersianText = PERSIAN_RE.test(original);
      if (!original.trim() || (hasPersianText && !hasLatinText)) {
        return { key, value: fixZwnj(original), translated: false, failed: false };
      }
      try {
        const candidate = await googleProvider(original);
        if (candidate && PERSIAN_RE.test(candidate) && candidate.trim() !== original.trim()) {
          return { key, value: fixZwnj(candidate.trim()), translated: true, failed: false };
        }
      } catch {
        // Google is the only permitted provider; do not silently switch engines.
      }
      return { key, value: original, translated: false, failed: true };
    }));
    for (const result of results) {
      translations[result.key] = result.value;
      if (result.translated) translatedCount += 1;
      if (result.failed) failedOriginals[result.key] = result.value;
    }
  }

  let fallbackTranslations: TranslationMap | null = null;
  if (Object.keys(failedOriginals).length) {
    try { fallbackTranslations = await primaryProvider(failedOriginals); }
    catch { fallbackTranslations = null; }
  }

  let fallbackCount = 0;
  let failedCount = 0;
  for (const [key, original] of Object.entries(failedOriginals)) {
    const candidate = typeof fallbackTranslations?.[key] === 'string'
      ? fallbackTranslations[key].trim()
      : '';
    if (candidate && PERSIAN_RE.test(candidate) && candidate !== original.trim()) {
      translations[key] = fixZwnj(candidate);
      translatedCount += 1;
      fallbackCount += 1;
    } else {
      failedCount += 1;
      warnings.push(`field "${key}": ترجمهٔ خودکار در دسترس نبود یا خروجی فارسی معتبر برنگرداند؛ متن اصلی حفظ شد.`);
    }
  }

  return {
    translations,
    warnings,
    engine: fallbackCount > 0
      ? (translatedCount > fallbackCount ? 'google-gtx+workers-ai' : 'workers-ai')
      : translatedCount > 0 ? 'google-gtx' : 'none',
    serviceError: failedCount > 0,
    translatedCount,
  };
}
