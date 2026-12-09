import { fixZwnj } from '@/lib/persian-text';

const PERSIAN_RE = /[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/;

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
 * partial or non-Persian field independently. A small worker pool prevents
 * slow provider fallbacks from serially blocking the entire form.
 */
export async function translateFieldsWithFallback(
  fields: TranslationMap,
  primaryProvider: PrimaryProvider,
  myMemoryProvider: MyMemoryProvider,
  googleProvider: GoogleProvider,
): Promise<TranslationPipelineResult> {
  const primary = await primaryProvider(fields);
  const entries = Object.entries(fields);
  const results: Array<{
    key: string;
    value: string;
    engine: 'llm' | 'mymemory' | 'google-gtx' | 'none';
    warning?: string;
  } | undefined> = new Array(entries.length);
  let cursor = 0;

  const translateOne = async ([key, original]: [string, string]) => {
    const candidate = typeof primary?.[key] === 'string' ? primary[key].trim() : '';
    if (candidate && PERSIAN_RE.test(candidate)) {
      return { key, value: fixZwnj(candidate), engine: 'llm' as const };
    }

    let translated = await myMemoryProvider(key, original);
    if (translated && PERSIAN_RE.test(translated)) {
      return { key, value: fixZwnj(translated.trim()), engine: 'mymemory' as const };
    }

    translated = await googleProvider(original);
    if (translated && PERSIAN_RE.test(translated)) {
      return { key, value: fixZwnj(translated.trim()), engine: 'google-gtx' as const };
    }

    return {
      key,
      value: original,
      engine: 'none' as const,
      warning: `field "${key}": هیچ‌یک از سرویس‌های ترجمه خروجی فارسی معتبر ندادند؛ متن اصلی حفظ شد`,
    };
  };

  const worker = async () => {
    while (true) {
      const index = cursor++;
      if (index >= entries.length) return;
      results[index] = await translateOne(entries[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, entries.length) }, () => worker()));

  const output: TranslationMap = {};
  const warnings: string[] = [];
  let translatedCount = 0;
  let usedGoogle = false;
  let usedMyMemory = false;
  let usedLlm = false;

  for (const result of results) {
    if (!result) continue;
    output[result.key] = result.value;
    if (result.warning) warnings.push(result.warning);
    if (result.engine !== 'none') translatedCount += 1;
    if (result.engine === 'google-gtx') usedGoogle = true;
    if (result.engine === 'mymemory') usedMyMemory = true;
    if (result.engine === 'llm') usedLlm = true;
  }

  return {
    translations: output,
    warnings,
    engine: usedGoogle ? 'google-gtx' : usedMyMemory ? 'mymemory' : usedLlm ? 'llm' : 'none',
    serviceError: translatedCount === 0 && entries.length > 0,
    translatedCount,
  };
}
