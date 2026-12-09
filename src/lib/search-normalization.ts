/**
 * Canonical text normalization for archive search.
 * Keeps search forgiving across Persian/Arabic spelling variants, ZWNJ,
 * diacritics, whitespace and Persian/Arabic numerals without changing stored data.
 */
export function normalizeArchiveSearchText(value: string): string {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[يى]/g, 'ی')
    .replace(/[ك]/g, 'ک')
    .replace(/[ة]/g, 'ه')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/[\u200c\u200e\u200f\u202a-\u202e]/g, '')
    .replace(/[۰-۹٠-٩]/g, digit => {
      const code = digit.charCodeAt(0);
      return String(code >= 0x06f0 && code <= 0x06f9 ? code - 0x06f0 : code - 0x0660);
    })
    .replace(/\s+/g, ' ')
    .toLocaleLowerCase('fa')
    .trim();
}
