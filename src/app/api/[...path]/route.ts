import { NextRequest, NextResponse } from 'next/server';
import { getApiBaseForRequest, getConfiguredApiBase } from '@/lib/server-auth';
import { POST as fetchShowInfo } from '../fetch-show-info/route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = {
  params: Promise<{ path: string[] }>;
};

const FORWARDED_REQUEST_HEADERS = [
  'accept',
  'authorization',
  'content-type',
  'if-match',
  'if-none-match',
  'range',
  'user-agent',
] as const;

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

async function proxy(request: NextRequest, context: RouteContext): Promise<Response> {
  const { path } = await context.params;
  // OpenNext's catch-all API proxy can receive this route on some Worker
  // deployments. Keep the metadata resolver on the Next server so its exact
  // IMDb-title validation and programme-specific artwork fallback are used,
  // rather than an older API-side resolver.
  if (path.some((segment) => String(segment).toLowerCase().includes('fetch-show-info')) && request.method === 'POST') {
    return fetchShowInfo(request);
  }

  // Resolve the same selected backend as every authenticated server route.
  // This honors the safe allowlist for custom API origins while keeping the
  // default Worker/Render proxy on its configured backend. A disallowed
  // selection falls back to the configured backend (which owns the session)
  // rather than failing the whole proxy with a phantom 403.
  const apiBase = getApiBaseForRequest(request) || getConfiguredApiBase();
  if (!apiBase) {
    return NextResponse.json(
      { error: 'Preview API is not configured or the selected origin is not allowed' },
      { status: 403 },
    );
  }

  const incomingUrl = new URL(request.url);
  const upstreamUrl = new URL(
    'api/' + path.map((segment) => encodeURIComponent(segment)).join('/') + incomingUrl.search,
    apiBase.replace(/\/+$/, '') + '/',
  );

  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  const init: RequestInit = {
    method: request.method,
    headers,
    cache: 'no-store',
    redirect: 'manual',
  };

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = await request.arrayBuffer();
  }

  try {
    const upstream = await fetch(upstreamUrl, init);
    const responseHeaders = new Headers();
    responseHeaders.set('x-bankresaneh-api-proxy-path', path.join('/'));
    upstream.headers.forEach((value, name) => {
      if (!HOP_BY_HOP_RESPONSE_HEADERS.has(name.toLowerCase())) {
        responseHeaders.set(name, value);
      }
    });

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  } catch (error) {
    const detail = error instanceof Error
      ? { name: error.name, message: error.message, cause: String(error.cause ?? '') }
      : { error: String(error) };
    console.error('[preview-api-proxy] upstream fetch failed', {
      origin: upstreamUrl.origin,
      path: upstreamUrl.pathname,
      ...detail,
    });
    return NextResponse.json(
      { error: 'Preview API is temporarily unavailable' },
      { status: 502 },
    );
  }
}

export const GET = proxy;
export const HEAD = proxy;
export const POST = proxy;
export const PUT = proxy;
export const PATCH = proxy;
export const DELETE = proxy;
export const OPTIONS = proxy;
