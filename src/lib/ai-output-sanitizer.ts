// Include supplementary CJK Extension B+ characters as well as the BMP ranges.
const CJK_TEXT = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u{20000}-\u{2FA1F}]/u;

export function containsCjkText(value: unknown): boolean {
  if (typeof value === 'string') return CJK_TEXT.test(value);
  if (Array.isArray(value)) return value.some(containsCjkText);
  if (value && typeof value === 'object') return Object.values(value as Record<string, unknown>).some(containsCjkText);
  return false;
}

export function stripCjkText<T>(value: T): T {
  if (typeof value === 'string') {
    return value
      .replace(/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u{20000}-\u{2FA1F}]/gu, '')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/ *\n */g, '\n')
      .trim() as T;
  }
  if (Array.isArray(value)) return value.map(stripCjkText) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, stripCjkText(item)])) as T;
  }
  return value;
}
