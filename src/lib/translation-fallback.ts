import { fixZwnj } from '@/lib/persian-text';

const PERSIAN_RE = /[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/;

/**
 * Independent unauthenticated provider fallback. The route calls this only
 * after the configured LLM and MyMemory have failed. Never accept a response
 * that does not contain Persian text.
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
