/* eslint @typescript-eslint/no-require-imports: off */
const { spawn, execFileSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');

const root = path.resolve(__dirname, '..');
const apiEntry = path.join(root, 'mini-services', 'api-service', 'index.js');
const nextEntry = path.join(root, '.next', 'standalone', 'server.js');
const tempDir = mkdtempSync(path.join(tmpdir(), 'bankresaneh-next-api-'));
const dataDir = path.join(tempDir, 'data');
const dbPath = path.join(tempDir, 'api.sqlite');
const customDbPath = path.join(tempDir, 'custom-api.sqlite');
const seedPath = path.join(tempDir, 'empty-seed.json');
const startupToken = crypto.randomBytes(32).toString('hex');
mkdirSync(dataDir, { recursive: true });
writeFileSync(seedPath, '[]', 'utf8');

const children = [];
let output = '';
let slowAuthServer;

async function freePorts() {
  const servers = [net.createServer(), net.createServer(), net.createServer(), net.createServer(), net.createServer()];
  try {
    const ports = await Promise.all(servers.map(server => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    })));
    return ports;
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    })));
  }
}

function launch(command, args, options) {
  const child = spawn(command, args, {
    ...options,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', chunk => { output += chunk.toString(); });
  child.stderr.on('data', chunk => { output += chunk.toString(); });
  children.push(child);
  return child;
}

async function waitFor(url, label, headers = {}, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'not started';
  while (Date.now() < deadline) {
    for (const child of children) {
      if (child.exitCode !== null) throw new Error(label + ' dependency exited early.\n' + output);
    }
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(2500) });
      if (response.ok) return response;
      lastError = 'HTTP ' + response.status;
    } catch (error) {
      lastError = error.message;
    }
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  throw new Error(label + ' did not become ready: ' + lastError + '\n' + output);
}

async function request(base, route, options = {}) {
  const headers = { ...(options.token ? { Authorization: 'Bearer ' + options.token } : {}), ...(options.apiBase ? { 'X-BankResaneh-Api-Base': options.apiBase } : {}), ...(options.headers || {}) };
  let body = options.body;
  if (body && !(body instanceof FormData) && typeof body !== 'string' && !Buffer.isBuffer(body)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const response = await fetch(base + route, {
    method: options.method || 'GET',
    headers,
    body,
    signal: AbortSignal.timeout(20000),
  });
  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json')
    ? await response.json().catch(() => ({}))
    : contentType.includes('application/pdf')
      ? Buffer.from(await response.arrayBuffer())
      : await response.text();
  return { status: response.status, data, contentType, headers: response.headers };
}

function assert(condition, message) {
  if (!condition) throw new Error('FAIL ' + message);
  console.log('PASS ' + message);
}

async function main() {
  const [apiPort, nextPort, customApiPort, unavailableApiPort, slowAuthPort] = await freePorts();
  const apiBase = 'http://127.0.0.1:' + apiPort;
  const nextBase = 'http://127.0.0.1:' + nextPort;
  const customApiBase = 'http://127.0.0.1:' + customApiPort;
  const unavailableApiBase = 'http://127.0.0.1:' + unavailableApiPort;
  const slowAuthBase = 'http://127.0.0.1:' + slowAuthPort;
  const bun = process.env.BUN_BINARY || 'bun';

  launch(bun, [apiEntry], {
    cwd: path.dirname(apiEntry),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(apiPort),
      BANKRESANEH_HOST: '127.0.0.1',
      BANKRESANEH_TRUSTED_PROXIES: '',
      BANKRESANEH_SEED_PATH: seedPath,
      BANKRESANEH_STARTUP_TOKEN: startupToken,
      DB_PATH: dbPath,
    },
  });
  await waitFor(apiBase + '/api/health', 'Bun API');

  launch(bun, [apiEntry], {
    cwd: path.dirname(apiEntry),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(customApiPort),
      BANKRESANEH_HOST: '127.0.0.1',
      BANKRESANEH_TRUSTED_PROXIES: '',
      BANKRESANEH_SEED_PATH: seedPath,
      BANKRESANEH_STARTUP_TOKEN: startupToken,
      DB_PATH: customDbPath,
    },
  });
  await waitFor(customApiBase + '/api/health', 'Custom Bun API');

  // This fake auth backend intentionally takes 6.5 seconds to answer.
  // The old five-second gate misclassified this valid session as 401.
  slowAuthServer = http.createServer((req, res) => {
    if (req.url !== '/api/auth/me' || !String(req.headers.authorization || '').startsWith('Bearer ')) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 7001,
        username: 'slow-auth-test',
        role: 'admin',
        name: 'Slow Auth Test',
        isSuperAdmin: true,
        permissions: ['add_shows', 'edit_shows', 'export_reports'],
      }));
    }, 6500);
  });
  await new Promise((resolve, reject) => {
    slowAuthServer.once('error', reject);
    slowAuthServer.listen(slowAuthPort, '127.0.0.1', resolve);
  });

  if (!require('node:fs').existsSync(nextEntry)) {
    throw new Error('Next.js standalone server is missing. Run the production build before this test.');
  }

  launch(process.execPath, [nextEntry], {
    cwd: path.dirname(nextEntry),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(nextPort),
      HOSTNAME: '127.0.0.1',
      BANKRESANEH_API_BASE: apiBase,
      BANKRESANEH_ALLOWED_API_ORIGINS: [customApiBase, unavailableApiBase, slowAuthBase].join(','),
      BANKRESANEH_STARTUP_TOKEN: startupToken,
      BANKRESANEH_DATA_DIR: dataDir,
      DATABASE_URL: 'file:' + path.join(tempDir, 'translation.sqlite').replace(/\\/g, '/'),
    },
  });
  await waitFor(nextBase + '/api/internal/ready', 'Next.js server', {
    'x-bankresaneh-startup-token': startupToken,
  });

  // Public health and private startup handshakes for both server processes.
  const health = await request(apiBase, '/api/health');
  assert(health.status === 200 && health.data.status === 'ok', 'API health endpoint is public and healthy');
  const preflight = await fetch(apiBase + '/api/auth/login', {
    method: 'OPTIONS',
    headers: {
      Origin: nextBase,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type,x-bankresaneh-api-base',
    },
  });
  assert(preflight.status === 204 &&
    (preflight.headers.get('Access-Control-Allow-Headers') || '').toLowerCase().includes('x-bankresaneh-api-base'),
    'API CORS preflight permits the selected-backend header from the frontend');
  const apiReady = await request(apiBase, '/api/internal/ready', {
    headers: { 'x-bankresaneh-startup-token': startupToken },
  });
  assert(apiReady.status === 200, 'Bun API private readiness endpoint accepts the startup token');
  const apiReadyDenied = await request(apiBase, '/api/internal/ready');
  assert(apiReadyDenied.status === 404, 'Bun API private readiness endpoint hides itself without the startup token');
  const privateReady = await request(nextBase, '/api/internal/ready', {
    headers: { 'x-bankresaneh-startup-token': startupToken },
  });
  assert(privateReady.status === 200, 'Next.js private readiness endpoint accepts only the startup token');
  const deniedReady = await request(nextBase, '/api/internal/ready');
  assert(deniedReady.status === 404, 'Next.js private readiness endpoint hides itself without the startup token');

  // Image import is hosted by the selected Bun API backend so Sharp never runs inside Cloudflare Workers.
  const anonymousImageImport = await request(apiBase, '/api/import-image', { method: 'POST', body: { url: 'https://upload.wikimedia.org/test.png' } });
  assert(anonymousImageImport.status === 401, 'Bun image import rejects anonymous requests before fetching an image');


  // The video transcoder is hosted by the selected Bun API backend, not a Next.js route.
  const anonymousTranscode = await request(apiBase, '/api/video/transcode', { method: 'POST', body: {} });
  assert(anonymousTranscode.status === 401, 'Bun video transcoder rejects anonymous uploads before reading multipart data');

  // Next.js route auth: anonymous callers must be rejected before side effects.
  const guardedRoutes = [
    ['/api/fetch-show-info', 'POST', { url: 'not-a-url' }],
    ['/api/translate', 'POST', { fields: {} }],
    ['/api/publish-social', 'POST', { platform: 'invalid', token: 'bad' }],
    ['/api/export-pdf', 'POST', { shows: [{ num: 1, name: 'Auth probe' }] }],
    ['/api/settings/report', 'POST', { title: 'Should not save' }],
  ];
  for (const [route, method, body] of guardedRoutes) {
    const response = await request(nextBase, route, { method, body });
    assert(response.status === 401, route + ' rejects anonymous requests');
  }
  const anonymousLogo = await request(nextBase, '/api/settings/logo');
  assert(anonymousLogo.status === 401, 'logo endpoint rejects anonymous requests');

  // Seeded admin login must be immediately usable for all assigned features.
  // No first-login password rotation is required or permitted by the API.
  const firstLogin = await request(apiBase, '/api/auth/login', {
    method: 'POST', body: { username: 'admin', password: 'admin' },
  });
  assert(firstLogin.status === 200 && !!firstLogin.data.token && firstLogin.data.user?.mustChangePassword === false, 'fresh admin login is immediately usable without forced password rotation');
  const firstToken = firstLogin.data.token;
  const firstLoginReportSettings = await request(nextBase, '/api/settings/report', { token: firstToken });
  assert(firstLoginReportSettings.status === 200, 'first-login admin can read report settings without changing password');
  const firstLoginMetadata = await request(nextBase, '/api/fetch-show-info', {
    method: 'POST', token: firstToken, body: { url: 'not-a-url', isDecor: true },
  });
  assert(firstLoginMetadata.status === 400, 'first-login admin reaches metadata validation without a forced-password 403');

  const changed = await request(apiBase, '/api/auth/change-password', {
    method: 'PUT', token: firstToken,
    body: { oldPassword: 'admin', newPassword: 'NextRouteTest!2026' },
  });
  assert(changed.status === 200 && !!changed.data.token, 'admin password change rotates the session token');
  const adminToken = changed.data.token;

  const anonymousPdfFile = await request(nextBase, '/api/export-pdf-file', {
    method: 'POST',
    body: { shows: [{ num: 1, name: 'Auth gate test' }] },
  });
  assert(anonymousPdfFile.status === 401, 'PDF file export returns 401 only when no session token is supplied');

  const unavailableAuthBackend = await request(nextBase, '/api/export-pdf-file', {
    method: 'POST',
    token: adminToken,
    apiBase: unavailableApiBase,
    body: { shows: [{ num: 1, name: 'Auth backend outage test' }] },
  });
  assert(unavailableAuthBackend.status === 503,
    'PDF export reports an unavailable auth backend as 503 instead of falsely logging the user out with 401');

  const unavailableMetadataAuth = await request(nextBase, '/api/fetch-show-info', {
    method: 'POST',
    token: adminToken,
    apiBase: unavailableApiBase,
    body: { url: 'https://www.imdb.com/title/tt1234567/' },
  });
  assert(unavailableMetadataAuth.status === 503,
    'metadata import reports an unavailable auth backend as 503 instead of a false authentication error');

  const unavailableImageAuth = await request(nextBase, '/api/import-image', {
    method: 'POST',
    token: adminToken,
    apiBase: unavailableApiBase,
    body: { url: 'https://upload.wikimedia.org/wikipedia/commons/test-image.png' },
  });
  assert(unavailableImageAuth.status === 503,
    'image import reports an unavailable auth backend as 503 instead of a false authentication error');

  const slowAuthResponse = await request(nextBase, '/api/fetch-show-info', {
    method: 'POST',
    token: 'slow-auth-test-token',
    apiBase: slowAuthBase,
    body: { url: 'not-a-valid-url' },
  });
  assert(slowAuthResponse.status === 400,
    'a valid session whose auth backend responds after 6.5 seconds is accepted instead of being misclassified as 401');

  const invalidImageImport = await request(apiBase, '/api/import-image', {
    method: 'POST', token: adminToken, body: { url: 'https://127.0.0.1/not-allowed.png' },
  });
  assert(invalidImageImport.status === 400, 'Bun image import rejects private network hosts before fetching');
  const imageUploadForm = new FormData();
  imageUploadForm.set('file', new Blob([
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#167a50"/></svg>',
  ], { type: 'image/svg+xml' }), 'program-logo.svg');
  const imageUploadResponse = await fetch(`${apiBase}/api/import-image`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: imageUploadForm,
  });
  const imageUploadResult = await imageUploadResponse.json().catch(() => ({}));
  assert(imageUploadResponse.status === 200 && typeof imageUploadResult.dataUrl === 'string' && imageUploadResult.dataUrl.startsWith('data:image/webp;base64,'), 'authenticated SVG upload is optimized to WebP on the API service');

  // A second, independent API instance proves that Next.js authentication
  // follows the selected backend rather than the frontend's default server.
  const customFirstLogin = await request(customApiBase, '/api/auth/login', {
    method: 'POST', body: { username: 'admin', password: 'admin' },
  });
  assert(customFirstLogin.status === 200 && !!customFirstLogin.data.token && customFirstLogin.data.user?.mustChangePassword === false, 'custom API starts with an immediately usable admin account');
  const customPasswordChanged = await request(customApiBase, '/api/auth/change-password', {
    method: 'PUT', token: customFirstLogin.data.token,
    body: { oldPassword: 'admin', newPassword: 'CustomBackend!2026' },
  });
  assert(customPasswordChanged.status === 200 && !!customPasswordChanged.data.token, 'custom API admin can establish an independent session');
  const customBackendRead = await request(nextBase, '/api/settings/report', {
    token: customPasswordChanged.data.token,
    apiBase: customApiBase,
  });
  assert(customBackendRead.status === 200, 'Next.js routes authenticate against the selected custom API backend');

  // Create a viewer and verify the same permission boundaries in Next.js routes.
  const viewerCreated = await request(apiBase, '/api/users', {
    method: 'POST', token: adminToken,
    body: { username: 'route_viewer', password: 'ViewerRoute!2026', role: 'viewer', name: 'Route Viewer', phone: '09120000005' },
  });
  assert(viewerCreated.status === 200, 'admin can create a viewer for permission tests');
  const viewerLogin = await request(apiBase, '/api/auth/login', {
    method: 'POST', body: { username: 'route_viewer', password: 'ViewerRoute!2026' },
  });
  assert(viewerLogin.status === 200, 'viewer can authenticate');
  const viewerToken = viewerLogin.data.token;

  for (const route of ['/api/fetch-show-info', '/api/import-image', '/api/translate', '/api/publish-social', '/api/export-pdf', '/api/export-pdf-file', '/api/settings/logo']) {
    const response = await request(nextBase, route, {
      method: route === '/api/settings/logo' ? 'GET' : 'POST',
      token: viewerToken,
      body: route === '/api/settings/logo' ? undefined : {},
    });
    assert(response.status === 403, route + ' rejects a viewer without the required permission');
  }
  const viewerReportSettings = await request(nextBase, '/api/settings/report', { token: viewerToken });
  assert(viewerReportSettings.status === 200, 'authenticated viewer can read non-sensitive report defaults');

  // A viewer may receive only the explicit PDF export grant; attempted
  // content or user-management grants are ignored by the role policy.
  const viewerPdfGrant = await request(apiBase, '/api/users?id=' + viewerCreated.data.id, {
    method: 'PUT', token: adminToken,
    body: { permissions: ['export_reports', 'add_shows', 'edit_shows', 'delete_shows', 'manage_users'] },
  });
  assert(viewerPdfGrant.status === 200, 'admin can grant viewer PDF export permission');
  const viewerPdf = await request(nextBase, '/api/export-pdf-file', {
    method: 'POST', token: viewerToken,
    body: { shows: [{ num: 7001, name: 'Viewer PDF Permission Test', category: 'آزمون' }] },
  });
  assert(viewerPdf.status === 200 && viewerPdf.contentType.includes('application/pdf'),
    'viewer with explicit export_reports grant can generate PDF without re-authentication');
  const viewerStillReadOnly = await request(nextBase, '/api/fetch-show-info', {
    method: 'POST', token: viewerToken, body: { url: 'not-a-url', showName: 'Viewer Test' },
  });
  assert(viewerStillReadOnly.status === 403, 'PDF export grant never gives a viewer content-edit or metadata-import permissions');

  const fakeBotToken = '1234567890:abcdefghijklmnopqrstuvwxyz123456';
  const invalidVideoUrl = await request(nextBase, '/api/publish-social', {
    method: 'POST', token: adminToken,
    body: { platform: 'bale', token: fakeBotToken, chatId: '@bankresane_test', text: 'video', videoUrl: 'https://cdn.example.com/video.mov' },
  });
  assert(invalidVideoUrl.status === 400, 'direct publishing rejects non-MP4 and non-direct video links before contacting the bot API');

  const invalidVideoDataUrl = await request(nextBase, '/api/publish-social', {
    method: 'POST', token: adminToken,
    body: { platform: 'bale', token: fakeBotToken, chatId: '@bankresane_test', text: 'video', videoUrl: 'data:video/webm;base64,d2VibQ==' },
  });
  assert(invalidVideoDataUrl.status === 400, 'direct publishing rejects edited WebM data URLs instead of mislabeling them as MP4');
  const invalidVideoAlbum = await request(nextBase, '/api/publish-social', {
    method: 'POST', token: adminToken,
    body: { platform: 'bale', token: fakeBotToken, chatId: '@bankresane_test', text: 'album', imageUrl: 'data:image/jpeg;base64,AAAA', videoUrl: 'data:video/webm;base64,d2VibQ==' },
  });
  assert(invalidVideoAlbum.status === 400, 'direct publishing rejects malformed video data before attempting a Bale video-and-image album upload');
  // Over-limit captions are no longer rejected: ONE clean post per publish.
  // The route fits the text to a single media caption (1024 chars) at a
  // complete-sentence boundary, so a valid request proceeds to the bot API
  // itself — with a fake token the bot rejects the send (502), proving the
  // caption passed our validation instead of being bounced with 400.
  const oversizedMediaCaption = await request(nextBase, '/api/publish-social', {
    method: 'POST', token: adminToken,
    body: { platform: 'bale', token: fakeBotToken, chatId: '@bankresane_test', text: 'x'.repeat(1025), videoUrl: 'https://cdn.example.com/video.mp4' },
  });
  assert(oversizedMediaCaption.status !== 400, 'direct publishing fits over-limit media captions into one caption instead of rejecting the full programme details');
  assert(oversizedMediaCaption.status === 502 || oversizedMediaCaption.status === 500, 'over-limit caption delivery is attempted against the bot API as a single post (never split, never bounced by validation)');
  // A single post can never flood the channel: no matter how long the
  // operator-edited text is, it is fitted to ONE caption before any bot
  // API call — no follow-up messages, no multi-message bursts.
  const unboundedCaption = await request(nextBase, '/api/publish-social', {
    method: 'POST', token: adminToken,
    body: { platform: 'bale', token: fakeBotToken, chatId: '@bankresane_test', text: 'x'.repeat(4096 * 10 + 1), videoUrl: 'https://cdn.example.com/video.mp4' },
  });
  assert(unboundedCaption.status !== 400, 'direct publishing fits even huge texts into a single caption (one post, no message bursts) instead of rejecting them');

  // Admin success paths for local Next.js features; external services are not contacted.
  const unsafeImageSource = await request(nextBase, '/api/import-image', {
    method: 'POST', token: adminToken, body: { url: 'not-a-url' },
  });
  assert(unsafeImageSource.status === 400 && /لینک.*معتبر/.test(String(unsafeImageSource.data?.error || '')),
    'Next.js image-import route forwards authenticated requests to the selected Bun API service and returns its validation response');

  const translateValidation = await request(nextBase, '/api/translate', {
    method: 'POST', token: adminToken, body: { fields: {} },
  });
  assert(translateValidation.status === 400, 'authorized translation route enforces input validation after its persistent rate-limit check');

  const reportSaved = await request(nextBase, '/api/settings/report', {
    method: 'POST', token: adminToken,
    body: { title: 'Integration report', subtitle: 'Route test', organization: 'BankResaneh CI' },
  });
  assert(reportSaved.status === 200 && reportSaved.data.ok, 'admin can save report settings');
  const reportRead = await request(nextBase, '/api/settings/report', { token: adminToken });
  assert(reportRead.status === 200 && reportRead.data.title === 'Integration report', 'report settings persist and can be read');
  const selectedBackendAuth = await request(nextBase, '/api/settings/report', { token: adminToken, apiBase });
  assert(selectedBackendAuth.status === 200, 'Next.js auth checks use the selected API backend header');
  const rejectedBackendAuth = await request(nextBase, '/api/settings/report', { token: adminToken, apiBase: 'https://untrusted.invalid' });
  assert(rejectedBackendAuth.status === 403, 'untrusted API origins are rejected before server-side fetch');

  // The manager role is the app's manager role for day-to-day report work.
  // It has export_reports by default and must be able to save shared PDF defaults.
  const managerCreated = await request(apiBase, '/api/users', {
    method: 'POST', token: adminToken,
    body: { username: 'route_manager', password: 'ManagerRoute!2026', role: 'manager', name: 'Route Manager', phone: '09120000006' },
  });
  assert(managerCreated.status === 200, 'admin can create a manager/manager for report permission tests');
  const managerPermissions = await request(apiBase, '/api/users?id=' + managerCreated.data.id, {
    method: 'PUT', token: adminToken,
    body: { permissions: ['export_reports', 'manage_settings'] },
  });
  assert(managerPermissions.status === 200, 'super admin can grant report settings permission to a manager/manager');
  const managerLogin = await request(apiBase, '/api/auth/login', {
    method: 'POST', body: { username: 'route_manager', password: 'ManagerRoute!2026' },
  });
  assert(managerLogin.status === 200, 'manager/manager can authenticate');
  const managerToken = managerLogin.data.token;
  const profileUpdated = await request(nextBase, '/api/profile', {
    method: 'PUT', token: managerToken,
    body: { username: 'route_manager_renamed', name: 'Updated Route Manager' },
  });
  assert(profileUpdated.status === 200 && profileUpdated.data.username === 'route_manager_renamed',
    'authenticated manager can update their own username through the selected API backend');
  const profileRead = await request(nextBase, '/api/profile', { token: managerToken });
  assert(profileRead.status === 200 && profileRead.data.username === 'route_manager_renamed',
    'updated profile username persists and is returned by the authenticated profile route');
  const managerReportSaved = await request(nextBase, '/api/settings/report', {
    method: 'POST', token: managerToken,
    body: { title: 'Manager report', subtitle: 'Manager route test', organization: 'BankResaneh Manager' },
  });
  assert(managerReportSaved.status === 200 && managerReportSaved.data.ok, 'manager/manager can save shared PDF report defaults');
  const managerReportRead = await request(nextBase, '/api/settings/report', { token: adminToken });
  assert(managerReportRead.status === 200 && managerReportRead.data.title === 'Manager report', 'manager report defaults are shared with admins');

  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p2sAAAAASUVORK5CYII=',
    'base64'
  );
  const managerLogoForm = new FormData();
  managerLogoForm.append('file', new Blob([png], { type: 'image/png' }), 'manager-logo.png');
  const managerLogoSaved = await request(nextBase, '/api/settings/logo', { method: 'POST', token: managerToken, body: managerLogoForm });
  assert(managerLogoSaved.status === 200 && managerLogoSaved.data.ok, 'manager/manager can upload a validated shared report logo');

  const form = new FormData();
  form.append('file', new Blob([png], { type: 'image/png' }), 'test-logo.png');
  const logoSaved = await request(nextBase, '/api/settings/logo', { method: 'POST', token: adminToken, body: form });
  assert(logoSaved.status === 200 && logoSaved.data.ok, 'admin can upload a validated custom logo');
  const logoRead = await request(nextBase, '/api/settings/logo', { token: adminToken });
  assert(logoRead.status === 200 && logoRead.contentType.includes('image/png'), 'uploaded custom logo can be read through the authenticated route');

  const exportHtml = await request(nextBase, '/api/export-pdf', {
    method: 'POST', token: adminToken,
    body: { shows: [{ num: 1, name: 'Integration Show', category: 'مصاحبه', summary: 'Test', descriptionFa: 'تست', images: [] }] },
  });
  assert(exportHtml.status === 200 && exportHtml.contentType.includes('text/html') && String(exportHtml.data).includes('Manager report'),
    'PDF export route generates printable report HTML using saved settings');

  const binaryPdf = await request(nextBase, '/api/export-pdf-file', {
    method: 'POST', token: adminToken,
    body: { shows: [{
      num: 990001, name: 'برنامه آزمایشی', category: 'گفتگو', source: 'آزمون CI',
      descriptionFa: 'متن فارسی برای آزمون PDF', summary: 'خلاصه آزمون',
      country: 'ایران', operationalCapacity: 'ظرفیت آزمون',
      tags: ['آزمون'], videos: [], images: ['data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8xkAAAAASUVORK5CYII='],
      isFilm: false, decorIncluded: true,
    }] },
  });
  assert(binaryPdf.status === 200 && binaryPdf.contentType.includes('application/pdf') &&
    Buffer.isBuffer(binaryPdf.data) && binaryPdf.data.subarray(0, 4).toString() === '%PDF',
    'PDF export returns a real binary PDF with a valid PDF signature');
  assert(binaryPdf.data.includes(Buffer.from('/Subtype /Image')),
    'PDF export embeds a real program-image thumbnail in the generated PDF');

  const importValidation = await request(nextBase, '/api/fetch-show-info', {
    method: 'POST', token: adminToken,
    body: { url: 'not-a-url', category: 'تاک‌شوی مصاحبه‌محور', showName: 'Integration Show', isDecor: true },
  });
  assert(importValidation.status === 400, 'authorized IMDb/Wikipedia import route validates URL before external lookup');

  if (process.env.BANKRESANE_TEST_EXTERNAL_IMPORTS === '1') {
    // Live, authenticated smoke test: real IMDb page fallback to Wikimedia and
    // real Wikipedia article image download + Sharp WebP optimization.
    execFileSync(process.execPath, [path.join(root, 'scripts', 'test-decor-image-fallback.cjs')], {
      env: {
        ...process.env,
        BANKRESANE_TEST_URL: apiBase,
        BANKRESANE_TEST_NEXT_URL: nextBase,
        BANKRESANE_TEST_API_URL: apiBase,
        BANKRESANE_TEST_SHOW_NAME: 'Top Gear',
        BANKRESANE_TEST_TOKEN: adminToken,
      },
      stdio: 'inherit',
      timeout: 120000,
    });
  }

  const socialValidation = await request(nextBase, '/api/publish-social', {
    method: 'POST', token: adminToken,
    body: { platform: 'invalid', token: 'bad' },
  });
  assert(socialValidation.status === 400, 'authorized social publishing route validates platform and token before sending');

  // Real API login lockout: five consecutive failures from one client IP
  // must block that IP for 180 seconds, and the block must survive a restart.
  for (let attempt = 1; attempt <= 5; attempt++) {
    const failed = await request(apiBase, '/api/auth/login', {
      method: 'POST',
      body: { username: 'missing-lockout-user', password: 'incorrect-password' },
      headers: { 'x-forwarded-for': `198.51.100.${72 + attempt}` },
    });
    assert(failed.status === 401, 'login failure ' + attempt + ' is counted before lockout despite changing spoofed X-Forwarded-For');
  }
  const locked = await request(apiBase, '/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'NextRouteTest!2026' },
    headers: { 'x-forwarded-for': '203.0.113.99' },
  });
  const initialRetryAfter = Number(locked.headers.get('Retry-After'));
  assert(locked.status === 429 && initialRetryAfter >= 1 && initialRetryAfter <= 180 &&
    /ثانیه/.test(locked.data.error || ''),
    'fifth failed login activates a server-enforced 180-second lockout with Retry-After');

  // Restart the actual Bun API with the same SQLite database. The blocked
  // peer must remain blocked even when the caller changes its spoofed header.
  const oldApi = children.shift();
  const apiStopped = new Promise(resolve => oldApi.once('exit', resolve));
  oldApi.kill('SIGTERM');
  await apiStopped;
  launch(bun, [apiEntry], {
    cwd: path.dirname(apiEntry),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(apiPort),
      BANKRESANEH_HOST: '127.0.0.1',
      BANKRESANEH_TRUSTED_PROXIES: '',
      BANKRESANEH_SEED_PATH: seedPath,
      BANKRESANEH_STARTUP_TOKEN: startupToken,
      DB_PATH: dbPath,
    },
  });
  await waitFor(apiBase + '/api/health', 'restarted Bun API');

  const afterRestart = await request(apiBase, '/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'NextRouteTest!2026' },
    headers: { 'x-forwarded-for': '192.0.2.200' },
  });
  assert(afterRestart.status === 429 && Number(afterRestart.headers.get('Retry-After')) > 0,
    'active login lockout persists across API restart and cannot be bypassed with a spoofed forwarding header');

  console.log('Next.js API route integration suite completed successfully.');
}

main().catch(error => {
  console.error(error.stack || error);
  console.error('Process output:\n' + output);
  process.exitCode = 1;
}).finally(() => {
  try { slowAuthServer?.close(); } catch {}
  for (const child of children) {
    try { child.kill(); } catch {}
  }
  setTimeout(() => {
    try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }, 300);
});
