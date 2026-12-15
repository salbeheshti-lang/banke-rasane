import { fixZwnj } from '@/lib/persian-text';

const PERSIAN_RE = /[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/;

type TranslationMap = Record<string, string>;
type PrimaryProvider = (fields: TranslationMap) => Promise<TranslationMap | null>;
type MyMemoryProvider = (key: string, value: string) => Promise<string | null>;
type GoogleProvider = (value: string) => Promise<string | null>;

export interface TranslationPipelineResult {
  translations: TranslationMap;
  warnings: string[];
  engine: 'google-gtx' | 'none';
  serviceError: boolean;
  translatedCount: number;
}

/**
 * Google Translate is the sole translation provider. The legacy callback
 * parameters remain for compatibility but are never invoked. Pure Persian
 * fields are preserved; mixed Persian/Latin fields still go through Google.
 */
export async function translateFieldsWithFallback(
  fields: TranslationMap,
  _primaryProvider: PrimaryProvider,
  _myMemoryProvider: MyMemoryProvider,
  googleProvider: GoogleProvider,
): Promise<TranslationPipelineResult> {
  const translations: TranslationMap = {};
  const warnings: string[] = [];
  let translatedCount = 0;
  let failedCount = 0;
  const entries = Object.entries(fields);

  // Process a small number of fields concurrently. This avoids a long serial
  // chain of Google requests while staying conservative with the free service.
  for (let offset = 0; offset < entries.length; offset += 3) {
    const batch = entries.slice(offset, offset + 3);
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
      if (result.failed) {
        failedCount += 1;
        warnings.push(`field "${result.key}": Google Translate در دسترس نبود یا ترجمهٔ فارسی معتبر برنگرداند؛ متن اصلی حفظ شد.`);
      }
    }
  }

  return {
    translations,
    warnings,
    engine: translatedCount > 0 ? 'google-gtx' : 'none',
    serviceError: failedCount > 0,
    translatedCount,
  };
}
