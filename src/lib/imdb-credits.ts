export function extractIMDbHostCredits(html: string): string[] {
  if (!html) return [];
  const names: string[] = [];
  const pattern = /<a\b[^>]*data-testid=["']title-cast-item__actor["'][^>]*>([\s\S]*?)<\/a>[\s\S]{0,2500}?<ul\b[^>]*data-testid=["']cast-item-characters-list["'][^>]*>([\s\S]*?)<\/ul>/gi;
  for (const match of html.matchAll(pattern)) {
    const name = String(match[1] || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&#x27;/gi, "'")
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const roles = String(match[2] || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&#x27;/gi, "'")
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (name && /\b(?:host|presenter)\b|مجری|ارائه.?دهنده/i.test(roles)) names.push(name);
  }
  return [...new Set(names)].slice(0, 20);
}
