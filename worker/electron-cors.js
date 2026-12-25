/**
 * OpenNext Worker entrypoint with narrowly scoped CORS for the Electron app.
 * The web preview remains same-origin. Only the two local Electron origins
 * are allowed to call the Worker API from a renderer.
 */
import openNextWorker from '../.open-next/worker.js';

const ELECTRON_ORIGINS = new Set([
  'http://127.0.0.1:3000',
  'http://localhost:3000',
]);

const ALLOWED_METHODS = 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS';
const ALLOWED_HEADERS = 'Authorization, Content-Type, X-BankResaneh-Api-Base, Range, If-Range';
const EXPOSED_HEADERS = 'Accept-Ranges, Content-Disposition, Content-Length, Content-Range, ETag, Last-Modified';

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': ALLOWED_METHODS,
    'Access-Control-Allow-Headers': ALLOWED_HEADERS,
    'Access-Control-Expose-Headers': EXPOSED_HEADERS,
    'Access-Control-Max-Age': '600',
    'Vary': 'Origin',
  };
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin');
    const requestOrigin = new URL(request.url).origin;
    const allowed = !origin || origin === requestOrigin || ELECTRON_ORIGINS.has(origin);

    if (!allowed) {
      return new Response('Origin not allowed', {
        status: 403,
        headers: { 'Cache-Control': 'no-store', 'Vary': 'Origin' },
      });
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: origin ? corsHeaders(origin) : { 'Cache-Control': 'no-store' },
      });
    }

    const response = await openNextWorker.fetch(request, env, ctx);
    if (!origin || origin === requestOrigin) return response;

    const headers = new Headers(response.headers);
    const additions = corsHeaders(origin);
    for (const [key, value] of Object.entries(additions)) {
      if (key.toLowerCase() !== 'vary') headers.set(key, value);
    }
    const existingVary = headers.get('Vary');
    headers.set('Vary', existingVary ? existingVary + ', Origin' : 'Origin');
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
};
