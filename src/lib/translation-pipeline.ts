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
 * Prefer the dedicated translation engine for fidelity. The small language
 * model is a recovery provider, not a quality oracle: Persian-script output
 * alone is not proof of a correct translation. MyMemory is the last fallback.
 */
export async function translateFieldsWithFallback(
  fields: TranslationMap,
  primaryProvider: PrimaryProvider,
  myMemoryProvider: MyMemoryProvider,
  googleProvider: GoogleProvider,
): Promise<TranslationPipelineResult> {
  const entries = Object.entries(fields);
  const results: Array<{
    key: string;
    value: string;
    engine: 'llm' | 'mymemory' | 'google-gtx' | 'none';
    warning?: string;
  } | undefined> = new Array(entries.length);
  let cursor = 0;

  const translateWithGoogle = async ([key, original]: [string, string]) => {
    try {
      const translated = await googleProvider(original);
      if (translated && PERSIAN_RE.test(translated)) {
        return { key, value: fixZwnj(translated.trim()), engine: 'google-gtx' as const };
      }
    } catch { /* continue with the model fallback */ }
    return undefined;
  };

  const googleWorker = async () => {
    while (true) {
      const index = cursor++;
      if (index >= entries.length) return;
      results[index] = await translateWithGoogle(entries[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, entries.length) }, () => googleWorker()));

  const pending = entries.filter(([key]) => !results.find((item) => item?.key === key));
  let modelTranslations: TranslationMap | null = null;
  if (pending.length) {
    try { modelTranslations = await primaryProvider(Object.fromEntries(pending)); }
    catch { modelTranslations = null; }
  }

  for (const [key, original] of pending) {
    const candidate = typeof modelTranslations?.[key] === 'string' ? modelTranslations[key].trim() : '';
    if (candidate && PERSIAN_RE.test(candidate)) {
      results[entries.findIndex(([entryKey]) => entryKey === key)] = {
        key, value: fixZwnj(candidate), engine: 'llm',
      };
      continue;
    }
    try {
      const translated = await myMemoryProvider(key, original);
      if (translated && PERSIAN_RE.test(translated)) {
        results[entries.findIndex(([entryKey]) => entryKey === key)] = {
          key, value: fixZwnj(translated.trim()), engine: 'mymemory',
        };
        continue;
      }
    } catch { /* preserve original below */ }
    results[entries.findIndex(([entryKey]) => entryKey === key)] = {
      key,
      value: original,
      engine: 'none',
      warning: `field "${key}": هیچ‌یک از سرویس‌های ترجمه خروجی فارسی معتبر ندادند؛ متن اصلی حفظ شد`,
    };
  }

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
    engine: usedGoogle ? 'google-gtx' : usedLlm ? 'llm' : usedMyMemory ? 'mymemory' : 'none',
    serviceError: translatedCount === 0 && entries.length > 0,
    translatedCount,
  };
}
