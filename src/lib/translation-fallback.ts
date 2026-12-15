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
  if (/\\bgabfest\\b/i.test(source)) {
    // Google GTX sometimes renders the TV term "gabfest" literally as "جشن".
    result = result.replace(/جشن(?:‌|\\s)+روز(?:‌|\\s)+هفته/g, 'برنامهٔ گفت‌وگومحور روزانه');
    result = result.replace(/جشن(?:‌|\\s)+گفت(?:‌|\\s)*وگو(?:ی)?/g, 'برنامهٔ گفت‌وگومحور');
    if (!/برنامهٔ?\\s+گفت‌?وگومحور/.test(result) && /جشن/.test(result)) {
      result = result.replace(/جشن[^،؛.!؟]*/g, 'برنامهٔ گفت‌وگومحور روزانه');
    }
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
      // Try the next free Google GTX endpoint for this chunk.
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
