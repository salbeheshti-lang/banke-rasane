import { getCloudflareContext } from '@opennextjs/cloudflare';

type ResearchDatabase = { prepare: (sql: string) => any };
export type ResearchSearchItem = { title: string; url: string; snippet: string; provider: string };
export type ResearchSearchResult = {
  items: ResearchSearchItem[];
  provider: string;
  cached: boolean;
  fallbackUsed: boolean;
  quotaBlocked: string[];
  configuredProviders: string[];
  providerErrors: string[];
};

const CACHE_TTL_SECONDS = 6 * 60 * 60;
const PROVIDER_LIMITS: Record<string, number> = { tavily: 30, tavily_decor: 40, tavily_decor_images: 30, serper: 40, decor_image_sources: 40 };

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

async function callTavily(apiKey: string, query: string, includeDomains: string[] = []): Promise<ResearchSearchItem[]> {
  const response = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ api_key: apiKey, query, topic: 'general', search_depth: 'basic', max_results: 8, include_answer: false, include_raw_content: false, ...(includeDomains.length ? { include_domains: includeDomains } : {}) }),
    signal: AbortSignal.timeout(9000),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('TAVILY_HTTP_' + response.status);
  const payload = await response.json() as any;
  return (Array.isArray(payload?.results) ? payload.results : []).flatMap((item: any) => {
    const url = String(item?.url || '').trim();
    const title = String(item?.title || '').trim();
    if (!/^https:\/\//i.test(url) || !title) return [];
    return [{ title, url, snippet: String(item?.content || '').slice(0, 1800), provider: 'tavily' }];
  });
}

async function callSerper(apiKey: string, query: string): Promise<ResearchSearchItem[]> {
  const response = await fetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: query, num: 8, gl: 'us', hl: 'en' }),
    signal: AbortSignal.timeout(9000),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('SERPER_HTTP_' + response.status);
  const payload = await response.json() as any;
  return (Array.isArray(payload?.organic) ? payload.organic : []).flatMap((item: any) => {
    const url = String(item?.link || '').trim();
    const title = String(item?.title || '').trim();
    if (!/^https:\/\//i.test(url) || !title) return [];
    return [{ title, url, snippet: String(item?.snippet || '').slice(0, 1800), provider: 'serper' }];
  });
}

/**
 * One paid search call per lookup by default: Tavily is primary; Serper is only
 * attempted when Tavily fails or returns too few usable results. D1 cache and
 * atomic daily counters are shared across Worker isolates and app instances.
 */
export async function searchResearchSources(db: ResearchDatabase, query: string): Promise<ResearchSearchResult> {
  const cleanQuery = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 420);
  if (!cleanQuery) return { items: [], provider: 'none', cached: false, fallbackUsed: false, quotaBlocked: [], configuredProviders: [], providerErrors: [] };
  await ensureResearchTables(db);
  const now = Math.floor(Date.now() / 1000);
  const cacheKey = await hashQuery(cleanQuery);
  const cached = await db.prepare('SELECT response_json, expires_at FROM research_provider_cache WHERE cache_key = ?')
    .bind(cacheKey).first() as { response_json?: string; expires_at?: number } | null;
  if (cached?.response_json && Number(cached.expires_at || 0) > now) {
    try {
      const value = JSON.parse(cached.response_json) as ResearchSearchResult;
      const cachedProvider = String(value.provider || '');
      const inferredConfigured = cachedProvider === 'serper' ? ['serper'] : cachedProvider.includes('tavily') ? ['tavily', ...(cachedProvider.includes('serper') ? ['serper'] : [])] : [];
      return { ...value, cached: true, configuredProviders: Array.isArray(value.configuredProviders) ? value.configuredProviders : inferredConfigured, providerErrors: Array.isArray(value.providerErrors) ? value.providerErrors : [] };
    } catch { /* discard malformed cache row */ }
  }

  const env = getResearchEnv();
  const tavilyKey = readKey(env, ['TAVILY_API_KEY', 'TAVILY_SEARCH_API_KEY']);
  const serperKey = readKey(env, ['SERPER_API_KEY', 'SERPER_SEARCH_API_KEY']);
  const quotaBlocked: string[] = [];
  const configuredProviders = [ ...(tavilyKey ? ['tavily'] : []), ...(serperKey ? ['serper'] : []) ];
  const providerErrors: string[] = [];
  let items: ResearchSearchItem[] = [];
  let provider = 'none';
  let fallbackUsed = false;

  if (tavilyKey) {
    if (await reserveDailyCall(db, 'tavily', now)) {
      try { items = await callTavily(tavilyKey, cleanQuery); provider = 'tavily'; }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = message.match(/TAVILY_HTTP_\d+/)?.[0] || (error instanceof Error && error.name === 'TimeoutError' ? 'TAVILY_TIMEOUT' : 'TAVILY_REQUEST_FAILED');
        providerErrors.push(code);
        console.warn('[research-search] Tavily unavailable', code);
      }
    } else quotaBlocked.push('tavily');
  }

  if (items.length < 3 && serperKey) {
    if (await reserveDailyCall(db, 'serper', now)) {
      fallbackUsed = provider !== 'none';
      try {
        const fallbackItems = await callSerper(serperKey, cleanQuery);
        if (fallbackItems.length > items.length) items = fallbackItems;
        provider = items.length ? (fallbackUsed ? 'tavily+serper-fallback' : 'serper') : provider;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = message.match(/SERPER_HTTP_\d+/)?.[0] || (error instanceof Error && error.name === 'TimeoutError' ? 'SERPER_TIMEOUT' : 'SERPER_REQUEST_FAILED');
        providerErrors.push(code);
        console.warn('[research-search] Serper fallback unavailable', code);
      }
    } else quotaBlocked.push('serper');
  }

  const result: ResearchSearchResult = { items: items.slice(0, 12), provider, cached: false, fallbackUsed, quotaBlocked, configuredProviders, providerErrors };
  if (provider !== 'none' || items.length > 0) {
    await db.prepare(`INSERT INTO research_provider_cache (cache_key, response_json, expires_at, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET response_json = excluded.response_json,
        expires_at = excluded.expires_at, created_at = excluded.created_at`)
      .bind(cacheKey, JSON.stringify(result), now + CACHE_TTL_SECONDS, now).run();
  }
  return result;
}


/**
 * Decor-only Tavily search. It intentionally reads ONLY TAVILY_DECOR_API_KEY,
 * uses its own D1 cache namespace and daily counter, and never falls back to
 * the general programme-research key or Serper.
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
export async function getTavilyUsageSnapshot(db?: ResearchDatabase): Promise<{ general: TavilyUsageScope; decor: TavilyUsageScope; decorImages: TavilyUsageScope; localDaily: { general: { used: number; limit: number; remaining: number }; decor: { used: number; limit: number; remaining: number }; decorImages: { used: number; limit: number; remaining: number } }; checkedAt: string }> {
  const env = getResearchEnv();
  const generalKey = readKey(env, ['TAVILY_API_KEY', 'TAVILY_SEARCH_API_KEY']);
  const decorKey = readKey(env, ['TAVILY_DECOR_API_KEY']) || readKey(env, ['TAVILY_DECOR_TEXT_API_KEY']);
  const decorImageKey = readKey(env, ['TAVILY_DECOR_IMAGE_API_KEY']);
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
  if (db) {
    try {
      await ensureResearchTables(db);
      const today = new Date().toISOString().slice(0, 10);
      const result = await db.prepare("SELECT provider, request_count FROM research_provider_usage WHERE usage_day = ? AND provider IN ('tavily', 'tavily_decor', 'tavily_decor_images')").bind(today).all() as { results?: Array<{ provider: string; request_count: number }> };
      for (const row of result.results || []) {
        if (row.provider === 'tavily') dailyGeneralUsed = Number(row.request_count || 0);
        if (row.provider === 'tavily_decor') dailyDecorUsed = Number(row.request_count || 0);
        if (row.provider === 'tavily_decor_images') dailyDecorImagesUsed = Number(row.request_count || 0);
      }
    } catch { /* monthly provider usage remains available even if local daily stats cannot be read */ }
  }
  const generalLimit = PROVIDER_LIMITS.tavily;
  const decorLimit = PROVIDER_LIMITS.tavily_decor;
  return {
    general, decor, decorImages,
    localDaily: {
      general: { used: dailyGeneralUsed, limit: generalLimit, remaining: Math.max(0, generalLimit - dailyGeneralUsed) },
      decor: { used: dailyDecorUsed, limit: decorLimit, remaining: Math.max(0, decorLimit - dailyDecorUsed) },
      decorImages: { used: dailyDecorImagesUsed, limit: PROVIDER_LIMITS.tavily_decor_images, remaining: Math.max(0, PROVIDER_LIMITS.tavily_decor_images - dailyDecorImagesUsed) },
    },
    checkedAt: new Date().toISOString(),
  };
}

export type DecorImageSearchItem = { url: string; sourceUrl: string; description: string; provider: string };

async function callTavilyDecorImages(apiKey: string, query: string): Promise<DecorImageSearchItem[]> {
  const response = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ api_key: apiKey, query, topic: 'general', search_depth: 'basic', max_results: 8, include_answer: false, include_raw_content: false, include_images: true, include_image_descriptions: true }),
    signal: AbortSignal.timeout(12000), cache: 'no-store',
  });
  if (!response.ok) throw new Error('TAVILY_IMAGE_HTTP_' + response.status);
  const payload = await response.json() as any;
  return (Array.isArray(payload?.images) ? payload.images : []).flatMap((item: any) => {
    const url = String(item?.url || '').trim();
    if (!/^https:\/\//i.test(url)) return [];
    const sourceUrl = String(item?.source_url || item?.source || '').trim();
    return [{ url, sourceUrl: /^https:\/\//i.test(sourceUrl) ? sourceUrl : url, description: String(item?.description || item?.title || '').slice(0, 1200), provider: 'tavily-images' }];
  });
}

/** Dedicated image-search key and cache/quota namespace; never consumes the text-research key. */
export async function searchDecorImagesWithTavily(db: ResearchDatabase, query: string): Promise<{ items: DecorImageSearchItem[]; configured: boolean; cached: boolean; error?: string }> {
  const clean = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 420);
  if (!clean) return { items: [], configured: false, cached: false };
  await ensureResearchTables(db);
  const apiKey = readKey(getResearchEnv(), ['TAVILY_DECOR_IMAGE_API_KEY']);
  if (!apiKey) return { items: [], configured: false, cached: false, error: 'TAVILY_DECOR_IMAGE_NOT_CONFIGURED' };
  const now = Math.floor(Date.now() / 1000);
  const cacheKey = await hashQuery('decor-images-tavily::' + clean);
  const cached = await db.prepare('SELECT response_json, expires_at FROM research_provider_cache WHERE cache_key = ?').bind(cacheKey).first() as { response_json?: string; expires_at?: number } | null;
  if (cached?.response_json && Number(cached.expires_at || 0) > now) { try { return { ...(JSON.parse(cached.response_json) as any), cached: true }; } catch { /* refresh malformed cache */ } }
  if (!await reserveDailyCall(db, 'tavily_decor_images', now)) return { items: [], configured: true, cached: false, error: 'TAVILY_DECOR_IMAGE_DAILY_LIMIT' };
  try {
    const items = (await callTavilyDecorImages(apiKey, clean)).slice(0, 20);
    const result = { items, configured: true, cached: false };
    await db.prepare('INSERT INTO research_provider_cache (cache_key, response_json, expires_at, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET response_json = excluded.response_json, expires_at = excluded.expires_at, created_at = excluded.created_at').bind(cacheKey, JSON.stringify(result), now + CACHE_TTL_SECONDS, now).run();
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = message.match(/TAVILY_IMAGE_HTTP_\d+/)?.[0] || (error instanceof Error && error.name === 'TimeoutError' ? 'TAVILY_IMAGE_TIMEOUT' : 'TAVILY_IMAGE_REQUEST_FAILED');
    console.warn('[decor-images] Tavily image search unavailable', code);
    return { items: [], configured: true, cached: false, error: code };
  }
}

/** Route one: Serper image search for design publishers and public social pages. */
export async function searchDecorImagesWithSerper(db: ResearchDatabase, query: string): Promise<{ items: DecorImageSearchItem[]; configured: boolean; cached: boolean; error?: string }> {
  const clean = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 420);
  if (!clean) return { items: [], configured: false, cached: false };
  await ensureResearchTables(db);
  const apiKey = readKey(getResearchEnv(), ['DECOR_IMAGE_SOURCES_API_KEY']);
  if (!apiKey) return { items: [], configured: false, cached: false, error: 'DECOR_IMAGE_SOURCES_NOT_CONFIGURED' };
  const now = Math.floor(Date.now() / 1000);
  const cacheKey = await hashQuery('decor-images-serper::' + clean);
  const cached = await db.prepare('SELECT response_json, expires_at FROM research_provider_cache WHERE cache_key = ?').bind(cacheKey).first() as { response_json?: string; expires_at?: number } | null;
  if (cached?.response_json && Number(cached.expires_at || 0) > now) { try { return { ...(JSON.parse(cached.response_json) as any), cached: true }; } catch { /* refresh malformed cache */ } }
  if (!await reserveDailyCall(db, 'decor_image_sources', now)) return { items: [], configured: true, cached: false, error: 'DECOR_IMAGE_SOURCES_DAILY_LIMIT' };
  try {
    const response = await fetch('https://google.serper.dev/images', { method: 'POST', headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' }, body: JSON.stringify({ q: clean + ' (site:newscaststudio.com OR site:ddgtv.com OR site:tvs.com.tr OR site:setheasterdesign.com OR site:michaelgilldesigns.com OR site:jackmorton.com OR site:fenhagendesign.com OR site:studiozier.com OR site:mediastyles.de OR site:scottfleary.com OR site:behance.net OR site:pinterest.com OR site:instagram.com OR site:facebook.com)', num: 20, gl: 'us', hl: 'en' }), signal: AbortSignal.timeout(12000), cache: 'no-store' });
    if (!response.ok) throw new Error('SERPER_IMAGES_HTTP_' + response.status);
    const payload = await response.json() as any;
    const items = (Array.isArray(payload?.images) ? payload.images : []).flatMap((item: any) => {
      const url = String(item?.imageUrl || '').trim(), sourceUrl = String(item?.link || '').trim();
      if (!/^https:\/\//i.test(url) || !/^https:\/\//i.test(sourceUrl)) return [];
      return [{ url, sourceUrl, description: String([item?.title, item?.source, item?.snippet].filter(Boolean).join(' — ')).slice(0, 1200), provider: 'serper-images' }];
    }).slice(0, 20);
    const result = { items, configured: true, cached: false };
    await db.prepare('INSERT INTO research_provider_cache (cache_key, response_json, expires_at, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET response_json = excluded.response_json, expires_at = excluded.expires_at, created_at = excluded.created_at').bind(cacheKey, JSON.stringify(result), now + CACHE_TTL_SECONDS, now).run();
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = message.match(/SERPER_IMAGES_HTTP_\d+/)?.[0] || (error instanceof Error && error.name === 'TimeoutError' ? 'SERPER_IMAGES_TIMEOUT' : 'SERPER_IMAGES_REQUEST_FAILED');
    console.warn('[decor-images] Serper image search unavailable', code);
    return { items: [], configured: true, cached: false, error: code };
  }
}

export async function searchDecorResearchSources(
  db: ResearchDatabase,
  generalQuery: string,
): Promise<ResearchSearchResult> {
  const cleanGeneral = String(generalQuery || '').replace(/\s+/g, ' ').trim().slice(0, 420);
  // Text research excludes social networks; Instagram/Facebook belong only to image discovery.
  if (!cleanGeneral) {
    return { items: [], provider: 'none', cached: false, fallbackUsed: false, quotaBlocked: [], configuredProviders: [], providerErrors: [] };
  }
  await ensureResearchTables(db);
  const now = Math.floor(Date.now() / 1000);
  const cacheKey = await hashQuery('decor-text-only::' + cleanGeneral);
  const cached = await db.prepare('SELECT response_json, expires_at FROM research_provider_cache WHERE cache_key = ?')
    .bind(cacheKey).first() as { response_json?: string; expires_at?: number } | null;
  if (cached?.response_json && Number(cached.expires_at || 0) > now) {
    try {
      const value = JSON.parse(cached.response_json) as ResearchSearchResult;
      return { ...value, items: (Array.isArray(value.items) ? value.items : []).filter((item: any) => { try { const host = new URL(String(item.url || '')).hostname.toLowerCase().replace(/^www\\./, ''); return host !== 'instagram.com' && !host.endsWith('.instagram.com') && host !== 'facebook.com' && !host.endsWith('.facebook.com'); } catch { return false; } }), cached: true };
    } catch { /* discard malformed cache row */ }
  }

  const env = getResearchEnv();
  const apiKey = readKey(env, ['TAVILY_DECOR_API_KEY']) || readKey(env, ['TAVILY_DECOR_TEXT_API_KEY']);
  if (!apiKey) {
    return {
      items: [], provider: 'none', cached: false, fallbackUsed: false,
      quotaBlocked: [], configuredProviders: [], providerErrors: ['TAVILY_DECOR_NOT_CONFIGURED'],
    };
  }

  const quotaBlocked: string[] = [];
  const providerErrors: string[] = [];
  const jobs: Array<Promise<ResearchSearchItem[]>> = [];
  const generalReserved = !!cleanGeneral && await reserveDailyCall(db, 'tavily_decor', now);
  if (cleanGeneral && generalReserved) jobs.push(callTavily(apiKey, cleanGeneral));
  else if (cleanGeneral) quotaBlocked.push('tavily_decor_general');

  // Social platforms are not queried as text sources.

  const settled = await Promise.allSettled(jobs);
  const items: ResearchSearchItem[] = [];
  for (const outcome of settled) {
    if (outcome.status === 'rejected') {
      const error = outcome.reason;
      const message = error instanceof Error ? error.message : String(error);
      providerErrors.push(message.match(/TAVILY_HTTP_\d+/)?.[0] || (error instanceof Error && error.name === 'TimeoutError' ? 'TAVILY_TIMEOUT' : 'TAVILY_REQUEST_FAILED'));
      continue;
    }
    for (const item of outcome.value) if (!items.some(existing => existing.url === item.url)) items.push(item);
  }
  const result: ResearchSearchResult = {
    items: items.slice(0, 4),
    provider: items.length ? 'tavily-decor' : 'none',
    cached: false,
    fallbackUsed: false,
    quotaBlocked,
    configuredProviders: ['tavily-decor'],
    providerErrors,
  };
  await db.prepare(`INSERT INTO research_provider_cache (cache_key, response_json, expires_at, created_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(cache_key) DO UPDATE SET response_json = excluded.response_json,
      expires_at = excluded.expires_at, created_at = excluded.created_at`)
    .bind(cacheKey, JSON.stringify(result), now + CACHE_TTL_SECONDS, now).run();
  return result;
}
