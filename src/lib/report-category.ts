export function cleanReportCategory(value: unknown, fallback = ''): string {
  const cleaned = String(value ?? '')
    .split('|')
    .map((part) => part.replace(/^\s*[0-9۰-۹٠-٩]+[.．٫]\s*/u, '').trim())
    .filter(Boolean)
    .join(' | ');
  return cleaned || fallback;
}
