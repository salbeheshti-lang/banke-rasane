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

/** Prefer the configured context-aware language model. Google GTX is recovery only. */
export async function translateFieldsWithFallback(
  fields: TranslationMap,
  primaryProvider: PrimaryProvider,
  myMemoryProvider: MyMemoryProvider,
  googleProvider: GoogleProvider,
): Promise<TranslationPipelineResult> {
  let modelTranslations: TranslationMap | null = null;
  try { modelTranslations = await primaryProvider(fields); }
  catch { modelTranslations = null; }

  const output: TranslationMap = {};
  const warnings: string[] = [];
  let translatedCount = 0;
  let usedGoogle = false;
  let usedMyMemory = false;
  let usedLlm = false;

  for (const [key, original] of Object.entries(fields)) {
    const modelValue = typeof modelTranslations?.[key] === 'string' ? modelTranslations[key].trim() : '';
    if (modelValue && PERSIAN_RE.test(modelValue)) {
      output[key] = fixZwnj(modelValue);
      translatedCount += 1;
      usedLlm = true;
      continue;
    }

    let googleValue: string | null = null;
    try {
      const translated = await googleProvider(original);
      if (translated && PERSIAN_RE.test(translated)) googleValue = translated;
    } catch { /* try MyMemory below */ }
    if (googleValue) {
      output[key] = fixZwnj(googleValue.trim());
      translatedCount += 1;
      usedGoogle = true;
      continue;
    }

    try {
      const translated = await myMemoryProvider(key, original);
      if (translated && PERSIAN_RE.test(translated)) {
        output[key] = fixZwnj(translated.trim());
        translatedCount += 1;
        usedMyMemory = true;
        continue;
      }
    } catch { /* preserve original below */ }

    output[key] = original;
    warnings.push(`field "${key}": هیچ‌یک از سرویس‌های ترجمه خروجی فارسی معتبر ندادند؛ متن اصلی حفظ شد`);
  }

  return {
    translations: output,
    warnings,
    engine: usedLlm ? 'llm' : usedGoogle ? 'google-gtx' : usedMyMemory ? 'mymemory' : 'none',
    serviceError: translatedCount === 0 && Object.keys(fields).length > 0,
    translatedCount,
  };
}
