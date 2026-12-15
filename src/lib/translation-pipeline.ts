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
 * parameters remain in the signature for compatibility but are never invoked.
 * If Google is unavailable, preserve the original source and report the failure.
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

  for (const [key, original] of Object.entries(fields)) {
    if (!original.trim() || PERSIAN_RE.test(original)) {
      translations[key] = fixZwnj(original);
      continue;
    }
    try {
      const candidate = await googleProvider(original);
      if (candidate && PERSIAN_RE.test(candidate) && candidate.trim() !== original.trim()) {
        translations[key] = fixZwnj(candidate.trim());
        translatedCount += 1;
        continue;
      }
    } catch {
      // Google is the only permitted provider; do not silently switch engines.
    }
    translations[key] = original;
    failedCount += 1;
    warnings.push(`field "${key}": Google Translate در دسترس نبود یا ترجمهٔ فارسی معتبر برنگرداند؛ متن اصلی حفظ شد.`);
  }

  return {
    translations,
    warnings,
    engine: translatedCount > 0 ? 'google-gtx' : 'none',
    serviceError: failedCount > 0,
    translatedCount,
  };
}
