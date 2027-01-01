import { getCloudflareContext } from '@opennextjs/cloudflare';

type BrowserRunBinding = {
  quickAction: (action: string, options: Record<string, unknown>) => Promise<Response>;
};

const ALLOWED_PUBLISHER_HOSTS = new Set([
  'www.newscaststudio.com',
  'newscaststudio.com',
  'studioa.thetvroom.com',
  'tvtechnology.com',
  'www.tvtechnology.com',
  'tvs.com.tr',
  'www.tvs.com.tr',
  'tvsworkhouse.com',
  'www.tvsworkhouse.com',
  'bdistudio.net',
  'www.bdistudio.net',
  'broadcastdesign.com',
  'www.broadcastdesign.com',
  'scenapro.com',
  'www.scenapro.com',
  'broadcastmgmt.com',
  'www.broadcastmgmt.com',
  'smode.io',
  'www.smode.io',
]);

/**
 * Fetch a known publisher page through Cloudflare Browser Run when the QA
 * Worker has the BROWSER binding. The ordinary fetch remains the fallback
 * (and is used by unit tests that inject a mock fetch implementation).
 *
 * This is deliberately an allowlisted publisher fetch, not an open browser
 * proxy. Browser Run is invoked only for approved specialist décor publishers.
 */
export async function fetchPublisherPage(
  rawUrl: string,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
  allowBrowserRun = false,
): Promise<Response> {
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return fetchImpl(rawUrl, init);
  }

  if (target.protocol !== 'https:' || !ALLOWED_PUBLISHER_HOSTS.has(target.hostname.toLowerCase()) ||
      target.pathname.startsWith('/wp-json/') || target.searchParams.has('feed')) {
    return fetchImpl(rawUrl, init);
  }

  if (allowBrowserRun && fetchImpl === fetch) {
    try {
      const context = getCloudflareContext();
      const browser = (context.env as { BROWSER?: BrowserRunBinding }).BROWSER;
      if (browser) {
        const startedAt = Date.now();
        const response = await browser.quickAction('content', {
          url: target.href,
          gotoOptions: {
            waitUntil: 'domcontentloaded',
            timeout: 18000,
          },
        });
        if (response.ok) {
          const payload = await response.json() as { success?: boolean; result?: unknown };
          if (payload.success && typeof payload.result === 'string' && payload.result.length > 0) {
            const html = payload.result.slice(0, 2_500_000);
            const blocked = /<title[^>]*>[^<]*(?:just a moment|access denied|attention required|403 forbidden)/i.test(html)
              || /cf-chl-|challenge-platform|you have been blocked/i.test(html.slice(0, 50000));
            if (!blocked) {
              console.info('[publisher-browser-run] content_ok', {
                hostname: target.hostname,
                bytes: html.length,
                durationMs: Date.now() - startedAt,
              });
              return new Response(html, {
                status: 200,
                headers: {
                  'Content-Type': 'text/html; charset=utf-8',
                  'X-Publisher-Fetch-Mode': 'browser-run',
                },
              });
            }
            console.warn('[publisher-browser-run] challenge_page', { hostname: target.hostname });
          } else {
            console.warn('[publisher-browser-run] invalid_result', { hostname: target.hostname });
          }
        } else {
          console.warn('[publisher-browser-run] http_error', {
            hostname: target.hostname,
            status: response.status,
          });
        }
      }
    } catch (error) {
      console.warn('[publisher-browser-run] unavailable', {
        hostname: target.hostname,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }

  return fetchImpl(rawUrl, init);
}
