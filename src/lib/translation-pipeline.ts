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
 * Accept only Persian output from the primary model. Recover each missing,
 * partial or non-Persian field independently so one bad model field cannot
 * disable translation for the rest of the form.
 */
export async function translateFieldsWithFallback(
  fields: TranslationMap,
  primaryProvider: PrimaryProvider,
  myMemoryProvider: MyMemoryProvider,
  googleProvider: GoogleProvider,
): Promise<TranslationPipelineResult> {
  const primary = await primaryProvider(fields);
  const output: TranslationMap = {};
  const warnings: string[] = [];
  let usedMyMemory = false;
  let usedGoogle = false;
  let translatedCount = 0;

  for (const [key, original] of Object.entries(fields)) {
    const candidate = typeof primary?.[key] === 'string' ? primary[key].trim() : '';
    if (candidate && PERSIAN_RE.test(candidate)) {
      output[key] = fixZwnj(candidate);
      translatedCount += 1;
      continue;
    }

    usedMyMemory = true;
    let translated = await myMemoryProvider(key, original);
    if (!translated || !PERSIAN_RE.test(translated)) {
      translated = await googleProvider(original);
      if (translated && PERSIAN_RE.test(translated)) usedGoogle = true;
    }

    if (!translated || !PERSIAN_RE.test(translated)) {
      output[key] = original;
      warnings.push(`field "${key}": هیچ‌یک از سرویس‌های ترجمه خروجی فارسی معتبر ندادند؛ متن اصلی حفظ شد`);
      continue;
    }

    output[key] = fixZwnj(translated.trim());
    translatedCount += 1;
  }

  return {
    translations: output,
    warnings,
    engine: usedGoogle ? 'google-gtx' : usedMyMemory ? 'mymemory' : translatedCount ? 'llm' : 'none',
    serviceError: translatedCount === 0 && Object.keys(fields).length > 0,
    translatedCount,
  };
}
