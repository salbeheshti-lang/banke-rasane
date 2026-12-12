import { fixZwnj } from '@/lib/persian-text';

const PERSIAN_RE = /[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/;

/**
 * Independent provider fallback for Worker and Node runtimes. Try Google's
 * auto-detection first, then an explicit English source and the alternate
 * Google host. Accept only Persian output; never silently accept an echo.
 */
export async function translateWithGoogle(value: string): Promise<string | null> {
  const endpoints = /[A-Za-z]/.test(value) && !/[\\u0600-\\u06FF\\u0750-\\u077F\\uFE70-\\uFEFF]/.test(value)
    ? [
        { host: 'https://translate.googleapis.com/translate_a/single', source: 'en' },
        { host: 'https://translate.googleapis.com/translate_a/single', source: 'auto' },
        { host: 'https://translate.google.com/translate_a/single', source: 'auto' },
      ]
    : [
        { host: 'https://translate.googleapis.com/translate_a/single', source: 'auto' },
        { host: 'https://translate.google.com/translate_a/single', source: 'auto' },
      ];

  const attempts = await Promise.all(endpoints.map(async (endpoint) => {
    try {
      const url = new URL(endpoint.host);
      url.searchParams.set('client', 'gtx');
      url.searchParams.set('sl', endpoint.source);
      url.searchParams.set('tl', 'fa');
      url.searchParams.set('dt', 't');
      url.searchParams.set('q', value);
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(6_000),
        cache: 'no-store',
      });
      if (!response.ok) return null;
      const payload = await response.json() as unknown;
      if (!Array.isArray(payload) || !Array.isArray(payload[0])) return null;
      const translated = payload[0]
        .filter((part): part is unknown[] => Array.isArray(part))
        .map((part) => typeof part[0] === 'string' ? part[0] : '')
        .join('')
        .trim();
      return translated && PERSIAN_RE.test(translated) ? fixZwnj(translated) : null;
    } catch {
      return null;
    }
  }));
  return attempts.find((translated): translated is string => Boolean(translated)) ?? null;
}
