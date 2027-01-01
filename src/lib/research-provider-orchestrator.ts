import { getCloudflareContext } from '@opennextjs/cloudflare';

type ResearchDatabase = { prepare: (sql: string) => any };
export type ResearchSearchItem = { title: string; url: string; snippet: string; provider: string; lane?: number; content?: string; staleCache?: boolean; cachedAt?: number };
export type ResearchSearchResult = {
  items: ResearchSearchItem[];
  provider: string;
  cached: boolean;
  fallbackUsed: boolean;
  quotaBlocked: string[];
  configuredProviders: string[];
  providerErrors: string[];
  pagesRequested?: number;
  pagesFetched?: number;
  resultWindow?: number;
  staleCache?: boolean;
};

const CACHE_TTL_SECONDS = 6 * 60 * 60;
const PROVIDER_LIMITS: Record<string, number> = { tavily: 30, tavily_decor: 40, tavily_decor_images: 30, firecrawl_decor: 30, firecrawl_decor_images: 30 };

function getResearchEnv(): Record<string, unknown> {
  let cloudflareEnv: Record<string, unknown> = {};
  try { cloudflareEnv = getCloudflareContext().env as Record<string, unknown>; } catch { /* local Node runtime */ }
  return { ...cloudflareEnv, ...process.env };
}

function readKey(env: Record<string, unknown>, names: string[]): string {
  for (const name of names) {
    const value = env[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

async function hashQuery(query: string): Promise<string> {
  const bytes = new TextEncoder().encode(query.toLocaleLowerCase().replace(/\s+/g, ' ').trim());
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function ensureResearchTables(db: ResearchDatabase): Promise<void> {
  await db.prepare(`CREATE TABLE IF NOT EXISTS research_provider_cache (
    cache_key TEXT PRIMARY KEY,
    response_json TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS research_provider_usage (
    provider TEXT NOT NULL,
    usage_day TEXT NOT NULL,
    request_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(provider, usage_day)
  )`).run();
}

async function recordProviderCall(db: ResearchDatabase, provider: string, now: number): Promise<void> {
  const day = new Date(now * 1000).toISOString().slice(0, 10);
  await db.prepare(`INSERT INTO research_provider_usage (provider, usage_day, request_count)
    VALUES (?, ?, 1)
    ON CONFLICT(provider, usage_day) DO UPDATE SET request_count = request_count + 1`)
    .bind(provider, day).run();
}

async function reserveDailyCall(db: ResearchDatabase, provider: string, now: number): Promise<boolean> {
  const day = new Date(now * 1000).toISOString().slice(0, 10);
  const limit = PROVIDER_LIMITS[provider] || 0;
  const row = await db.prepare(`INSERT INTO research_provider_usage (provider, usage_day, request_count)
    VALUES (?, ?, 1)
    ON CONFLICT(provider, usage_day) DO UPDATE SET request_count = request_count + 1
    WHERE request_count < ?
    RETURNING request_count`).bind(provider, day, limit).first();
  return !!row;
}

async function callTavily(apiKey: string, query: string, includeDomains: string[] = [], excludeDomains: string[] = [], options: { searchDepth?: 'basic' | 'advanced'; maxResults?: number; includeRawContent?: boolean } = {}): Promise<ResearchSearchItem[]> {
  const response = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ api_key: apiKey, query, topic: 'general', search_depth: options.searchDepth || 'basic', max_results: options.maxResults || 8, include_answer: false, include_raw_content: options.includeRawContent === true, ...(includeDomains.length ? { include_domains: includeDomains } : {}), ...(excludeDomains.length ? { exclude_domains: excludeDomains } : {}) }),
    signal: AbortSignal.timeout(9000),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('TAVILY_HTTP_' + response.status);
  const payload = await response.json() as any;
  return (Array.isArray(payload?.results) ? payload.results : []).flatMap((item: any) => {
    const url = String(item?.url || '').trim();
    const title = String(item?.title || '').trim();
    if (!url.toLowerCase().startsWith('https://') || !title) return [];
    return [{ title, url, snippet: String((options.includeRawContent ? item?.raw_content : '') || item?.content || '').slice(0, options.includeRawContent ? 6000 : 1800), provider: 'tavily' }];
  });
}

/**
 * General research uses Tavily only. Decor web discovery is handled by Bing
 * and specialist-source crawling in the fetch-show-info route.
 */

function isTavilyFallbackWorthy(code: string): boolean {
  if (code === 'TAVILY_DAILY_LIMIT' || code === 'TAVILY_NOT_CONFIGURED' || code === 'TAVILY_TIMEOUT' || code === 'TAVILY_REQUEST_FAILED') return true;
  const match = code.match(/TAVILY(?:_IMAGE)?_HTTP_(\d{3})/);
  if (!match) return false;
  const status = Number(match[1]);
  return status === 402 || status >= 500;
}

async function serperHttpFailure(response: Response, prefix: 'SERPER_HTTP_' | 'SERPER_IMAGE_HTTP_'): Promise<Error> {
  const detail = (await response.text().catch(() => '')).slice(0, 1200);
  const category = /invalid.{0,30}(?:api.?key|key)|(?:api.?key|key).{0,30}invalid|unauthori[sz]ed|authentication/i.test(detail)
    ? 'AUTH_REJECTED'
    : /credit|quota|billing|rate.?limit|limit exceeded/i.test(detail)
      ? 'QUOTA_OR_BILLING'
      : /ip address|blocked|forbidden|permission|access denied|account restricted/i.test(detail)
        ? 'ACCESS_RESTRICTED' : 'UNKNOWN';
  console.warn('[serper] provider rejected request', { status: response.status, category, responseLength: detail.length });
  return new Error(prefix + response.status + '_' + category);
}

async function callSerper(apiKey: string, query: string, page = 1): Promise<ResearchSearchItem[]> {
  const response = await fetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ q: query, num: 10, page: Math.max(1, Math.min(2, page)) }),
    signal: AbortSignal.timeout(10000), cache: 'no-store',
  });
  if (!response.ok) throw await serperHttpFailure(response, 'SERPER_HTTP_');
  const payload = await response.json() as any;
  if (payload?.error) throw new Error('SERPER_RESPONSE_ERROR');
  return (Array.isArray(payload?.organic) ? payload.organic : []).flatMap((item: any) => {
    const url = String(item?.link || '').trim();
    const title = String(item?.title || '').trim();
    if (!url.toLowerCase().startsWith('https://') || !title) return [];
    return [{ title, url, snippet: String(item?.snippet || '').slice(0, 1800), provider: 'serper' }];
  });
}

async function callSerperImages(apiKey: string, query: string, page = 1): Promise<DecorImageSearchItem[]> {
  const response = await fetch('https://google.serper.dev/images', {
    method: 'POST',
    headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ q: query, num: 10, page: Math.max(1, Math.min(2, page)) }),
    signal: AbortSignal.timeout(12000), cache: 'no-store',
  });
  if (!response.ok) throw await serperHttpFailure(response, 'SERPER_IMAGE_HTTP_');
  const payload = await response.json() as any;
  if (payload?.error) throw new Error('SERPER_IMAGE_RESPONSE_ERROR');
  return (Array.isArray(payload?.images) ? payload.images : []).flatMap((item: any) => {
    const url = String(item?.imageUrl || '').trim();
    if (!url.toLowerCase().startsWith('https://')) return [];
    const sourceUrl = String(item?.link || '').trim();
    return [{ url, sourceUrl: sourceUrl.toLowerCase().startsWith('https://') ? sourceUrl : '', description: String(item?.title || item?.source || '').slice(0, 1200), provider: 'serper-images' }];
  });
}

function normalizeCachedProgrammeName(value: string): string {
  return String(value || '').normalize('NFKC').toLocaleLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ').trim().replace(/^the\s+/, '');
}

/**
 * Reuse only historical NewscastStudio results belonging to the same
 * selected provider when a live result window omits the exact gallery. The
 * result is explicitly marked stale and remains manual-review-only; it is
 * never silently presented as a fresh search or auto-accepted.
 */
async function readCachedNewscastStudioItems(
  db: ResearchDatabase | undefined,
  programmeNames: string[],
  selectedProvider: 'firecrawl' | 'serper' | 'tavily' = 'firecrawl',
): Promise<ResearchSearchItem[]> {
  if (!db) return [];
  const identities = programmeNames.map(normalizeCachedProgrammeName).filter(value => value.length >= 4);
  if (!identities.length) return [];
  try {
    const result = await db.prepare(`SELECT response_json, expires_at, created_at
      FROM research_provider_cache
      WHERE instr(response_json, 'newscaststudio.com') > 0
      ORDER BY created_at DESC LIMIT 40`).all();
    const rows = Array.isArray(result?.results) ? result.results : [];
    const output: ResearchSearchItem[] = [];
    const seen = new Set<string>();
    const now = Math.floor(Date.now() / 1000);
    for (const row of rows) {
      let payload: any;
      try { payload = JSON.parse(String(row.response_json || '')); } catch { continue; }
      const items = Array.isArray(payload?.items) ? payload.items : [];
      for (const item of items) {
        if (String(item?.provider || '').toLowerCase() !== selectedProvider) continue;
        const url = String(item?.url || '').trim();
        let parsed: URL;
        try { parsed = new URL(url); } catch { continue; }
        if (parsed.protocol !== 'https:' || !/(^|\.)newscaststudio\.com$/i.test(parsed.hostname)) continue;
        const titleEvidence = normalizeCachedProgrammeName(String(item.title || ''));
        const evidence = normalizeCachedProgrammeName([
          item.title, item.snippet, item.content, url,
        ].map(value => String(value || '')).join(' '));
        const isGalleryPage = /^\/setstudio\//i.test(parsed.pathname);
        // A gallery must name the requested programme in its own title.
        // Mentioning the programme only as an inspiration/reference in another
        // show's gallery is not sufficient to import that show's photographs.
        if (isGalleryPage
          ? !identities.some(identity => titleEvidence.includes(identity))
          : !identities.some(identity => evidence.includes(identity))) continue;
        if (!/\bsetstudio\b|\bset\s+design\b|\bproduction\s+design\b|\bstudio\s+set\b/i.test(
          String(item.title || '') + ' ' + String(item.snippet || '').slice(0, 2500) + ' ' + url
        )) continue;
        const key = parsed.href.replace(/\/$/, '');
        if (seen.has(key)) continue;
        seen.add(key);
        output.push({
          title: String(item.title || 'NewscastStudio — نتیجهٔ ذخیره‌شده').slice(0, 300),
          url: parsed.href,
          snippet: String(item.snippet || item.content || '').slice(0, 12000),
          content: String(item.content || '').slice(0, 12000),
          provider: selectedProvider,
          staleCache: true,
          cachedAt: Number(row.created_at || 0),
        });
      }
    }
    return output.slice(0, 12);
  } catch (error) {
    console.warn('[decor-firecrawl] stale publisher cache unavailable', error instanceof Error ? error.message : 'unknown');
    return [];
  }
}

/**
 * Persist only images obtained by the direct NewscastStudio publisher lane.
 * This cache is intentionally separate from Firecrawl, Serper and Tavily.
 */
export async function storeNewscastStudioDirectGalleryImages(
  db: ResearchDatabase | undefined,
  programmeNames: string[],
  images: Array<{ url: string; sourceUrl?: string; description?: string; licenseStatus?: string; license?: string }>,
): Promise<void> {
  if (!db || !images.length) return;
  await ensureResearchTables(db);
  const now = Math.floor(Date.now() / 1000);
  const cleanImages = images.flatMap(image => {
    try {
      const url = new URL(String(image.url || ''));
      const sourceUrl = new URL(String(image.sourceUrl || ''));
      if (url.protocol !== 'https:' || !/(^|\\.)newscaststudio\\.com$/i.test(url.hostname) ||
          !/^\\/wp-content\\//i.test(url.pathname) ||
          sourceUrl.protocol !== 'https:' || !/(^|\\.)newscaststudio\\.com$/i.test(sourceUrl.hostname)) return [];
      return [{
        title: '',
        url: url.href,
        sourceUrl: sourceUrl.href,
        snippet: String(image.description || '').slice(0, 1200),
        description: String(image.description || '').slice(0, 1200),
        licenseStatus: image.licenseStatus || 'unknown',
        license: String(image.license || '').slice(0, 300),
        provider: 'newscaststudio-direct',
      }];
    } catch { return []; }
  }).filter((item, index, all) => all.findIndex(other => other.url === item.url) === index).slice(0, 8);
  if (!cleanImages.length) return;

  for (const programmeName of [...new Set(programmeNames.map(value => String(value || '').trim()).filter(Boolean))]) {
    const identity = normalizeCachedProgrammeName(programmeName);
    if (identity.length < 4) continue;
    const items = cleanImages.map(item => ({ ...item, title: programmeName }));
    const cacheKey = await hashQuery('newscaststudio-direct-gallery-v1::' + identity);
    await db.prepare('INSERT INTO research_provider_cache (cache_key, response_json, expires_at, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET response_json = excluded.response_json, expires_at = excluded.expires_at, created_at = excluded.created_at')
      .bind(cacheKey, JSON.stringify({ items, provider: 'newscaststudio-direct' }), now + 30 * 24 * 60 * 60, now).run();
  }
}

/**
 * Reuse only historical results captured by the direct NewscastStudio lane.
 * Firecrawl/Serper/Tavily cache entries are never used by this image engine.
 */
export async function searchStaleNewscastStudioGalleryImages(
  db: ResearchDatabase | undefined,
  programmeNames: string[],
): Promise<DecorImageSearchItem[]> {
  if (!db) return [];
  const now = Math.floor(Date.now() / 1000);
  const output: DecorImageSearchItem[] = [];
  const seen = new Set<string>();
  for (const programmeName of [...new Set(programmeNames.map(value => String(value || '').trim()).filter(Boolean))]) {
    const identity = normalizeCachedProgrammeName(programmeName);
    if (identity.length < 4) continue;
    try {
      const cacheKey = await hashQuery('newscaststudio-direct-gallery-v1::' + identity);
      const row = await db.prepare('SELECT response_json, created_at FROM research_provider_cache WHERE cache_key = ?')
        .bind(cacheKey).first() as { response_json?: string; created_at?: number } | null;
      if (!row?.response_json || now - Number(row.created_at || 0) > 30 * 24 * 60 * 60) continue;
      const payload = JSON.parse(String(row.response_json));
      for (const item of Array.isArray(payload?.items) ? payload.items : []) {
        if (String(item?.provider || '') !== 'newscaststudio-direct') continue;
        const titleEvidence = normalizeCachedProgrammeName(String(item.title || ''));
        if (!titleEvidence.includes(identity)) continue;
        const url = new URL(String(item.url || ''));
        const sourceUrl = new URL(String(item.sourceUrl || ''));
        if (url.protocol !== 'https:' || !/(^|\\.)newscaststudio\\.com$/i.test(url.hostname) ||
            !/^\\/wp-content\\//i.test(url.pathname) ||
            sourceUrl.protocol !== 'https:' || !/(^|\\.)newscaststudio\\.com$/i.test(sourceUrl.hostname) ||
            seen.has(url.href)) continue;
        seen.add(url.href);
        output.push({
          url: url.href,
          sourceUrl: sourceUrl.href,
          description: String(item.description || item.snippet || 'NewscastStudio — نتیجهٔ ذخیره‌شده از جست‌وجوی مستقیم؛ نیازمند بازبینی بصری'),
          provider: 'newscaststudio-direct-stale-cache',
          staleCache: true,
          cachedAt: Number(row.created_at || 0),
          licenseStatus: 'unknown',
        });
      }
    } catch (error) {
      console.warn('[newscaststudio-direct] stale gallery cache read failed', error instanceof Error ? error.name : 'UNKNOWN');
    }
  }
  return output.slice(0, 8);
}

async function callFirecrawlDecorText(query: string, apiKey = ''): Promise<ResearchSearchItem[]> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
  console.info('[decor-firecrawl] request_started', { queryLength: query.length, authenticated: !!apiKey, source: 'web' });
  const response = await fetch('https://api.firecrawl.dev/v2/search', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      query,
      limit: 12,
      sources: ['web'],
      excludeDomains: ['instagram.com', 'facebook.com', 'etsy.com', 'amazon.com', 'ebay.com', 'walmart.com', 'target.com', 'temu.com', 'aliexpress.com'],
      scrapeOptions: { formats: ['markdown'] },
    }),
    signal: AbortSignal.timeout(25000),
    cache: 'no-store',
  });
  console.info('[decor-firecrawl] response_received', { status: response.status, ok: response.ok });
  if (!response.ok) throw new Error('FIRECRAWL_HTTP_' + response.status);
  const payload = await response.json() as any;
  const data = payload?.data;
  const rows = Array.isArray(data?.web) ? data.web
    : Array.isArray(payload?.web) ? payload.web
      : Array.isArray(data) ? data : [];
  const items = rows.flatMap((item: any) => {
    const url = String(item?.url || '').trim();
    const title = String(item?.title || item?.metadata?.title || '').trim();
    if (!url.startsWith('https://') || !title) return [];
    const content = String(item?.markdown || item?.content || item?.rawContent || '').trim().slice(0, 12000);
    const description = String(item?.description || item?.snippet || item?.highlights?.map?.((part: any) => part?.text || part).join('\n') || '').trim();
    return [{
      title,
      url,
      snippet: (content || description).slice(0, 6500),
      content,
      provider: 'firecrawl',
    }];
  }).slice(0, 12);
  console.info('[decor-firecrawl] results_parsed', { count: items.length, withMarkdown: items.filter(item => !!item.content).length });
  return items;
}

async function callFirecrawlDecorImages(query: string, apiKey = ''): Promise<DecorImageSearchItem[]> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
  const response = await fetch('https://api.firecrawl.dev/v2/search', {
    method: 'POST',
    headers,
    body: JSON.stringify({ query, limit: 20, sources: ['images'] }),
    signal: AbortSignal.timeout(20000),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('FIRECRAWL_IMAGE_HTTP_' + response.status);
  const payload = await response.json() as any;
  const data = payload?.data;
  const rows = Array.isArray(data?.images) ? data.images
    : Array.isArray(payload?.images) ? payload.images : [];
  return rows.flatMap((item: any) => {
    const url = String(item?.imageUrl || item?.url || '').trim();
    if (!url.startsWith('https://')) return [];
    const sourceUrl = String(item?.url || item?.sourceUrl || item?.source_url || '').trim();
    return [{
      url,
      sourceUrl: sourceUrl.startsWith('https://') && sourceUrl !== url ? sourceUrl : '',
      description: String(item?.title || item?.description || '').slice(0, 1200),
      provider: 'firecrawl-images',
    }];
  }).slice(0, 20);
}

export async function searchResearchSources(db: ResearchDatabase, query: string): Promise<ResearchSearchResult> {
  const cleanQuery = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 420);
  if (!cleanQuery) return { items: [], provider: 'none', cached: false, fallbackUsed: false, quotaBlocked: [], configuredProviders: [], providerErrors: [] };
  await ensureResearchTables(db);
  const now = Math.floor(Date.now() / 1000);
  const cacheKey = await hashQuery('tavily-serper::' + cleanQuery);
  const cached = db ? await db.prepare('SELECT response_json, expires_at FROM research_provider_cache WHERE cache_key = ?').bind(cacheKey).first() as { response_json?: string; expires_at?: number } | null : null;
  if (cached?.response_json && Number(cached.expires_at || 0) > now) {
    try { const value = JSON.parse(cached.response_json) as ResearchSearchResult; return { ...value, cached: true, configuredProviders: Array.isArray(value.configuredProviders) ? value.configuredProviders : (value.provider === 'tavily' ? ['tavily'] : []), providerErrors: Array.isArray(value.providerErrors) ? value.providerErrors : [] }; }
    catch { /* discard malformed cache row */ }
  }
  const env = getResearchEnv();
  const tavilyKey = readKey(env, ['TAVILY_SEARCH_API_KEY']);
  const serperKey = readKey(env, ['SERPER_API_KEY']);
  const quotaBlocked: string[] = [];
  const providerErrors: string[] = [];
  let items: ResearchSearchItem[] = [];
  let provider = 'none';
  let fallbackUsed = false;
  let shouldFallback = !tavilyKey;
  if (!tavilyKey) providerErrors.push('TAVILY_NOT_CONFIGURED');
  else if (await reserveDailyCall(db, 'tavily', now)) {
    try {
      items = await callTavily(tavilyKey, cleanQuery);
      provider = items.length ? 'tavily' : 'none';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = message.match(/TAVILY_HTTP_\d+/)?.[0] || (error instanceof Error && error.name === 'TimeoutError' ? 'TAVILY_TIMEOUT' : 'TAVILY_REQUEST_FAILED');
      providerErrors.push(code);
      shouldFallback = isTavilyFallbackWorthy(code);
      console.warn('[research-search] Tavily unavailable', code);
    }
  } else {
    quotaBlocked.push('tavily');
    shouldFallback = true;
    providerErrors.push('TAVILY_DAILY_LIMIT');
  }
  if (shouldFallback && serperKey) {
    await recordProviderCall(db, 'serper', now);
    try {
      items = await callSerper(serperKey, cleanQuery);
      provider = items.length ? 'serper' : 'none';
      fallbackUsed = items.length > 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = message.match(/SERPER_HTTP_\d+(?:_[A-Z0-9_]+)?/)?.[0] || (error instanceof Error && error.name === 'TimeoutError' ? 'SERPER_TIMEOUT' : 'SERPER_REQUEST_FAILED');
      providerErrors.push(code);
      console.warn('[research-search] Serper fallback unavailable', code);
    }
  }
  const result: ResearchSearchResult = { items: items.slice(0, 12), provider, cached: false, fallbackUsed, quotaBlocked, configuredProviders: [...(tavilyKey ? ['tavily'] : []), ...(serperKey ? ['serper'] : [])], providerErrors };
  if (provider !== 'none' || items.length) {
    await db.prepare(`INSERT INTO research_provider_cache (cache_key, response_json, expires_at, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET response_json = excluded.response_json, expires_at = excluded.expires_at, created_at = excluded.created_at`).bind(cacheKey, JSON.stringify(result), now + CACHE_TTL_SECONDS, now).run();
  }
  return result;
}

/**
 * Decor-only Tavily search. It intentionally reads ONLY TAVILY_DECOR_API_KEY,
 * uses its own D1 cache namespace and daily counter, and never falls back to
 * the general programme-research key.
 */

export type TavilyUsageScope = {
  configured: boolean;
  ok: boolean;
  error?: 'TAVILY_AUTH_FAILED' | 'TAVILY_RATE_LIMITED' | 'TAVILY_USAGE_UNAVAILABLE';
  key?: { usage: number | null; limit: number | null; remaining: number | null };
  account?: { plan: string; usage: number | null; limit: number | null; remaining: number | null; paygoUsage: number | null; paygoLimit: number | null };
};

/**
 * Read-only Tavily usage endpoint. This endpoint reports the current billing
 * cycle without consuming search credits. Never returns or logs API keys.
 */
export async function getTavilyUsageSnapshot(db?: ResearchDatabase): Promise<{ general: TavilyUsageScope; decor: TavilyUsageScope; decorImages: TavilyUsageScope; keySources: { general: string; decor: string; decorImages: string }; serper: { configured: boolean; today: { general: number; images: number; decor: number; total: number }; lifetime: { general: number; images: number; decor: number; total: number }; dailyLimits: null }; localDaily: { general: { used: number; limit: number; remaining: number }; decor: { used: number; limit: number; remaining: number }; decorImages: { used: number; limit: number; remaining: number }; serper: { general: number; images: number; decor: number; total: number } }; checkedAt: string }> {
  const env = getResearchEnv();
  // Keep each configured Tavily key independently measurable: SEARCH for general text research,
  // DECOR for specialist décor text, and API_KEY (or its dedicated override) for images.
  const dedicatedSearchKey = readKey(env, ['TAVILY_SEARCH_API_KEY']);
  const legacyGeneralKey = readKey(env, ['TAVILY_API_KEY']);
  const generalKey = dedicatedSearchKey;
  const decorKey = readKey(env, ['TAVILY_DECOR_API_KEY']);
  const dedicatedDecorImageKey = readKey(env, ['TAVILY_DECOR_IMAGE_API_KEY']);
  const decorImageKey = legacyGeneralKey || dedicatedDecorImageKey;
  const serperConfigured = Boolean(readKey(env, ['SERPER_DECOR_API_KEY', 'SERPER_DECOR_IMAGE_API_KEY', 'SERPER_IMAGE_API_KEY', 'SERPER_API_KEY']));
  const readOne = async (apiKey: string): Promise<TavilyUsageScope> => {
    if (!apiKey) return { configured: false, ok: false };
    try {
      const response = await fetch('https://api.tavily.com/usage', {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' },
        signal: AbortSignal.timeout(9000),
        cache: 'no-store',
        redirect: 'error',
      });
      if (response.status === 401 || response.status === 403) return { configured: true, ok: false, error: 'TAVILY_AUTH_FAILED' };
      if (response.status === 429) return { configured: true, ok: false, error: 'TAVILY_RATE_LIMITED' };
      if (!response.ok) return { configured: true, ok: false, error: 'TAVILY_USAGE_UNAVAILABLE' };
      const payload = await response.json() as any;
      const keyUsage = Number.isFinite(Number(payload?.key?.usage)) ? Number(payload.key.usage) : null;
      const keyLimit = payload?.key?.limit == null ? null : Number.isFinite(Number(payload.key.limit)) ? Number(payload.key.limit) : null;
      const accountUsage = Number.isFinite(Number(payload?.account?.plan_usage)) ? Number(payload.account.plan_usage) : null;
      const accountLimit = payload?.account?.plan_limit == null ? null : Number.isFinite(Number(payload.account.plan_limit)) ? Number(payload.account.plan_limit) : null;
      const paygoUsage = payload?.account?.paygo_usage == null ? null : Number.isFinite(Number(payload.account.paygo_usage)) ? Number(payload.account.paygo_usage) : null;
      const paygoLimit = payload?.account?.paygo_limit == null ? null : Number.isFinite(Number(payload.account.paygo_limit)) ? Number(payload.account.paygo_limit) : null;
      if (keyUsage === null && accountUsage === null) return { configured: true, ok: false, error: 'TAVILY_USAGE_UNAVAILABLE' };
      return {
        configured: true, ok: true,
        key: { usage: keyUsage, limit: keyLimit, remaining: keyLimit === null || keyUsage === null ? null : Math.max(0, keyLimit - keyUsage) },
        account: {
          plan: String(payload?.account?.current_plan || 'نامشخص'),
          usage: accountUsage, limit: accountLimit,
          remaining: accountLimit === null || accountUsage === null ? null : Math.max(0, accountLimit - accountUsage),
          paygoUsage, paygoLimit,
        },
      };
    } catch {
      return { configured: true, ok: false, error: 'TAVILY_USAGE_UNAVAILABLE' };
    }
  };
  const [general, decor, decorImages] = await Promise.all([readOne(generalKey), readOne(decorKey), readOne(decorImageKey)]);
  let dailyGeneralUsed = 0;
  let dailyDecorUsed = 0;
  let dailyDecorImagesUsed = 0;
  let dailySerperUsed = 0;
  let dailySerperImagesUsed = 0;
  let dailySerperDecorUsed = 0;
  let lifetimeSerperDecorUsed = 0;
  let lifetimeSerperUsed = 0;
  let lifetimeSerperImagesUsed = 0;
  if (db) {
    try {
      await ensureResearchTables(db);
      const today = new Date().toISOString().slice(0, 10);
      const result = await db.prepare("SELECT provider, request_count FROM research_provider_usage WHERE usage_day = ? AND provider IN ('tavily', 'tavily_decor', 'tavily_decor_images', 'serper', 'serper_images', 'serper_decor')").bind(today).all() as { results?: Array<{ provider: string; request_count: number }> };
      for (const row of result.results || []) {
        if (row.provider === 'tavily') dailyGeneralUsed = Number(row.request_count || 0);
        if (row.provider === 'tavily_decor') dailyDecorUsed = Number(row.request_count || 0);
        if (row.provider === 'tavily_decor_images') dailyDecorImagesUsed = Number(row.request_count || 0);
        if (row.provider === 'serper') dailySerperUsed = Number(row.request_count || 0);
        if (row.provider === 'serper_images') dailySerperImagesUsed = Number(row.request_count || 0);
        if (row.provider === 'serper_decor') dailySerperDecorUsed = Number(row.request_count || 0);
      }
      const lifetime = await db.prepare("SELECT provider, COALESCE(SUM(request_count), 0) AS request_count FROM research_provider_usage WHERE provider IN ('serper', 'serper_images', 'serper_decor') GROUP BY provider").all() as { results?: Array<{ provider: string; request_count: number }> };
      for (const row of lifetime.results || []) {
        if (row.provider === 'serper') lifetimeSerperUsed = Number(row.request_count || 0);
        if (row.provider === 'serper_images') lifetimeSerperImagesUsed = Number(row.request_count || 0);
        if (row.provider === 'serper_decor') lifetimeSerperDecorUsed = Number(row.request_count || 0);
      }
    } catch { /* monthly provider usage remains available even if local daily stats cannot be read */ }
  }
  const generalLimit = PROVIDER_LIMITS.tavily;
  const decorLimit = PROVIDER_LIMITS.tavily_decor;
  return {
    general, decor, decorImages,
    keySources: {
      general: dedicatedSearchKey ? 'TAVILY_SEARCH_API_KEY' : 'not-configured',
      decor: decorKey ? 'TAVILY_DECOR_API_KEY' : 'not-configured',
      decorImages: legacyGeneralKey ? 'TAVILY_API_KEY' : dedicatedDecorImageKey ? 'TAVILY_DECOR_IMAGE_API_KEY' : 'not-configured',
    },
    localDaily: {
      general: { used: dailyGeneralUsed, limit: generalLimit, remaining: Math.max(0, generalLimit - dailyGeneralUsed) },
      decor: { used: dailyDecorUsed, limit: decorLimit, remaining: Math.max(0, decorLimit - dailyDecorUsed) },
      decorImages: { used: dailyDecorImagesUsed, limit: PROVIDER_LIMITS.tavily_decor_images, remaining: Math.max(0, PROVIDER_LIMITS.tavily_decor_images - dailyDecorImagesUsed) },
      serper: { general: dailySerperUsed, images: dailySerperImagesUsed, decor: dailySerperDecorUsed, total: dailySerperUsed + dailySerperImagesUsed + dailySerperDecorUsed },
    },
    serper: {
      configured: serperConfigured,
      today: { general: dailySerperUsed, images: dailySerperImagesUsed, decor: dailySerperDecorUsed, total: dailySerperUsed + dailySerperImagesUsed + dailySerperDecorUsed },
      lifetime: { general: lifetimeSerperUsed, images: lifetimeSerperImagesUsed, decor: lifetimeSerperDecorUsed, total: lifetimeSerperUsed + lifetimeSerperImagesUsed + lifetimeSerperDecorUsed },
      dailyLimits: null,
    },
    checkedAt: new Date().toISOString(),
  };
}

export type DecorImageSearchItem = { url: string; sourceUrl: string; description: string; provider: string; staleCache?: boolean; cachedAt?: number };

async function callTavilyDecorImages(apiKey: string, query: string): Promise<DecorImageSearchItem[]> {
  const response = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ api_key: apiKey, query, topic: 'general', search_depth: 'basic', max_results: 20, include_answer: false, include_raw_content: false, include_images: true, include_image_descriptions: true }),
    signal: AbortSignal.timeout(12000), cache: 'no-store',
  });
  if (!response.ok) throw new Error('TAVILY_IMAGE_HTTP_' + response.status);
  const payload = await response.json() as any;
  return (Array.isArray(payload?.images) ? payload.images : []).flatMap((item: any) => {
    const url = String(item?.url || '').trim();
    if (!url.toLowerCase().startsWith('https://')) return [];
    const rawSourceUrl = String(item?.source_url || item?.source || '').trim();
    let sourceUrl = '';
    try {
      const publisherUrl = new URL(rawSourceUrl);
      if (publisherUrl.protocol === 'https:' && publisherUrl.href !== url && !/\.(?:jpe?g|png|webp|gif|avif)(?:$|\?)/i.test(publisherUrl.pathname)) sourceUrl = publisherUrl.href;
    } catch { /* missing/invalid publisher URL: retain image metadata only */ }
    return [{ url, sourceUrl, description: String(item?.title || item?.source || '').slice(0, 1200), provider: 'tavily-images' }];
  });
}

/** Dedicated image-search keys and quota namespaces; never consumes the text-research key. */
/** Independent decor image provider. A selected provider never falls through to another provider. */
export async function searchDecorImagesWithTavily(
  db: ResearchDatabase | undefined,
  query: string,
  selectedProvider: 'serper' | 'tavily' | 'firecrawl' = 'tavily',
): Promise<{ items: DecorImageSearchItem[]; configured: boolean; cached: boolean; error?: string; provider?: string; providerErrors?: string[]; fallbackUsed?: boolean; pagesRequested?: number; pagesFetched?: number; resultWindow?: number }> {
  const clean = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 1000);
  if (!clean) return { items: [], configured: false, cached: false };
  if (db) await ensureResearchTables(db);
  const env = getResearchEnv();
  const now = Math.floor(Date.now() / 1000);
  const isTavily = selectedProvider === 'tavily';
  const isFirecrawl = selectedProvider === 'firecrawl';
  const apiKey = isTavily
    ? readKey(env, ['TAVILY_API_KEY', 'TAVILY_DECOR_IMAGE_API_KEY'])
    : isFirecrawl ? readKey(env, ['FIRECRAWL_API_KEY']) : readKey(env, ['SERPER_DECOR_IMAGE_API_KEY', 'SERPER_IMAGE_API_KEY', 'SERPER_API_KEY']);
  const usageKey = isTavily ? 'tavily_decor_images' : isFirecrawl ? 'firecrawl_decor_images' : 'serper_images';
  const cacheKey = await hashQuery('decor-images-' + selectedProvider + '-v5::' + clean);
  const cached = db
    ? await db.prepare('SELECT response_json, expires_at FROM research_provider_cache WHERE cache_key = ?').bind(cacheKey).first() as { response_json?: string; expires_at?: number } | null
    : null;
  if (cached?.response_json && Number(cached.expires_at || 0) > now) {
    try { return { ...(JSON.parse(cached.response_json) as any), cached: true }; }
    catch { /* refresh malformed provider-specific cache */ }
  }
  if (!apiKey && !isFirecrawl) {
    return {
      items: [], configured: false, cached: false,
      error: isTavily ? 'TAVILY_DECOR_IMAGE_NOT_CONFIGURED' : 'SERPER_NOT_CONFIGURED',
      provider: selectedProvider,
    };
  }
  if ((isTavily || isFirecrawl) && db && !(await reserveDailyCall(db, usageKey, now))) {
    return { items: [], configured: true, cached: false, error: isTavily ? 'TAVILY_DECOR_IMAGE_DAILY_LIMIT' : 'FIRECRAWL_IMAGE_DAILY_LIMIT', provider: selectedProvider + '-images' };
  }
  if (!isTavily && !isFirecrawl && db) await recordProviderCall(db, usageKey, now);
  try {
    let items: DecorImageSearchItem[] = [];
    let pagesFetched = 0;
    const providerErrors: string[] = [];
    if (isTavily) {
      // Tavily exposes a ranked result set rather than page-number pagination;
      // max_results=20 returns the first two conventional 10-result pages in one call.
      items = await callTavilyDecorImages(apiKey, clean);
      pagesFetched = items.length ? 1 : 0;
    } else if (isFirecrawl) {
      items = await callFirecrawlDecorImages(clean, apiKey);
      pagesFetched = items.length ? 1 : 0;
    } else {
      const pages = await Promise.allSettled([1, 2].map(page => callSerperImages(apiKey, clean, page)));
      for (const result of pages) {
        if (result.status === 'fulfilled') {
          pagesFetched += 1;
          items.push(...result.value);
        } else {
          const message = result.reason instanceof Error ? result.reason.message : String(result.reason || 'SERPER_IMAGE_REQUEST_FAILED');
          providerErrors.push(message.match(/SERPER_IMAGE_[A-Z0-9_]+/)?.[0] || 'SERPER_IMAGE_REQUEST_FAILED');
        }
      }
      items = [...new Map(items.map(item => [item.url, item])).values()];
      if (!items.length && providerErrors.length) {
        return {
          items: [], configured: true, cached: false,
          error: providerErrors[0], providerErrors, provider: 'serper-images',
          fallbackUsed: false, pagesRequested: 2, pagesFetched: 0, resultWindow: 20,
        };
      }
    }
    items = items.slice(0, 20);
    const result = {
      items,
      configured: true,
      cached: false,
      provider: isTavily ? 'tavily-images' : isFirecrawl ? 'firecrawl-images' : 'serper-images',
      fallbackUsed: false,
      pagesRequested: isFirecrawl || isTavily ? 1 : 2,
      pagesFetched,
      resultWindow: 20,
      ...(providerErrors.length ? { providerErrors, error: providerErrors[0] } : {}),
    };
    if (db) {
      await db.prepare('INSERT INTO research_provider_cache (cache_key, response_json, expires_at, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET response_json = excluded.response_json, expires_at = excluded.expires_at, created_at = excluded.created_at')
        .bind(cacheKey, JSON.stringify(result), now + CACHE_TTL_SECONDS, now).run();
    }
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = isTavily
      ? message.match(/TAVILY_IMAGE_HTTP_\d+/)?.[0] || (error instanceof Error && error.name === 'TimeoutError' ? 'TAVILY_IMAGE_TIMEOUT' : 'TAVILY_IMAGE_REQUEST_FAILED')
      : isFirecrawl
        ? message.match(/FIRECRAWL_IMAGE_HTTP_\d+/)?.[0] || (error instanceof Error && error.name === 'TimeoutError' ? 'FIRECRAWL_IMAGE_TIMEOUT' : 'FIRECRAWL_IMAGE_REQUEST_FAILED')
        : message.match(/SERPER_IMAGE_HTTP_\d+(?:_[A-Z0-9_]+)?/)?.[0] || (error instanceof Error && error.name === 'TimeoutError' ? 'SERPER_IMAGE_TIMEOUT' : 'SERPER_IMAGE_REQUEST_FAILED');
    console.warn('[decor-images] selected provider unavailable', selectedProvider, code);
    return { items: [], configured: true, cached: false, error: code, provider: selectedProvider + '-images', fallbackUsed: false };
  }
}

const BLOCKED_DECOR_TEXT_SOURCE_HOSTS = new Set([
  'instagram.com', 'facebook.com', 'fb.com', 'fb.watch', 'tiktok.com',
  'x.com', 'twitter.com', 'threads.net', 'pinterest.com',
]);

function isAllowedDecorTextSource(url: string): boolean {
  // Text research uses publisher, broadcaster and specialist-design evidence.
  // Instagram/Facebook remain available only in the separate image-discovery path.
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const isSocialNetwork = [...BLOCKED_DECOR_TEXT_SOURCE_HOSTS].some(host =>
      hostname === host || hostname.endsWith('.' + host));
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !isSocialNetwork;
  } catch { return false; }
}
async function callTavilyDecorText(apiKey: string, query: string): Promise<ResearchSearchItem[]> {
  // Text research must use publisher/editorial sources; social networks remain image-only.
  return callTavily(apiKey, query, [], ['instagram.com', 'facebook.com'], { searchDepth: 'advanced', maxResults: 20, includeRawContent: true });
}

const PUBLIC_SEARXNG_DIRECTORY_URL = 'https://searx.space/data/instances.json';

async function discoverPublicSearxngInstances(): Promise<string[]> {
  const response = await fetch(PUBLIC_SEARXNG_DIRECTORY_URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(6000),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('SEARXNG_DIRECTORY_HTTP_' + response.status);
  const payload = await response.json() as any;
  const entries = payload?.instances && typeof payload.instances === 'object'
    ? Object.entries(payload.instances) as Array<[string, any]>
    : [];
  return entries.flatMap(([rawUrl, metadata]) => {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return [];
      const status = Number(metadata?.http?.status_code ?? metadata?.http?.status ?? 0);
      if (status && status !== 200) return [];
      if (String(metadata?.network_type || '').toLowerCase() === 'tor') return [];
      return [{
        url: parsed.origin,
        success: Number(metadata?.timing?.search?.success_percentage ?? 0),
        responseTime: Number(metadata?.timing?.search?.all ?? metadata?.timing?.search?.initial ?? 99999),
      }];
    } catch { return []; }
  }).sort((a, b) => (b.success - a.success) || (a.responseTime - b.responseTime))
    .map(item => item.url)
    .filter((url, index, all) => all.indexOf(url) === index)
    .slice(0, 4);
}

async function callPublicSearxng(instance: string, query: string, page = 1): Promise<ResearchSearchItem[]> {
  const url = new URL('/search', instance);
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'json');
  url.searchParams.set('language', 'en');
  url.searchParams.set('safesearch', '0');
  url.searchParams.set('pageno', String(Math.max(1, Math.min(2, page))));
  const response = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'BankResaneh/2.0 (public research fallback)' },
    signal: AbortSignal.timeout(9000),
    cache: 'no-store',
    redirect: 'error',
  });
  if (!response.ok) throw new Error('SEARXNG_HTTP_' + response.status);
  const payload = await response.json() as any;
  return (Array.isArray(payload?.results) ? payload.results : []).flatMap((item: any) => {
    const resultUrl = String(item?.url || '').trim();
    const title = String(item?.title || '').trim();
    if (!title || !resultUrl.toLowerCase().startsWith('https://') || !isAllowedDecorTextSource(resultUrl)) return [];
    return [{ title, url: resultUrl, snippet: String(item?.content || item?.snippet || '').slice(0, 4500), provider: 'searxng-public' }];
  }).slice(0, 8);
}


function decodeSearchText(value: string): string {
  return String(value || '').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

async function callBingRssDecor(query: string, lane: number): Promise<ResearchSearchItem[]> {
  const endpoint = 'https://www.bing.com/search?format=rss&count=8&q=' + encodeURIComponent(query);
  const response = await fetch(endpoint, { headers: { Accept: 'application/rss+xml, application/xml, text/xml', 'User-Agent': 'Mozilla/5.0 (compatible; BankResaneh/2.0)' }, signal: AbortSignal.timeout(6500), cache: 'no-store' });
  if (!response.ok) throw new Error('BING_RSS_HTTP_' + response.status);
  const xml = (await response.text()).slice(0, 180000);
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].slice(0, 8).flatMap((match) => {
    const field = (name: string) => {
      const raw = match[1].match(new RegExp('<' + name + '>([\\s\\S]*?)</' + name + '>', 'i'))?.[1] || '';
      return decodeSearchText(raw.replace(/^<!\[CDATA\[|\]\]>$/g, ''));
    };
    const title = field('title'), url = field('link'), snippet = field('description');
    try { const parsed = new URL(url); if (parsed.protocol !== 'https:' || !isAllowedDecorTextSource(parsed.href)) return []; return [{ title, url: parsed.href, snippet: snippet.slice(0, 4500), provider: 'bing-rss', lane }]; } catch { return []; }
  });
}

async function callDuckDuckGoDecorText(query: string, lane: number): Promise<ResearchSearchItem[]> {
  const endpoint = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query);
  const response = await fetch(endpoint, { headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': 'Mozilla/5.0 (compatible; BankResaneh/2.0)' }, signal: AbortSignal.timeout(6500), cache: 'no-store' });
  if (!response.ok) throw new Error('DUCKDUCKGO_HTTP_' + response.status);
  const html = (await response.text()).slice(0, 700000);
  return [...html.matchAll(/<a\b([^>]*)class=["'][^"']*\bresult__a\b[^"']*["']([^>]*)>([\s\S]*?)<\/a>/gi)].slice(0, 8).flatMap((match) => {
    const tag = '<a ' + match[1] + ' ' + match[2] + '>';
    const raw = tag.match(/\bhref=["']([^"']+)["']/i)?.[1] || '';
    try {
      const parsed = new URL(decodeSearchText(raw), 'https://html.duckduckgo.com');
      const target = parsed.searchParams.get('uddg') || parsed.href;
      const url = new URL(target);
      if (url.protocol !== 'https:' || !isAllowedDecorTextSource(url.href)) return [];
      const title = decodeSearchText(match[3]);
      return title ? [{ title, url: url.href, snippet: '', provider: 'duckduckgo-html', lane }] : [];
    } catch { return []; }
  });
}

async function callGoogleNewsDecorRss(query: string, lane: number): Promise<ResearchSearchItem[]> {
  const endpoint = 'https://news.google.com/rss/search?q=' + encodeURIComponent(query) + '&hl=en-US&gl=US&ceid=US:en';
  const response = await fetch(endpoint, { headers: { Accept: 'application/rss+xml, application/xml, text/xml', 'User-Agent': 'Mozilla/5.0 (compatible; BankResaneh/2.0)' }, signal: AbortSignal.timeout(6500), cache: 'no-store' });
  if (!response.ok) throw new Error('GOOGLE_NEWS_RSS_HTTP_' + response.status);
  const xml = (await response.text()).slice(0, 160000);
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].slice(0, 8).flatMap((match) => {
    const field = (name: string) => decodeSearchText(match[1].match(new RegExp('<' + name + '>([\\s\\S]*?)</' + name + '>', 'i'))?.[1] || '');
    const title = field('title'), rawUrl = field('link');
    try { const url = new URL(rawUrl); if (url.protocol !== 'https:' || !isAllowedDecorTextSource(url.href)) return []; return [{ title, url: url.href, snippet: field('description').slice(0, 4500), provider: 'google-news-rss', lane }]; } catch { return []; }
  });
}

/** Free/no-key web discovery used when paid decor search is disabled or validated paid results are missing. */
export async function searchPublicDecorFallbackSources(db: ResearchDatabase, queries: string[]): Promise<ResearchSearchItem[]> {
  const cleanQueries = queries.map(value => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 1000)).filter(Boolean).slice(0, 6);
  if (!cleanQueries.length) return [];
  await ensureResearchTables(db);
  const now = Math.floor(Date.now() / 1000);
  const cacheKey = await hashQuery('decor-free-public-search-v4-text-social-excluded::' + cleanQueries.join(' || '));
  const cached = await db.prepare('SELECT response_json, expires_at FROM research_provider_cache WHERE cache_key = ?')
    .bind(cacheKey).first() as { response_json?: string; expires_at?: number } | null;
  if (cached?.response_json && Number(cached.expires_at || 0) > now) {
    try {
      const value = JSON.parse(cached.response_json) as { items?: ResearchSearchItem[] };
      return (Array.isArray(value.items) ? value.items : []).filter(item => isAllowedDecorTextSource(String(item.url || '')));
    } catch { /* discard malformed free-search cache */ }
  }
  const output = await Promise.all(cleanQueries.map(async (query, lane) => {
    const jobs = await Promise.allSettled([
      callBingRssDecor(query, lane),
      callDuckDuckGoDecorText(query, lane),
      ...(lane === 0 ? [callGoogleNewsDecorRss(query, lane)] : []),
    ]);
    const laneItems: ResearchSearchItem[] = [];
    for (const job of jobs) if (job.status === 'fulfilled') laneItems.push(...job.value);
    return [...new Map(laneItems.map(item => [item.url, item])).values()].slice(0, 8);
  }));
  const items = [...new Map(output.flat().map(item => [item.url, item])).values()].slice(0, 48);
  if (items.length) {
    await db.prepare('INSERT INTO research_provider_cache (cache_key, response_json, expires_at, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET response_json = excluded.response_json, expires_at = excluded.expires_at, created_at = excluded.created_at')
      .bind(cacheKey, JSON.stringify({ items }), now + CACHE_TTL_SECONDS, now).run();
  }
  return items;
}

export async function searchSearxngDecorFallbackSources(db: ResearchDatabase, queries: string[]): Promise<ResearchSearchItem[]> {
  const cleanQueries = queries.map(value => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 1000)).filter(Boolean).slice(0, 6);
  if (!cleanQueries.length) return [];
  await ensureResearchTables(db);
  const now = Math.floor(Date.now() / 1000);
  const cacheKey = await hashQuery('decor-searxng-public-fallback-v2-paged::' + cleanQueries.join(' || '));
  const cached = await db.prepare('SELECT response_json, expires_at FROM research_provider_cache WHERE cache_key = ?')
    .bind(cacheKey).first() as { response_json?: string; expires_at?: number } | null;
  if (cached?.response_json && Number(cached.expires_at || 0) > now) {
    try {
      const value = JSON.parse(cached.response_json) as { items?: ResearchSearchItem[] };
      return (Array.isArray(value.items) ? value.items : []).filter(item => isAllowedDecorTextSource(String(item.url || '')));
    } catch { /* discard malformed SearXNG cache */ }
  }
  const instances = await discoverPublicSearxngInstances();
  const output = await Promise.all(cleanQueries.map(async (query, lane) => {
    for (let attempt = 0; attempt < Math.min(2, instances.length); attempt += 1) {
      const instance = instances[(lane + attempt) % instances.length];
      await recordProviderCall(db, 'searxng_public_decor', now);
      try {
        const firstPage = await callPublicSearxng(instance, query, 1);
        let found = [...firstPage];
        // SearXNG supports pageno pagination. Read at most one additional page
        // and only when the first page is full; retries remain capped at two instances.
        if (firstPage.length >= 8) {
          try {
            await recordProviderCall(db, 'searxng_public_decor', now);
            const secondPage = await callPublicSearxng(instance, query, 2);
            const seen = new Set(found.map(item => item.url));
            found.push(...secondPage.filter(item => !seen.has(item.url)));
          } catch { /* keep page-one results if page two is unavailable */ }
        }
        const candidates = found.slice(0, 4).map(item => ({ ...item, lane }));
        if (candidates.length) return candidates;
      } catch { /* try one more independent public instance */ }
    }
    return [];
  }));
  const items = [...new Map(output.flat().map(item => [item.url, item])).values()].slice(0, 24);
  if (items.length) {
    await db.prepare('INSERT INTO research_provider_cache (cache_key, response_json, expires_at, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET response_json = excluded.response_json, expires_at = excluded.expires_at, created_at = excluded.created_at')
      .bind(cacheKey, JSON.stringify({ items }), now + CACHE_TTL_SECONDS, now).run();
  }
  return items;
}

export async function searchDecorResearchSources(
  db: ResearchDatabase,
  generalQuery: string | string[],
  selectedProvider: 'serper' | 'tavily' | 'firecrawl' = 'tavily',
): Promise<ResearchSearchResult> {
  // The six lanes are preserved, but the selected provider is the only one called.
  const queries = [...new Set((Array.isArray(generalQuery) ? generalQuery : [generalQuery]).map((value) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 1000)).filter(Boolean))].slice(0, 3);
  const cleanGeneral = queries.join(' || ');
  if (!cleanGeneral) {
    return { items: [], provider: 'none', cached: false, fallbackUsed: false, quotaBlocked: [], configuredProviders: [], providerErrors: [] };
  }
  await ensureResearchTables(db);
  const now = Math.floor(Date.now() / 1000);
  const env = getResearchEnv();
  const cacheVersion = 'v13';
  const cacheKey = await hashQuery('decor-text-exact-two-pages-' + cacheVersion + '-' + selectedProvider + '::' + cleanGeneral);
  const cached = await db.prepare('SELECT response_json, expires_at FROM research_provider_cache WHERE cache_key = ?')
    .bind(cacheKey).first() as { response_json?: string; expires_at?: number } | null;
  if (cached?.response_json && Number(cached.expires_at || 0) > now) {
    try {
      const value = JSON.parse(cached.response_json) as ResearchSearchResult;
      return { ...value, items: (Array.isArray(value.items) ? value.items : []).filter((item: any) => isAllowedDecorTextSource(String(item.url || ''))), cached: true };
    } catch { /* discard malformed provider-specific cache */ }
  }

  if (selectedProvider === 'firecrawl') {
    const apiKey = readKey(env, ['FIRECRAWL_API_KEY']);
    const quotaBlocked: string[] = [];
    const providerErrors: string[] = [];
    const allowedQueries: Array<{ query: string; index: number }> = [];
    if (!apiKey) {
      providerErrors.push('FIRECRAWL_NOT_CONFIGURED');
    } else {
      for (let index = 0; index < queries.length; index += 1) {
        if (await reserveDailyCall(db, 'firecrawl_decor', now)) {
          allowedQueries.push({ query: queries[index], index });
        } else {
          quotaBlocked.push('firecrawl_decor_query_' + String(index + 1));
        }
      }
    }
    const items: ResearchSearchItem[] = [];
    let pagesFetched = 0;
    const jobs = await Promise.allSettled(allowedQueries.map(({ query }) => callFirecrawlDecorText(query, apiKey)));
    for (let jobIndex = 0; jobIndex < jobs.length; jobIndex += 1) {
      const outcome = jobs[jobIndex];
      if (outcome.status === 'rejected') {
        const error = outcome.reason;
        const message = error instanceof Error ? error.message : String(error);
        providerErrors.push(message.match(/FIRECRAWL_HTTP_\d+/)?.[0] || (error instanceof Error && error.name === 'TimeoutError' ? 'FIRECRAWL_TIMEOUT' : 'FIRECRAWL_REQUEST_FAILED'));
        continue;
      }
      pagesFetched += 1;
      for (const item of outcome.value) {
        if (isAllowedDecorTextSource(item.url) && !items.some(existing => existing.url === item.url)) {
          items.push({ ...item, lane: allowedQueries[jobIndex].index });
        }
      }
    }
    const programmeTitle = queries[0]?.match(/^"([^"]+)"/)?.[1] || queries[0] || '';
    const staleItems = !items.length && providerErrors.some(error => /FIRECRAWL_HTTP_402|FIRECRAWL_NOT_CONFIGURED/.test(error))
      ? await readCachedNewscastStudioItems(db, [programmeTitle], 'firecrawl')
      : [];
    const staleCache = staleItems.length > 0;
    const result: ResearchSearchResult = {
      items: (items.length ? items : staleItems).slice(0, 24),
      provider: staleCache ? 'firecrawl-stale-cache' : 'firecrawl-decor',
      cached: staleCache, staleCache, fallbackUsed: false,
      quotaBlocked, configuredProviders: apiKey ? ['firecrawl-api-key'] : [],
      providerErrors, pagesRequested: allowedQueries.length, pagesFetched, resultWindow: 24,
    };
    // Never refresh the normal provider cache with stale content. The explicit
    // staleCache flag and original extraction timestamp must remain visible.
    if (db && !staleCache) await db.prepare('INSERT INTO research_provider_cache (cache_key, response_json, expires_at, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET response_json = excluded.response_json, expires_at = excluded.expires_at, created_at = excluded.created_at')
      .bind(cacheKey, JSON.stringify(result), now + CACHE_TTL_SECONDS, now).run();
    return result;
  }

  const isSerper = selectedProvider === 'serper';
  const serperKey = isSerper ? readKey(env, ['SERPER_DECOR_API_KEY', 'SERPER_API_KEY']) : '';
  const tavilyKey = !isSerper ? readKey(env, ['TAVILY_DECOR_API_KEY']) : '';
  const configuredProviders = [serperKey ? 'serper-decor-web' : '', tavilyKey ? 'tavily-decor' : ''].filter(Boolean);
  const quotaBlocked: string[] = [];
  const providerErrors: string[] = [];
  const items: ResearchSearchItem[] = [];
  let pagesFetched = 0;

  if (isSerper) {
    if (!serperKey) providerErrors.push('SERPER_NOT_CONFIGURED');
    else {
      const jobs = await Promise.allSettled(queries.flatMap((query, queryIndex) => [1, 2].map(async page => {
        await recordProviderCall(db, 'serper_decor', now);
        return { queryIndex, page, items: await callSerper(serperKey, query + ' -site:instagram.com -site:facebook.com', page) };
      })));
      for (let index = 0; index < jobs.length; index += 1) {
        const outcome = jobs[index];
        if (outcome.status === 'rejected') {
          const error = outcome.reason;
          const message = error instanceof Error ? error.message : String(error);
          providerErrors.push(message.match(/SERPER_HTTP_\d+(?:_[A-Z0-9_]+)?/)?.[0] || (error instanceof Error && error.name === 'TimeoutError' ? 'SERPER_TIMEOUT' : 'SERPER_REQUEST_FAILED'));
          continue;
        }
        pagesFetched += 1;
        for (const item of outcome.value.items.slice(0, 12)) {
          if (isAllowedDecorTextSource(item.url) && !items.some(existing => existing.url === item.url)) items.push({ ...item, lane: outcome.value.queryIndex });
        }
      }
    }
  } else {
    if (!tavilyKey) providerErrors.push('TAVILY_DECOR_NOT_CONFIGURED');
    else {
      const jobs: Array<{ index: number; promise: Promise<ResearchSearchItem[]> }> = [];
      for (let index = 0; index < queries.length; index += 1) {
        const reserved = await reserveDailyCall(db, 'tavily_decor', now);
        if (reserved) jobs.push({ index, promise: callTavilyDecorText(tavilyKey, queries[index]) });
        else quotaBlocked.push('tavily_decor_query_' + String(index + 1));
      }
      const settled = await Promise.allSettled(jobs.map(job => job.promise));
      for (let jobIndex = 0; jobIndex < settled.length; jobIndex += 1) {
        const outcome = settled[jobIndex];
        const laneIndex = jobs[jobIndex].index;
        if (outcome.status === 'rejected') {
          const error = outcome.reason;
          const message = error instanceof Error ? error.message : String(error);
          providerErrors.push(message.match(/TAVILY_HTTP_\d+/)?.[0] || (error instanceof Error && error.name === 'TimeoutError' ? 'TAVILY_TIMEOUT' : 'TAVILY_REQUEST_FAILED'));
          continue;
        }
        if (outcome.value.length) pagesFetched = Math.max(pagesFetched, 1);
        for (const item of outcome.value.slice(0, 20)) {
          if (isAllowedDecorTextSource(item.url) && !items.some(existing => existing.url === item.url)) items.push({ ...item, lane: laneIndex });
        }
      }
    }
  }

  const programmeTitle = queries[0]?.match(/^"([^"]+)"/)?.[1] || queries[0] || '';
  const normalizedProgramme = normalizeCachedProgrammeName(programmeTitle);
  const hasLiveNewscastStudioGallery = items.some(item => {
    try {
      const url = new URL(item.url);
      const titleEvidence = normalizeCachedProgrammeName(item.title);
      return /(^|\.)newscaststudio\.com$/i.test(url.hostname) &&
        /^\/setstudio\//i.test(url.pathname) &&
        normalizedProgramme.length >= 4 && titleEvidence.includes(normalizedProgramme);
    } catch { return false; }
  });
  // Reuse only same-provider historical results when the live result window
  // no longer contains the exact NewscastStudio programme gallery.
  const stalePublisherItems = hasLiveNewscastStudioGallery
    ? []
    : await readCachedNewscastStudioItems(db, [programmeTitle], selectedProvider);
  const uniqueStaleItems = stalePublisherItems.filter(item =>
    !items.some(current => current.url.replace(/\/$/, '') === item.url.replace(/\/$/, ''))
  );
  const combinedItems = [...uniqueStaleItems, ...items].slice(0, 24);
  const result: ResearchSearchResult = {
    items: combinedItems,
    provider: uniqueStaleItems.length && !items.length
      ? selectedProvider + '-decor-stale-cache'
      : isSerper ? 'serper-decor' : 'tavily-decor',
    cached: false,
    staleCache: uniqueStaleItems.length > 0,
    fallbackUsed: false,
    quotaBlocked,
    configuredProviders,
    providerErrors,
    pagesRequested: 2,
    pagesFetched,
    resultWindow: 20,
  };
  if (!result.staleCache) {
    await db.prepare('INSERT INTO research_provider_cache (cache_key, response_json, expires_at, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET response_json = excluded.response_json, expires_at = excluded.expires_at, created_at = excluded.created_at')
      .bind(cacheKey, JSON.stringify(result), now + CACHE_TTL_SECONDS, now).run();
  }
  return result;
}
