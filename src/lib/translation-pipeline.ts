import { fixZwnj } from '@/lib/persian-text';

const PERSIAN_RE = /[\\u0600-\\u06FF\\u0750-\\u077F\\uFE70-\\uFEFF]/;

type TranslationMap = Record<string, string>;
type PrimaryProvider = (fields: TranslationMap) => Promise<TranslationMap | null>;
type MyMemoryProvider = (key: string, value: string) => Promise<string | null>;
type GoogleProvider = (value: string) => Promise<string | null>;

export interface TranslationPipelineResult {
  translations: TranslationMap;
  warnings: string[];
  engine: 'llm' | 'mymemory' | 'google-gtx' | 'none';
  serviceError: boolean;
  translatedCount: number;
}

/**
 * Use Google GTX first for independent field-level translation. The contextual
 * model is a recovery path for fields Google cannot translate; MyMemory is last.
 * Accept Persian output only and preserve the original whenever all providers fail.
 */
export async function translateFieldsWithFallback(
  fields: TranslationMap,
  primaryProvider: PrimaryProvider,
  myMemoryProvider: MyMemoryProvider,
  googleProvider: GoogleProvider,
): Promise<TranslationPipelineResult> {
  const output: TranslationMap = {};
  const warnings: string[] = [];
  const pending: TranslationMap = {};
  let translatedCount = 0;
  let usedGoogle = false;
  let usedMyMemory = false;
  let usedLlm = false;

  // Preserve already-Persian content and ask Google for each foreign field first.
  for (const [key, original] of Object.entries(fields)) {
    if (!original.trim() || PERSIAN_RE.test(original)) {
      output[key] = fixZwnj(original);
      continue;
    }
    let translated: string | null = null;
    try {
      const candidate = await googleProvider(original);
      if (candidate && PERSIAN_RE.test(candidate)) translated = candidate.trim();
    } catch { /* try the contextual model below */ }
    if (translated) {
      output[key] = fixZwnj(translated);
      translatedCount += 1;
      usedGoogle = true;
    } else {
      pending[key] = original;
    }
  }

  // Batch unresolved fields through the contextual model, without replacing
  // any successful Google translation.
  if (Object.keys(pending).length) {
    let modelTranslations: TranslationMap | null = null;
    try { modelTranslations = await primaryProvider(pending); }
    catch { modelTranslations = null; }
    for (const [key, original] of Object.entries(pending)) {
      const candidate = typeof modelTranslations?.[key] === 'string' ? modelTranslations[key].trim() : '';
      if (candidate && PERSIAN_RE.test(candidate)) {
        output[key] = fixZwnj(candidate);
        translatedCount += 1;
        usedLlm = true;
        continue;
      }
      let memoryValue: string | null = null;
      try {
        const value = await myMemoryProvider(key, original);
        if (value && PERSIAN_RE.test(value)) memoryValue = value.trim();
      } catch { /* preserve original below */ }
      if (memoryValue) {
        output[key] = fixZwnj(memoryValue);
        translatedCount += 1;
        usedMyMemory = true;
      } else {
        output[key] = original;
        warnings.push(`field "${key}": هیچ‌یک از سرویس‌های ترجمه خروجی فارسی معتبر ندادند؛ متن اصلی حفظ شد`);
      }
    }
  }

  return {
    translations: output,
    warnings,
    engine: usedGoogle ? 'google-gtx' : usedLlm ? 'llm' : usedMyMemory ? 'mymemory' : 'none',
    serviceError: translatedCount === 0 && Object.keys(fields).some(key => Boolean(fields[key]?.trim()) && !PERSIAN_RE.test(fields[key])),
    translatedCount,
  };
}
