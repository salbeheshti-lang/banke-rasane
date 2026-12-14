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
      // Persian presence alone is not enough: reject echoes and implausibly
      // short responses so the contextual translator can recover the chunk.
      if (!translated || !PERSIAN_RE.test(translated) || translated === value) continue;
      if (value.length > 80 && translated.length < Math.min(45, value.length * 0.22)) continue;
      return fixZwnj(translated);
    } catch {
      // Try the next free Google GTX endpoint for this chunk.
    }
  }
  return null;
}

/**
 * Free Google GTX remains the first provider. Long descriptions are translated
 * paragraph-by-paragraph in bounded chunks, preserving source order and every
 * paragraph; a failed chunk rejects the whole Google result so a contextual
 * fallback can translate the complete description instead of silently omitting it.
 */
export async function translateWithGoogle(value: string): Promise<string | null> {
  // Preserve common television-description idioms that Google GTX translates
  // too literally (e.g. "gabfest" as "جشن"). The surrounding sentence still
  // goes through Google Translate; only these domain phrases are normalized.
  const glossary: Array<[RegExp, string]> = [
    [/\ba weekday gabfest\b/gi, 'یک برنامهٔ گفت‌وگومحور در روزهای کاری هفته'],
    [/\boffering a female perspective on the day['’]s headlines\b/gi, 'که تیترهای روز را از نگاه زنان بررسی می‌کند'],
    [/\bweekday gabfest\b/gi, 'برنامهٔ گفت‌وگومحور روزهای کاری هفته'],
    [/\bgabfest\b/gi, 'برنامهٔ گفت‌وگومحور'],
  ];
  let source = String(value || '').trim();
  const protectedTerms: Array<{ token: string; replacement: string }> = [];
  for (const [pattern, replacement] of glossary) {
    if (!pattern.test(source)) continue;
    pattern.lastIndex = 0;
    const token = 'ZXQKEEPTERM' + protectedTerms.length + 'ZXQ';
    source = source.replace(pattern, token);
    protectedTerms.push({ token, replacement });
  }
  const chunks = splitForGoogle(source);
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
  const result = translated.join('\n\n');
  return protectedTerms.reduce((text, item) => text.split(item.token).join(item.replacement), result);
}
