/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const root = path.resolve(__dirname, '..');
const port = Number(process.env.CLOUDFLARE_MEDIA_TEST_PORT || 8791);
const base = 'http://127.0.0.1:' + port;
const persistDir = mkdtempSync(path.join(tmpdir(), 'bankresaneh-media-d1-'));
const devVarsPath = path.join(root, '.dev.vars');
const tokens = {
  manager: crypto.randomBytes(32).toString('hex'),
  admin: crypto.randomBytes(32).toString('hex'),
  viewer: crypto.randomBytes(32).toString('hex'),
};
const createdMediaIds = new Set();
let worker;
let workerOutput = '';
let wroteDevVars = false;

function runWrangler(args) {
  const result = spawnSync('bunx', ['wrangler', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: process.env,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error('Wrangler command failed: ' + args.join(' ') + '\n' + (result.stderr || '') + '\n' + (result.stdout || ''));
  }
  return result.stdout || '';
}
function sqlQuote(value) { return "'" + String(value).replaceAll("'", "''") + "'"; }
function tokenHash(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function assertStatus(response, expected, label) {
  assert.equal(response.status, expected, label + ' (HTTP ' + response.status + ')');
}
async function waitForWorker() {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    if (worker.exitCode !== null) throw new Error('Local Cloudflare Worker exited early:\n' + workerOutput);
    try {
      const response = await fetch(base + '/manifest.webmanifest', { signal: AbortSignal.timeout(1500) });
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('Local Cloudflare Worker did not become ready:\n' + workerOutput);
}
async function api(route, options = {}) {
  const headers = { ...(options.token ? { Authorization: 'Bearer ' + options.token } : {}), ...(options.headers || {}) };
  let body = options.body;
  if (options.form) body = options.form;
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  return fetch(base + route, {
    method: options.method || 'GET',
    headers,
    body,
    signal: AbortSignal.timeout(45000),
  });
}
async function parseJson(response) {
  return response.json().catch(async () => ({ error: (await response.text().catch(() => '')).slice(0, 500) }));
}
async function uploadForm(route, token, bytes, mime, filename, fields = {}) {
  const form = new FormData();
  form.set('file', new Blob([bytes], { type: mime }), filename);
  for (const [key, value] of Object.entries(fields)) form.set(key, String(value));
  const response = await api(route, { method: 'POST', token, form });
  const result = await parseJson(response);
  assertStatus(response, 200, route + ' accepts optimized media');
  const id = result.id || result.mediaId;
  assert.ok(id, route + ' returns a media ID');
  createdMediaIds.add(id);
  return result;
}
async function verifyStoredMedia(token, id, expectedBytes, expectedMime) {
  const metadataResponse = await api('/api/central/v1/media?id=' + encodeURIComponent(id), { token });
  assertStatus(metadataResponse, 200, 'stored media metadata can be read');
  const metadata = await parseJson(metadataResponse);
  assert.equal(metadata.mimeType, expectedMime);
  assert.equal(metadata.size, expectedBytes.length);
  const objectResponse = await fetch(metadata.url, { signal: AbortSignal.timeout(30000) });
  assertStatus(objectResponse, 200, 'B2 object can be read back');
  const downloaded = Buffer.from(await objectResponse.arrayBuffer());
  assert.deepEqual(downloaded, expectedBytes, 'B2 round-trip bytes are identical');
  assert.equal(crypto.createHash('sha256').update(downloaded).digest('hex'), metadata.sha256);
}
async function cleanup(token) {
  const failures = [];
  for (const id of createdMediaIds) {
    try {
      const response = await api('/api/central/v1/media?id=' + encodeURIComponent(id), { method: 'DELETE', token });
      if (![200, 404].includes(response.status)) {
        const body = await parseJson(response);
        failures.push(id + ': delete returned ' + response.status + ' (' + (body.code || body.error || 'unknown') + ')');
        continue;
      }
      const probe = await api('/api/central/v1/media?id=' + encodeURIComponent(id), { token });
      if (probe.status !== 404) failures.push(id + ': media record remains visible after cleanup (HTTP ' + probe.status + ')');
    } catch (error) {
      failures.push(id + ': ' + (error instanceof Error ? error.message : 'unknown cleanup error'));
    }
  }
  createdMediaIds.clear();
  if (failures.length) throw new Error('Isolated B2 cleanup was incomplete: ' + failures.join('; '));
}

async function main() {
  const required = ['B2_PREVIEW_KEY_ID', 'B2_PREVIEW_APPLICATION_KEY'];
  const missing = required.filter(key => !process.env[key]);
  if (missing.length) throw new Error('Missing isolated B2 preview credentials: ' + missing.join(', '));
  if (existsSync(devVarsPath)) throw new Error('Refusing to overwrite an existing .dev.vars file; run this isolated test in a clean checkout.');

  const devVars = [
    'B2_ENDPOINT=https://s3.us-east-005.backblazeb2.com',
    'B2_BUCKET=bankresaneh-media-compression-preview',
    'B2_REGION=us-east-005',
    'B2_KEY_ID=' + process.env.B2_PREVIEW_KEY_ID,
    'B2_APPLICATION_KEY=' + process.env.B2_PREVIEW_APPLICATION_KEY,
  ].join('\n') + '\n';
  writeFileSync(devVarsPath, devVars, { mode: 0o600 });
  wroteDevVars = true;

  // Apply every migration to a disposable local D1 database, never to remote D1.
  runWrangler(['d1', 'migrations', 'apply', 'bankresaneh-central', '--local', '--persist-to', persistDir, '--config', 'wrangler.jsonc']);

  const now = Math.floor(Date.now() / 1000);
  const users = [
    { id: 1, username: 'media_test_manager', role: 'manager', permissions: '', super: 1, token: tokens.manager },
    { id: 2, username: 'media_test_admin', role: 'admin', permissions: 'manage_settings,add_shows,edit_shows,delete_shows,export_reports', super: 0, token: tokens.admin },
    { id: 3, username: 'media_test_viewer', role: 'viewer', permissions: 'export_reports', super: 0, token: tokens.viewer },
  ];
  const statements = [];
  for (const user of users) {
    statements.push(
      'INSERT INTO users (id, username, password_hash, role, name, created_at, last_seen, is_active, is_super_admin, permissions) VALUES (' +
      [user.id, sqlQuote(user.username), sqlQuote('test-only-no-password'), sqlQuote(user.role), sqlQuote(user.username), now, now, 1, user.super, sqlQuote(user.permissions)].join(', ') + ');'
    );
    statements.push(
      'INSERT INTO sessions (token, user_id, created, expires) VALUES (' +
      [sqlQuote(tokenHash(user.token)), user.id, now, now + 3600].join(', ') + ');'
    );
  }
  const seedPath = path.join(persistDir, 'seed.sql');
  writeFileSync(seedPath, statements.join('\n') + '\n');
  runWrangler(['d1', 'execute', 'bankresaneh-central', '--local', '--persist-to', persistDir, '--file', seedPath, '--config', 'wrangler.jsonc']);

  worker = spawn('bunx', ['wrangler', 'dev', '--local', '--port', String(port), '--persist-to', persistDir, '--config', 'wrangler.jsonc'], {
    cwd: root,
    env: { ...process.env, BANKRESANEH_API_BASE: 'http://127.0.0.1:3002', BANKRESANEH_ALLOWED_API_ORIGINS: 'http://127.0.0.1:3002' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  worker.stdout.on('data', chunk => { workerOutput += chunk.toString(); });
  worker.stderr.on('data', chunk => { workerOutput += chunk.toString(); });
  await waitForWorker();

  const manager = tokens.manager;
  const admin = tokens.admin;
  const viewer = tokens.viewer;
  // The actual Worker route and local D1 session authentication are exercised.
  let response = await api('/api/central/v1/settings/media-optimization');
  assertStatus(response, 401, 'anonymous settings read is rejected');
  response = await api('/api/central/v1/settings/media-optimization', { token: manager });
  assertStatus(response, 200, 'manager can read settings');
  let settings = await parseJson(response);
  assert.equal(settings.enabled, false, 'optimization is disabled by default');

  response = await api('/api/central/v1/settings/media-optimization', { method: 'POST', token: viewer, body: { enabled: true } });
  assertStatus(response, 403, 'viewer cannot enable optimization');
  response = await api('/api/central/v1/settings/media-optimization', { method: 'POST', token: admin, body: { enabled: true } });
  assertStatus(response, 200, 'settings-authorized admin can enable optimization');
  response = await api('/api/central/v1/settings/media-optimization', { token: viewer });
  assertStatus(response, 200, 'viewer can read the non-sensitive optimization flag');
  settings = await parseJson(response);
  assert.equal(settings.enabled, true);

  const webp = await sharp({
    create: { width: 48, height: 32, channels: 4, background: { r: 22, g: 120, b: 80, alpha: 1 } },
  }).webp({ quality: 92 }).toBuffer();
  const png = await sharp(webp).png().toBuffer();

  response = await api('/api/central/v1/media', { method: 'POST', token: manager, body: {
    action: 'create-upload', category: 'images', mimeType: 'image/webp', size: webp.length, sha256: crypto.createHash('sha256').update(webp).digest('hex'),
  }});
  assertStatus(response, 409, 'direct-to-B2 upload reservation is blocked when optimization is enabled');

  const rawPngForm = new FormData();
  rawPngForm.set('file', new Blob([png], { type: 'image/png' }), 'unoptimized.png');
  rawPngForm.set('category', 'images');
  response = await api('/api/central/v1/media', { method: 'POST', token: manager, form: rawPngForm });
  assertStatus(response, 415, 'original PNG is rejected while optimization is enabled');
  assert.equal((await parseJson(response)).error?.includes('فایل اصلی ذخیره نشد'), true);

  const viewerUploadForm = new FormData();
  viewerUploadForm.set('file', new Blob([webp], { type: 'image/webp' }), 'viewer.webp');
  viewerUploadForm.set('category', 'images');
  response = await api('/api/central/v1/media', { method: 'POST', token: viewer, form: viewerUploadForm });
  assertStatus(response, 403, 'viewer cannot upload programme media');

  const mainImage = await uploadForm('/api/central/v1/media', manager, webp, 'image/webp', 'optimized.webp', { category: 'images' });
  await verifyStoredMedia(manager, mainImage.id, webp, 'image/webp');

  // Exercise an actual MP4 upload through the central media route.
  const ffmpeg = require('ffmpeg-static');
  const { execFileSync } = require('node:child_process');
  const videoPath = path.join(persistDir, 'test.mp4');
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=green:s=64x64:d=1:r=24', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', videoPath]);
  const video = require('node:fs').readFileSync(videoPath);
  const mainVideo = await uploadForm('/api/central/v1/media', manager, video, 'video/mp4', 'optimized.mp4', { category: 'videos' });
  await verifyStoredMedia(manager, mainVideo.id, video, 'video/mp4');

  const unbrandedSocialForm = new FormData();
  unbrandedSocialForm.set('file', new Blob([video], { type: 'video/mp4' }), 'unbranded-social.mp4');
  unbrandedSocialForm.set('category', 'social-videos');
  response = await api('/api/central/v1/media', { method: 'POST', token: manager, form: unbrandedSocialForm });
  assertStatus(response, 415, 'social-video uploads without the official branding marker are rejected');
  const socialVideo = Buffer.concat([video, Buffer.from('bankresaneh-social-v1')]);
  const brandedSocial = await uploadForm('/api/central/v1/media', manager, socialVideo, 'video/mp4', 'branded-social.mp4', { category: 'social-videos' });
  await verifyStoredMedia(manager, brandedSocial.id, socialVideo, 'video/mp4');

  const gallery = await uploadForm('/api/central/v1/media/import-image', manager, webp, 'image/webp', 'gallery.webp');
  await verifyStoredMedia(manager, gallery.id, webp, 'image/webp');

  const avatar = await uploadForm('/api/central/v1/profile/avatar', admin, webp, 'image/webp', 'avatar.webp');
  await verifyStoredMedia(manager, avatar.id, webp, 'image/webp');

  const logo = await uploadForm('/api/central/v1/settings/logo', manager, webp, 'image/webp', 'report-logo.webp');
  await verifyStoredMedia(manager, logo.mediaId, webp, 'image/webp');
  response = await api('/api/central/v1/settings/logo', { token: viewer });
  assertStatus(response, 200, 'viewer with export_reports can read the saved report logo');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), webp, 'report logo GET returns the exact stored WebP bytes');

  // Turning the setting off restores the original PNG upload behavior.
  response = await api('/api/central/v1/settings/media-optimization', { method: 'POST', token: manager, body: { enabled: false } });
  assertStatus(response, 200, 'manager can disable optimization again');
  const legacyImage = await uploadForm('/api/central/v1/media', manager, png, 'image/png', 'legacy.png', { category: 'images' });
  await verifyStoredMedia(manager, legacyImage.id, png, 'image/png');

  // Return the disposable test DB to the default-off state and delete every B2 test object.
  response = await api('/api/central/v1/settings/media-optimization', { method: 'POST', token: manager, body: { enabled: true } });
  assertStatus(response, 200, 'manager can re-enable optimization before testing excluded file categories');

  // PDFs, office documents, and backups are deliberately outside the
  // compression policy and must retain the existing byte-for-byte path.
  const pdf = Buffer.from([0x25,0x50,0x44,0x46,0x2d,0x31,0x2e,0x34,0x0a,0x31,0x20,0x30,0x20,0x6f,0x62,0x6a,0x0a,0x3c,0x3c,0x2f,0x54,0x79,0x70,0x65,0x2f,0x43,0x61,0x74,0x61,0x6c,0x6f,0x67,0x3e,0x3e,0x0a,0x65,0x6e,0x64,0x6f,0x62,0x6a,0x0a,0x25,0x25,0x45,0x4f,0x46,0x0a]);
  const document = Buffer.concat([Buffer.from([0x50,0x4b,0x03,0x04]), Buffer.from('BankResaneh DOCX fixture')]);
  const backup = Buffer.concat([Buffer.from([0x50,0x4b,0x03,0x04]), Buffer.from('BankResaneh ZIP backup fixture')]);
  const savedPdf = await uploadForm('/api/central/v1/media', manager, pdf, 'application/pdf', 'report.pdf', { category: 'pdf' });
  await verifyStoredMedia(manager, savedPdf.id, pdf, 'application/pdf');
  const savedDocument = await uploadForm('/api/central/v1/media', manager, document, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'document.docx', { category: 'documents' });
  await verifyStoredMedia(manager, savedDocument.id, document, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  const savedBackup = await uploadForm('/api/central/v1/media', manager, backup, 'application/zip', 'backup.zip', { category: 'backups' });
  await verifyStoredMedia(manager, savedBackup.id, backup, 'application/zip');

  await cleanup(manager);
  console.log('PASS: authenticated Cloudflare Worker + isolated D1 + isolated B2 integration (settings, roles, image/video, branded social-video marker, gallery, avatar, report logo, read-back, SHA-256, direct-upload block, optimized-only rejection, disabled-mode compatibility, and byte-preserving PDF/document/backup uploads).');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  if (worker && worker.exitCode === null && createdMediaIds.size) {
    try { await cleanup(tokens.manager); } catch {}
  }
  try { if (worker && worker.exitCode === null) worker.kill('SIGTERM'); } catch {}
  if (wroteDevVars) { try { rmSync(devVarsPath, { force: true }); } catch {} }
  try { rmSync(persistDir, { recursive: true, force: true }); } catch {}
});
