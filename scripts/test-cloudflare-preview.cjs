/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');

const port = Number(process.env.CLOUDFLARE_PREVIEW_PORT || 8787);
const base = 'http://127.0.0.1:' + port;
let output = '';
let child;

async function waitForPreview() {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('Wrangler preview exited early:\n' + output);
    try {
      const response = await fetch(base + '/manifest.webmanifest', { signal: AbortSignal.timeout(1500) });
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('Wrangler preview did not become ready:\n' + output);
}

async function main() {
  child = spawn('bunx', ['wrangler', 'dev', '--local', '--port', String(port)], {
    env: {
      ...process.env,
      BANKRESANEH_API_BASE: 'http://127.0.0.1:3002',
      BANKRESANEH_ALLOWED_API_ORIGINS: 'http://127.0.0.1:3002',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', chunk => { output += chunk.toString(); });
  child.stderr.on('data', chunk => { output += chunk.toString(); });
  await waitForPreview();

  const root = await fetch(base + '/');
  assert.equal(root.status, 200, 'Cloudflare Worker serves the Next.js app shell');

  const manifestResponse = await fetch(base + '/manifest.webmanifest');
  const manifest = await manifestResponse.json();
  assert.equal(manifest.name, 'بانک رسانه');
  assert.equal(manifest.display, 'standalone');

  const serviceWorker = await fetch(base + '/sw.js');
  assert.equal(serviceWorker.status, 200);
  const swSource = await serviceWorker.text();
  assert.ok(swSource.includes("request.mode !== 'navigate'"), 'Service worker must leave non-navigation requests to the browser');
  assert.ok(!swSource.includes('STATIC_PREFIXES'), 'Static assets must not be intercepted by the service worker');

  const offline = await fetch(base + '/offline.html');
  assert.equal(offline.status, 200);
  assert.match(await offline.text(), /بانک رسانه/);

  const allowedOrigin = 'http://127.0.0.1:3000';
  const preflight = await fetch(base + '/api/central/v1/health', {
    method: 'OPTIONS',
    headers: {
      Origin: allowedOrigin,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type,x-bankresaneh-api-base',
    },
  });
  assert.equal(preflight.status, 204, 'Electron origin must pass the Worker CORS preflight');
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), allowedOrigin);
  assert.match(preflight.headers.get('Access-Control-Allow-Headers') || '', /Authorization/i);
  assert.match(preflight.headers.get('Access-Control-Expose-Headers') || '', /Content-Disposition/i,
    'Electron attachment downloads must be allowed to read the server-provided filename');

  const deniedPreflight = await fetch(base + '/api/central/v1/health', {
    method: 'OPTIONS',
    headers: { Origin: 'https://untrusted.example', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(deniedPreflight.status, 403, 'untrusted browser origins must not receive Worker CORS access');

  const crossOriginHealth = await fetch(base + '/api/central/v1/health', {
    headers: { Origin: allowedOrigin },
  });
  assert.equal(crossOriginHealth.headers.get('Access-Control-Allow-Origin'), allowedOrigin,
    'Electron must be able to read Worker API responses even when the API returns a retryable error');

  console.log('PASS Cloudflare Worker preview serves the app/PWA and enforces restricted Electron CORS.');
}

main().catch(error => {
  console.error(error);
  console.error(output);
  process.exitCode = 1;
}).finally(() => {
  try { if (child && child.exitCode === null) child.kill('SIGTERM'); } catch {}
});
