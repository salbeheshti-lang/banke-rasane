export function extractWikidataEntityIds(values: unknown[]): string[] {
  const ids = values.flatMap((value) => {
    const text = String(value ?? '').trim();
    const match = text.match(/(?:^|\/)(?:entity|wiki)\/(Q\d+)$/i) || text.match(/^(Q\d+)$/i);
    return match ? [match[1].toUpperCase()] : [];
  });
  return [...new Set(ids)].slice(0, 5);
}

export function extractWikidataNetworkLabels(payload: unknown, ids: string[]): string[] {
  const entities = (payload as { entities?: Record<string, any> } | null)?.entities || {};
  const labels = ids.map((id) => {
    const entity = entities[id];
    return String(entity?.labels?.en?.value || entity?.labels?.fa?.value || '').trim();
  }).filter(Boolean);
  return [...new Set(labels)].slice(0, 5);
}
