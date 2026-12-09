import { fixZwnj } from '@/lib/persian-text';

const PERSIAN_RE = /[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/;

/**
 * Independent provider fallback for Worker and Node runtimes. Try Google's
 * auto-detection first, then an explicit English source and the alternate
 * Google host. Accept only Persian output; never silently accept an echo.
 */
export async function translateWithGoogle(value: string): Promise<string | null> {
  const endpoints = [
    { host: 'https://translate.googleapis.com/translate_a/single', source: 'auto' },
    { host: 'https://translate.googleapis.com/translate_a/single', source: 'en' },
    { host: 'https://translate.google.com/translate_a/single', source: 'auto' },
  ];

  for (const endpoint of endpoints) {
    try {
      const url = new URL(endpoint.host);
      url.searchParams.set('client', 'gtx');
      url.searchParams.set('sl', endpoint.source);
      url.searchParams.set('tl', 'fa');
      url.searchParams.set('dt', 't');
      url.searchParams.set('q', value);
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8_000),
        cache: 'no-store',
      });
      if (!response.ok) continue;
      const payload = await response.json() as unknown;
      if (!Array.isArray(payload) || !Array.isArray(payload[0])) continue;
      const translated = payload[0]
        .filter((part): part is unknown[] => Array.isArray(part))
        .map((part) => typeof part[0] === 'string' ? part[0] : '')
        .join('')
        .trim();
      if (translated && PERSIAN_RE.test(translated)) return fixZwnj(translated);
    } catch {
      // Continue to the next independent endpoint/source-language attempt.
    }
  }
  return null;
}
