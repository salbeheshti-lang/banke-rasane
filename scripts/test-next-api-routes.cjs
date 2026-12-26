/* eslint @typescript-eslint/no-require-imports: off */
const { spawn, execFileSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const net = require('node:net');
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

async function freePorts() {
  const servers = [net.createServer(), net.createServer(), net.createServer()];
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
  const [apiPort, nextPort, customApiPort] = await freePorts();
  const apiBase = 'http://127.0.0.1:' + apiPort;
  const nextBase = 'http://127.0.0.1:' + nextPort;
  const customApiBase = 'http://127.0.0.1:' + customApiPort;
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
      BANKRESANEH_ALLOWED_API_ORIGINS: customApiBase,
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
    ['/api/smart-assistant', 'POST', { current: { name: 'Auth probe' } }],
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

  // The user's role is final for the session; no forced password-change gate is applied after login.
  const firstLogin = await request(apiBase, '/api/auth/login', {
    method: 'POST', body: { username: 'admin', password: 'admin' },
  });
  assert(firstLogin.status === 200 && firstLogin.data.user?.mustChangePassword === false, 'fresh admin login has no forced password-change requirement');
  const firstToken = firstLogin.data.token;
  const invalidMetadata = await request(nextBase, '/api/fetch-show-info', {
    method: 'POST', token: firstToken, body: { url: 'not-a-url', isDecor: true },
  });
  assert(invalidMetadata.status === 400, 'authenticated Next.js metadata route reaches normal input validation immediately after login');
  assert(!String(invalidMetadata.data.error || '').includes('ابتدا رمز عبور'), 'metadata route does not show a forced password-change prompt');
  const adminToken = firstToken;

  const invalidImageImport = await request(apiBase, '/api/import-image', {
    method: 'POST', token: adminToken, body: { url: 'https://127.0.0.1/private.png' },
  });
  assert(invalidImageImport.status === 400, 'Bun image import rejects private and loopback hosts before fetching');
  const svgSource = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#167a50"/></svg>';
  const svgSourceBytes = Buffer.from(svgSource, 'utf8');
  const imageUploadForm = new FormData();
  imageUploadForm.set('file', new Blob([
    svgSourceBytes,
  ], { type: 'image/svg+xml' }), 'program-logo.svg');
  const imageUploadResponse = await fetch(`${apiBase}/api/import-image`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: imageUploadForm,
  });
  const imageUploadResult = await imageUploadResponse.json().catch(() => ({}));
  const svgReturnedBytes = typeof imageUploadResult.dataUrl === 'string' && imageUploadResult.dataUrl.startsWith('data:image/svg+xml;base64,')
    ? Buffer.from(imageUploadResult.dataUrl.slice('data:image/svg+xml;base64,'.length), 'base64')
    : null;
  assert(imageUploadResponse.status === 200 && imageUploadResult.mimeType === 'image/svg+xml' &&
    Buffer.isBuffer(svgReturnedBytes) && svgReturnedBytes.equals(svgSourceBytes) &&
    imageUploadResult.size === svgSourceBytes.length,
    'authenticated SVG upload preserves its original MIME type and exact bytes without lossy conversion');

  // A second, independent API instance proves that Next.js authentication
  // follows the selected backend rather than the frontend's default server.
  const customFirstLogin = await request(customApiBase, '/api/auth/login', {
    method: 'POST', body: { username: 'admin', password: 'admin' },
  });
  assert(customFirstLogin.status === 200 && customFirstLogin.data.user?.mustChangePassword === false, 'custom API starts with an immediately usable admin session');
  const customBackendRead = await request(nextBase, '/api/settings/report', {
    token: customFirstLogin.data.token,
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

  for (const route of ['/api/fetch-show-info', '/api/translate']) {
    const response = await request(nextBase, route, {
      method: 'POST',
      token: viewerToken,
      body: {},
    });
    assert(response.status === 403, route + ' rejects a viewer without the required permission');
  }
  // A viewer with the default read-only export_reports permission may fetch
  // the organization logo required to render their PDF. No custom logo is
  // configured in this isolated test database, so the expected response is 404.
  const viewerLogoRead = await request(nextBase, '/api/settings/logo', { token: viewerToken });
  assert(viewerLogoRead.status === 404,
    'viewer may read the report logo for PDF export; missing optional custom logo returns 404, not 403');
  const viewerPdfDownload = await request(nextBase, '/api/export-pdf', {
    method: 'POST', token: viewerToken, body: {},
  });
  assert(viewerPdfDownload.status === 400,
    'viewer is authenticated and allowed to download PDF; empty test payload is rejected only for missing shows');
  const viewerOfficialPublish = await request(nextBase, '/api/publish-social', {
    method: 'POST', token: viewerToken,
    body: { platform: 'bale', destination: 'official', showNums: [1] },
  });
  assert(viewerOfficialPublish.status === 403, 'viewer cannot publish to the official organization channel');
  const viewerPersonalPublish = await request(nextBase, '/api/publish-social', {
    method: 'POST', token: viewerToken,
    body: { platform: 'bale', destination: 'personal', showNums: [1] },
  });
  assert(viewerPersonalPublish.status === 404, 'viewer can reach personal publishing but cannot publish until their own bot is configured');
  const viewerSocialConfig = await request(apiBase, '/api/social-bot/config', { token: viewerToken });
  assert(viewerSocialConfig.status === 200 && Array.isArray(viewerSocialConfig.data.personal) &&
    !JSON.stringify(viewerSocialConfig.data).includes('token_ciphertext'),
    'viewer can read only non-secret metadata for their own bot configuration');
  const viewerPrimaryAttempt = await request(apiBase, '/api/social-bot/config', {
    method: 'POST', token: viewerToken,
    body: { platform: 'telegram', token: '1234567890:abcdefghijklmnopqrstuvwxyz123456', chatId: '@viewer_test', isPrimary: true },
  });
  assert(viewerPrimaryAttempt.status === 403, 'viewer cannot set an organization primary bot token');

  const socialManagerCreated = await request(apiBase, '/api/users', {
    method: 'POST', token: adminToken,
    body: { username: 'social_manager', password: 'SocialManager!2026', role: 'manager', name: 'Social Manager', phone: '09120000007' },
  });
  assert(socialManagerCreated.status === 200, 'super admin can create a manager for social publishing tests');
  const socialAdminCreated = await request(apiBase, '/api/users', {
    method: 'POST', token: adminToken,
    body: { username: 'social_allowed', password: 'SocialAllowed!2026', role: 'admin', name: 'Social Allowed', phone: '09120000008' },
  });
  assert(socialAdminCreated.status === 200, 'admin can create an admin for manager designation tests');
  const socialManagerLogin = await request(apiBase, '/api/auth/login', {
    method: 'POST', body: { username: 'social_manager', password: 'SocialManager!2026' },
  });
  assert(socialManagerLogin.status === 200, 'manager can authenticate for social publisher designation');
  const socialManagerToken = socialManagerLogin.data.token;
  const designationSaved = await request(apiBase, '/api/social-bot/official-publishers', {
    method: 'PUT', token: socialManagerToken,
    body: { userIds: [socialAdminCreated.data.id] },
  });
  assert(designationSaved.status === 200, 'only the manager can designate an active admin for official publishing');
  const managerSocialConfig = await request(apiBase, '/api/social-bot/config', { token: socialManagerToken });
  assert(managerSocialConfig.status === 200 && managerSocialConfig.data.canPublishOfficial === true &&
    managerSocialConfig.data.eligibleAdmins.some((item) => item.id === socialAdminCreated.data.id),
    'manager receives the official-channel controls and active admin list');
  const designatedAdminLogin = await request(apiBase, '/api/auth/login', {
    method: 'POST', body: { username: 'social_allowed', password: 'SocialAllowed!2026' },
  });
  assert(designatedAdminLogin.status === 200, 'designated admin can authenticate');
  const designatedAdminToken = designatedAdminLogin.data.token;
  const nonDesignatedAdminPublish = await request(nextBase, '/api/publish-social', {
    method: 'POST', token: adminToken,
    body: { platform: 'bale', destination: 'official', showNums: [1] },
  });
  assert(nonDesignatedAdminPublish.status === 403, 'non-designated admin cannot publish to the official channel');
  const designatedAdminPublish = await request(nextBase, '/api/publish-social', {
    method: 'POST', token: designatedAdminToken,
    body: { platform: 'bale', destination: 'official', showNums: [1] },
  });
  assert(designatedAdminPublish.status === 404, 'designated admin passes role authorization but requires a configured official bot');
  const demoteDesignatedAdmin = await request(apiBase, '/api/users?id=' + socialAdminCreated.data.id, {
    method: 'PUT', token: socialManagerToken, body: { role: 'viewer' },
  });
  assert(demoteDesignatedAdmin.status === 200, 'manager can demote a designated admin');
  const demotedAdminPublish = await request(nextBase, '/api/publish-social', {
    method: 'POST', token: designatedAdminToken,
    body: { platform: 'bale', destination: 'official', showNums: [1] },
  });
  assert(demotedAdminPublish.status === 403, 'official publishing designation is revoked when an admin is demoted');
  const managerOfficialPublish = await request(nextBase, '/api/publish-social', {
    method: 'POST', token: socialManagerToken,
    body: { platform: 'bale', destination: 'official', showNums: [1] },
  });
  assert(managerOfficialPublish.status === 404, 'manager may publish officially but requires the primary bot to be configured');
  const adminDesignationAttempt = await request(apiBase, '/api/social-bot/official-publishers', {
    method: 'PUT', token: adminToken, body: { userIds: [] },
  });
  assert(adminDesignationAttempt.status === 403, 'admin cannot change the manager-controlled official publisher list');
  const viewerReportSettings = await request(nextBase, '/api/settings/report', { token: viewerToken });
  assert(viewerReportSettings.status === 200, 'authenticated viewer can read non-sensitive report defaults');

  const fakeBotToken = '1234567890:abcdefghijklmnopqrstuvwxyz123456';
  const legacyClientPublishPayload = await request(nextBase, '/api/publish-social', {
    method: 'POST', token: adminToken,
    body: {
      platform: 'bale', destination: 'personal', showNums: [1],
      token: fakeBotToken, chatId: '@bankresane_test',
      text: 'tampered client caption', imageUrl: 'https://cdn.example.com/edited.jpg',
      videoUrl: 'https://cdn.example.com/video.mov',
    },
  });
  assert(legacyClientPublishPayload.status === 400,
    'publishing rejects browser-supplied credentials, channel IDs, captions and media; only archive IDs are accepted');
  const legacyDirectApiPayload = await request(apiBase, '/api/social-bot/publish', {
    method: 'POST', token: adminToken,
    body: { platform: 'bale', destination: 'personal', showNums: [1], token: fakeBotToken, text: 'tampered' },
  });
  assert(legacyDirectApiPayload.status === 400, 'the Bun API also rejects client-supplied credentials and editable content');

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
  // Since the auth-origin-fallback fix, an untrusted X-BankResaneh-Api-Base is
  // never fetched (getApiBaseForRequest returns null for it) and the route
  // silently serves the request from the CONFIGURED backend instead of failing
  // with a phantom 403 that used to force logouts behind preview gateways.
  // A 200 carrying the configured backend's data proves both properties: the
  // untrusted origin was never contacted (it does not resolve) and the caller
  // still got their own backend's response.
  assert(rejectedBackendAuth.status === 200 && rejectedBackendAuth.data?.title === 'Integration report',
    'untrusted API origins are ignored — the request is served by the configured backend, never the untrusted origin');
  // The social publishing proxy follows the same policy: it never contacts
  // the untrusted origin. Publishing then proceeds against the configured
  // backend, whose response (here: a stubbed publish outcome) is relayed
  // verbatim — no phantom 403 behind preview gateways.
  const socialFallback = await request(nextBase, '/api/publish-social', {
    method: 'POST', token: adminToken, apiBase: 'https://untrusted.invalid',
    body: { platform: 'bale', destination: 'personal', showNums: [1] },
  });
  assert(!(socialFallback.status === 403 && String(socialFallback.data?.error || '').includes('مجاز نیست')),
    'social publishing proxy never answers the phantom untrusted-origin 403 — it proceeds against the configured backend');

  // Manager is a first-class role with broad operational permissions.
  const managerCreated = await request(apiBase, '/api/users', {
    method: 'POST', token: adminToken,
    body: { username: 'route_manager', password: 'ManagerRoute!2026', role: 'manager', name: 'Route Manager', phone: '09120000006' },
  });
  assert(managerCreated.status === 200 && managerCreated.data.role === 'manager', 'super admin can create a manager account');
  const managerLogin = await request(apiBase, '/api/auth/login', {
    method: 'POST', body: { username: 'route_manager', password: 'ManagerRoute!2026' },
  });
  assert(managerLogin.status === 200, 'manager can authenticate without forced password rotation');
  const managerToken = managerLogin.data.token;
  const profileUpdated = await request(nextBase, '/api/profile', {
    method: 'PUT', token: managerToken,
    body: { username: 'route_manager_renamed', name: 'Updated Route Manager' },
  });
  assert(profileUpdated.status === 200 && profileUpdated.data.username === 'route_manager_renamed',
    'authenticated manager can update their own username through the selected API backend');
  const profileRead = await request(nextBase, '/api/profile', { token: managerToken });
  assert(profileRead.status === 200 && profileRead.data.username === 'route_manager_renamed',
    'updated manager profile persists and is returned by the authenticated profile route');
  const managerReportSaved = await request(nextBase, '/api/settings/report', {
    method: 'POST', token: managerToken,
    body: { title: 'Manager report', subtitle: 'Manager route test', organization: 'BankResaneh Manager' },
  });
  assert(managerReportSaved.status === 200 && managerReportSaved.data.ok, 'manager can save shared PDF report defaults');
  const managerReportRead = await request(nextBase, '/api/settings/report', { token: adminToken });
  assert(managerReportRead.status === 200 && managerReportRead.data.title === 'Manager report', 'manager report defaults are shared with admins');

  // Manager must retain the same authenticated access to link metadata,
  // image import and translation routes as the super-admin. Invalid input
  // should reach validation (400), never be rejected as unauthenticated
  // (401) or permission-denied (403).
  const managerLinkImport = await request(nextBase, '/api/fetch-show-info', {
    method: 'POST', token: managerToken,
    body: { url: 'not-a-url', category: 'گفتگو', showName: 'Manager route test', isDecor: false },
  });
  assert(managerLinkImport.status === 400,
    'manager can access the authenticated programme-link import route and reaches URL validation');

  const managerImageImport = await request(nextBase, '/api/import-image', {
    method: 'POST', token: managerToken,
    body: { url: 'not-a-url' },
  });
  assert(managerImageImport.status === 400,
    'manager can access the authenticated image-import route and reaches URL validation');

  const managerTranslate = await request(nextBase, '/api/translate', {
    method: 'POST', token: managerToken,
    body: { fields: {} },
  });
  assert(managerTranslate.status === 400,
    'manager can access the authenticated translation route and reaches input validation');

  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p2sAAAAASUVORK5CYII=',
    'base64'
  );
  const managerLogoForm = new FormData();
  managerLogoForm.append('file', new Blob([png], { type: 'image/png' }), 'manager-logo.png');
  const managerLogoSaved = await request(nextBase, '/api/settings/logo', { method: 'POST', token: managerToken, body: managerLogoForm });
  assert(managerLogoSaved.status === 200 && managerLogoSaved.data.ok, 'manager can upload a validated shared report logo');

  const managerPdfDownload = await request(nextBase, '/api/export-pdf-file', {
    method: 'POST', token: managerToken,
    body: { shows: [{
      num: 990002, name: 'گزارش مدیر آزمایشی', category: 'گفتگو', source: 'آزمون دسترسی مدیر',
      descriptionFa: 'متن فارسی برای آزمون دسترسی مدیر به PDF', summary: 'خلاصه آزمون مدیر',
      country: 'ایران', operationalCapacity: 'ظرفیت آزمون مدیر',
      tags: ['مدیر', 'PDF'], videos: [], images: [], isFilm: false, decorIncluded: false,
    }] },
  });
  assert(managerPdfDownload.status === 200 && managerPdfDownload.contentType.includes('application/pdf') &&
    Buffer.isBuffer(managerPdfDownload.data) && managerPdfDownload.data.subarray(0, 4).toString() === '%PDF',
    'manager can generate and download a real binary PDF with an authenticated session');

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
  for (const child of children) {
    try { child.kill(); } catch {}
  }
  setTimeout(() => {
    try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }, 300);
});
