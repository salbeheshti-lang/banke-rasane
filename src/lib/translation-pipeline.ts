import { fixZwnj } from '@/lib/persian-text';

const PERSIAN_RE = /[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/;

function isMostlyPersian(value: string): boolean {
  const persian = (value.match(/[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/g) || []).length;
  const latin = (value.match(/[A-Za-z]/g) || []).length;
  return persian > 0 && persian >= Math.max(4, latin * 1.2);
}

function isUsablePersianTranslation(value: string, original: string): boolean {
  const candidate = value.trim();
  if (!candidate || candidate === original.trim() || !PERSIAN_RE.test(candidate)) return false;
  const persian = (candidate.match(/[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/g) || []).length;
  const latin = (candidate.match(/[A-Za-z]/g) || []).length;
  return persian >= Math.max(2, Math.ceil(latin * 0.6));
}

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
      if (!original.trim() || isMostlyPersian(original)) {
        return { key, value: fixZwnj(original), translated: false, failed: false };
      }
      try {
        const candidate = await googleProvider(original);
        if (candidate && isUsablePersianTranslation(candidate, original)) {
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
    if (candidate && isUsablePersianTranslation(candidate, original)) {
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


/**
 * Low-neuron Cloudflare translation fallback. M2M100 has a dedicated
 * translation interface and returns translated_text directly; unlike a chat
 * model it does not spend tokens on reasoning or JSON wrappers.
 */
export async function translateFieldsWithM2M100(
  fields: TranslationMap,
  ai: { run: (model: string, input: Record<string, unknown>) => Promise<unknown> } | undefined,
): Promise<TranslationMap | null> {
  if (!ai || typeof ai.run !== 'function') return null;
  const output: TranslationMap = {};
  const entries = Object.entries(fields);

  const splitText = (value: string, maxChars = 1500): string[] => {
    const chunks: string[] = [];
    let rest = value.trim();
    while (rest.length > maxChars) {
      let cut = rest.lastIndexOf(' ', maxChars);
      if (cut < Math.floor(maxChars * 0.55)) cut = maxChars;
      chunks.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) chunks.push(rest);
    return chunks;
  };

  for (let offset = 0; offset < entries.length; offset += 2) {
    const batch = entries.slice(offset, offset + 2);
    const results = await Promise.all(batch.map(async ([key, original]) => {
      // Do not feed already-Persian prose with a few Latin proper nouns into
      // an English-source translation model.
      const persianCount = (original.match(/[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/g) || []).length;
      const latinCount = (original.match(/[A-Za-z]/g) || []).length;
      if (!original.trim() || (persianCount > 0 && persianCount >= latinCount * 0.2)) {
        return { key, value: null as string | null };
      }
      const chunks = splitText(original);
      const translated: string[] = [];
      try {
        for (const chunk of chunks) {
          const response = await ai.run('@cf/meta/m2m100-1.2b', {
            text: chunk,
            source_lang: 'en',
            target_lang: 'fa',
          }) as any;
          const candidate = typeof response?.translated_text === 'string'
            ? response.translated_text
            : typeof response?.result?.translated_text === 'string'
              ? response.result.translated_text
              : '';
          const outputPersianCount = (candidate.match(/[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/g) || []).length;
          const outputLatinCount = (candidate.match(/[A-Za-z]/g) || []).length;
          if (!candidate.trim() || !PERSIAN_RE.test(candidate) || outputPersianCount < Math.max(2, outputLatinCount * 0.6)) {
            return { key, value: null as string | null };
          }
          translated.push(candidate.trim());
        }
        return { key, value: fixZwnj(translated.join(' ')) };
      } catch (error) {
        console.warn('[translation] M2M100 fallback unavailable', error instanceof Error ? error.name : 'unknown');
        return { key, value: null as string | null };
      }
    }));
    for (const result of results) {
      if (result.value) output[result.key] = result.value;
    }
  }
  return Object.keys(output).length ? output : null;
}
