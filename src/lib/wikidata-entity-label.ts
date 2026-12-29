export async function resolveWikidataEntityLabel(
  value: string,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const raw = String(value || '').trim();
  const match = raw.match(/(?:^|\/)(Q\d+)$/i);
  if (!match) return raw;
  const id = match[1].toUpperCase();
  try {
    const response = await fetcher('https://www.wikidata.org/wiki/Special:EntityData/' + id + '.json', {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) return '';
    const payload = await response.json() as { entities?: Record<string, { labels?: Record<string, { value?: string }> }> };
    const labels = payload?.entities?.[id]?.labels || {};
    const label = labels.en?.value || labels.fa?.value || labels.mul?.value ||
      Object.values(labels).map((entry) => entry?.value || '').find(Boolean) || '';
    return String(label).trim();
  } catch {
    return '';
  }
}
