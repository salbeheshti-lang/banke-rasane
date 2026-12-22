import { fixZwnj } from '@/lib/persian-text';

const PERSIAN_RE = /[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/;

function splitForGoogle(value: string, maxLength = 850): string[][] {
  const paragraphs = value.replace(/\r\n?/g, '\n').split(/\n\s*\n/);
  const chunks: string[][] = [];
  for (const paragraph of paragraphs) {
    const text = paragraph.trim();
    if (!text) continue;
    if (text.length <= maxLength) {
      chunks.push([text]);
      continue;
    }
    const paragraphChunks: string[] = [];
    const sentences = text.match(/[^.!?]+[.!?]+(?:["')\]]*)|[^.!?]+$/g) || [text];
    let current = '';
    for (const sentence of sentences) {
      const part = sentence.trim();
      if (!part) continue;
      if (current && (current.length + part.length + 1 > maxLength)) {
        paragraphChunks.push(current);
        current = '';
      }
      if (part.length > maxLength) {
        if (current) paragraphChunks.push(current);
        for (let offset = 0; offset < part.length; offset += maxLength) {
          paragraphChunks.push(part.slice(offset, offset + maxLength));
        }
      } else {
        current = current ? current + ' ' + part : part;
      }
    }
    if (current) paragraphChunks.push(current);
    if (paragraphChunks.length) chunks.push(paragraphChunks);
  }
  return chunks;
}

/**
 * Small, source-aware Persian glossary for television terminology.
 * Google Translate remains the only translation engine; this deterministic
 * pass only corrects known domain terms when the original contains them.
 */
export function applyTelevisionGlossary(source: string, translated: string): string {
  let result = translated;

  // Apply a correction only when the corresponding English term is present
  // in the source. Keep replacements narrow so names and unrelated prose survive.
  const rules: Array<{ source: RegExp; translated: RegExp; replacement: string }> = [
    // In TV catalogue metadata, the standalone status "Running" means currently airing.
    { source: /^\s*running\s*$/i, translated: /در حال (?:دویدن|اجرا)/g, replacement: 'در حال پخش' },
    { source: /\bgabfest\b/i, translated: /جشن(?:‌|\s)+روز(?:‌|\s)+هفته/g, replacement: 'برنامهٔ گفت‌وگومحور روزانه' },
    { source: /\bgabfest\b/i, translated: /گابفست\w*[^،؛.!؟]*/g, replacement: 'برنامهٔ گفت‌وگومحور روزانه' },
    { source: /\bgabfest\b/i, translated: /جشن(?:‌|\s)+گفت(?:‌|\s)*وگو(?:ی)?/g, replacement: 'برنامهٔ گفت‌وگومحور' },
    { source: /\btalk[ -]?show\b/i, translated: /نمایش(?:نامه)?(?:‌|\s)+(?:گفت(?:‌|\s)*و?گو|گفت(?:‌|\s)*و?گومحور)/g, replacement: 'تاک‌شو' },
    { source: /\bdaytime talk[ -]?show\b/i, translated: /(?:نمایش(?:نامه)?(?:‌|\s)+(?:گفت(?:‌|\s)*و?گو|گفت(?:‌|\s)*و?گومحور)(?:‌|\s)+روزانه|تاک[‌ -]?شو(?:ی)?(?:‌|\s)+روزانه|تاک[‌ -]?شو(?:ی)?)/g, replacement: 'تاک‌شوی روزانه' },
    { source: /\blate[ -]?night show\b/i, translated: /نمایش(?:نامه)?(?:‌|\s)+(?:آخر شب|دیرهنگام)/g, replacement: 'برنامهٔ شبانه' },
    { source: /\bpanel discussion\b/i, translated: /بحث(?:‌|\s)+(?:پنل|گروهی)/g, replacement: 'گفت‌وگوی پنلی' },
    { source: /\bstudio audience\b/i, translated: /مخاطبان(?:‌|\s)+استودیو/g, replacement: 'تماشاگران استودیو' },
    { source: /\bopening monologue\b/i, translated: /مونولوگ(?:‌|\s)+(?:افتتاحیه|آغاز)/g, replacement: 'مونولوگ آغازین' },
    { source: /\bset design\b/i, translated: /طراحی(?:‌|\s)+(?:مجموعه|ست)/g, replacement: 'طراحی دکور' },
  ];

  for (const rule of rules) {
    if (rule.source.test(source)) result = result.replace(rule.translated, rule.replacement);
  }

  // Repair the known literal GTX rendering only when it is clearly the
  // translation of "gabfest"; do not replace unrelated uses of "جشن".
  if (/\bgabfest\b/i.test(source) && /جشن/.test(result) && !/برنامهٔ?\s+گفت‌?وگومحور/.test(result)) {
    result = result.replace(/جشن[^،؛.!؟]*/g, 'برنامهٔ گفت‌وگومحور روزانه');
  }

  return fixZwnj(result);
}

async function translateGoogleChunk(value: string): Promise<string | null> {
  const hasPersian = /[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/.test(value);
  const endpoints = /[A-Za-z]/.test(value) && !hasPersian
    ? [
        { host: 'https://translate.googleapis.com/translate_a/single', source: 'en' },
        { host: 'https://translate.googleapis.com/translate_a/single', source: 'auto' },
        { host: 'https://translate.google.com/translate_a/single', source: 'auto' },
      ]
    : [
        { host: 'https://translate.googleapis.com/translate_a/single', source: 'auto' },
        { host: 'https://translate.google.com/translate_a/single', source: 'auto' },
      ];

  // Sequential attempts are intentional: do not race several Google endpoints
  // and accept whichever low-quality/partial response happens to arrive first.
  for (const endpoint of endpoints) {
    try {
      const url = new URL(endpoint.host);
      url.searchParams.set('client', 'gtx');
      url.searchParams.set('sl', endpoint.source);
      url.searchParams.set('tl', 'fa');
      url.searchParams.set('dt', 't');
      url.searchParams.set('q', value);
      const response = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'Accept-Language': 'fa,en-US;q=0.9,en;q=0.8',
          'User-Agent': 'Mozilla/5.0 (compatible; BankResaneh/1.0; GoogleTranslate)',
          Referer: 'https://translate.google.com/',
        },
        signal: AbortSignal.timeout(12_000),
        cache: 'no-store',
      });
      if (!response.ok) {
        console.warn('[google-translate] endpoint returned HTTP', response.status, url.hostname);
        // Google GTX rate limits apply across its hostnames; retrying the same
        // query against another hostname only burns the Worker subrequest budget.
        if (response.status === 429 || response.status === 403) return null;
        continue;
      }
      const rawPayload = await response.text();
      const payload = JSON.parse(rawPayload.replace(/^\)\]\}',?\s*/, '')) as unknown;
      if (!Array.isArray(payload) || !Array.isArray(payload[0])) continue;
      const translated = payload[0]
        .filter((part): part is unknown[] => Array.isArray(part))
        .map((part) => typeof part[0] === 'string' ? part[0] : '')
        .join('')
        .trim();
      // Accept Google's complete translated segments, including mixed-language
      // output for proper nouns. Reject only empty, echoed, or non-Persian data.
      if (!translated || !PERSIAN_RE.test(translated) || translated.trim() === value.trim()) continue;
      if (translated.replace(/\s+/g, '').length < 2) continue;
      return applyTelevisionGlossary(value, translated);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[google-translate] request failed', endpoint.host, message.slice(0, 180));
      if (/too many subrequests/i.test(message)) return null;
      // Try another public Google hostname only for ordinary network failures.
    }
  }
  return null;
}

/**
 * Free Google GTX remains the first provider. Long descriptions are translated
 * paragraph-by-paragraph in bounded chunks, preserving source order and every
 * paragraph; a failed chunk rejects the whole Google result rather than
 * silently returning a partial translation.
 */

/**
 * Browser-side Google GTX transport. The user's browser makes the request
 * directly, so Google sees the user's network rather than the shared
 * Cloudflare Worker egress IP. No Google credentials or alternate provider
 * are used. The authenticated same-origin API preflight is handled by the UI.
 */
async function translateGoogleChunkFromBrowser(value: string): Promise<string | null> {
  const hosts = [
    'https://translate.googleapis.com/translate_a/single',
    'https://translate.google.com/translate_a/single',
  ];
  // A single transient network/429/5xx response must not abandon a whole
  // description. Retry once across both public Google hosts, with backoff.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let retryableFailure = false;
    for (const host of hosts) {
      try {
        const url = new URL(host);
        url.searchParams.set('client', 'gtx');
        url.searchParams.set('sl', 'auto');
        url.searchParams.set('tl', 'fa');
        url.searchParams.set('dt', 't');
        url.searchParams.set('q', value);
        const response = await fetch(url.toString(), {
          method: 'GET',
          mode: 'cors',
          credentials: 'omit',
          cache: 'no-store',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(18_000),
        });
        if (response.status === 429 || response.status >= 500) {
          retryableFailure = true;
          continue;
        }
        if (!response.ok) continue;
        const rawPayload = await response.text();
        const payload = JSON.parse(rawPayload.replace(/^\)\]\}',?\s*/, '')) as unknown;
        if (!Array.isArray(payload) || !Array.isArray(payload[0])) continue;
        const translated = payload[0]
          .filter((part): part is unknown[] => Array.isArray(part))
          .map((part) => typeof part[0] === 'string' ? part[0] : '')
          .join('')
          .trim();
        if (!translated || !PERSIAN_RE.test(translated) || translated.trim() === value.trim()) continue;
        if (translated.replace(/\s+/g, '').length < 2) continue;
        return applyTelevisionGlossary(value, translated);
      } catch {
        retryableFailure = true;
        // Try the alternate Google hostname before the bounded retry.
      }
    }
    if (!retryableFailure || attempt === 1) break;
    await new Promise((resolve) => setTimeout(resolve, 900));
  }
  return null;
}

export async function translateWithGoogleFromBrowser(value: string): Promise<string | null> {
  const chunks = splitForGoogle(String(value || '').trim());
  if (!chunks.length) return null;
  const translated: string[] = [];
  for (const paragraph of chunks) {
    const translatedParagraph: string[] = [];
    for (const chunk of paragraph) {
      const result = await translateGoogleChunkFromBrowser(chunk);
      if (!result) return null;
      translatedParagraph.push(result);
    }
    translated.push(translatedParagraph.join('\n\n'));
  }
  return translated.join('\n\n');
}

export async function translateWithGoogle(value: string): Promise<string | null> {
  const chunks = splitForGoogle(String(value || '').trim());
  if (!chunks.length) return null;
  const translated: string[] = [];
  for (const paragraph of chunks) {
    const translatedParagraph: string[] = [];
    for (const chunk of paragraph) {
      const result = await translateGoogleChunk(chunk);
      if (!result) return null;
      translatedParagraph.push(result);
    }
    translated.push(translatedParagraph.join(' '));
  }
  return translated.join('\n\n');
}
