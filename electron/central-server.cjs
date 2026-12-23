/* eslint @typescript-eslint/no-require-imports: off */
// Central server configuration — بانک رسانه desktop (EXE) build.
//
// Multi-system deployments point every desktop installation at ONE shared
// Bun API server ("central server") so all changes made by administrators
// are visible on every machine. The selected origin is persisted in
// <userData>/central-server.json and takes effect on the next start:
//
//   • the renderer keeps using localStorage `server_url` for direct SPA
//     calls (the existing mechanism — unchanged),
//   • the Electron main process ALSO adds the origin to
//     BANKRESANEH_ALLOWED_API_ORIGINS for the local Next.js server, so the
//     authenticated Next.js routes (translate / export-pdf / import-image /
//     publish-social / report settings) authorize against the SAME central
//     backend instead of silently falling back to the local API.
//
// The local Bun API on 127.0.0.1:3002 keeps running in central mode as an
// offline fallback and the instant "switch back to local" path.
//
// This module is deliberately free of Electron imports so its validation
// logic stays testable with plain Node.

'use strict';

const fs = require('fs');
const path = require('path');

const CONFIG_FILENAME = 'central-server.json';

function configPath(userDataDir) {
  return path.join(userDataDir, CONFIG_FILENAME);
}

function isLoopbackHostname(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

/**
 * Validate a central API origin. Mirrors the rules the Next.js host enforces
 * in src/lib/server-auth.ts (getApiBaseForRequest):
 *   - http(s) only; no credentials, no query string, no fragment
 *   - pathname must be empty or "/" (the API root, never a sub-path)
 *   - non-loopback origins must use HTTPS (the desktop Next.js server always
 *     runs with NODE_ENV=production, which rejects plain-HTTP remotes)
 * Returns { ok: true, origin } or { ok: false, error }.
 */
function validateCentralServerUrl(raw, options = {}) {
  const requireHttps = options.requireHttps !== false;
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return { ok: false, error: 'آدرس سرور خالی است' };
  let candidate;
  try {
    candidate = new URL(trimmed);
  } catch {
    return { ok: false, error: 'آدرس سرور معتبر نیست — نمونهٔ درست: https://api.example.com' };
  }
  if (candidate.protocol !== 'https:' && candidate.protocol !== 'http:') {
    return { ok: false, error: 'فقط آدرس‌های http و https پذیرفته می‌شوند' };
  }
  if (candidate.username || candidate.password) {
    return { ok: false, error: 'آدرس سرور نباید شامل نام کاربری یا رمز عبور باشد' };
  }
  if (candidate.search || candidate.hash) {
    return { ok: false, error: 'آدرس سرور نباید شامل کوئری‌استرینگ یا # باشد' };
  }
  if (candidate.pathname !== '/' && candidate.pathname !== '') {
    return { ok: false, error: 'آدرس سرور باید ریشهٔ سرویس API باشد (بدون مسیر اضافه مثل /api)' };
  }
  const loopback = isLoopbackHostname(candidate.hostname);
  if (requireHttps && candidate.protocol !== 'https:' && !loopback) {
    return { ok: false, error: 'سرورهای غیرمحلی باید HTTPS باشند — آدرس را با https:// وارد کنید' };
  }
  return { ok: true, origin: candidate.origin };
}

/**
 * Read the persisted configuration. Never throws: a missing or corrupt file
 * is treated as "not configured" so a bad config can never brick startup.
 * Shape: { url: string|null, lastCentralUrl: string|null, updatedAt: string|null }
 */
function readCentralServerConfig(userDataDir) {
  const empty = { url: null, lastCentralUrl: null, storageRoot: null, mode: 'local', updatedAt: null };
  try {
    const raw = fs.readFileSync(configPath(userDataDir), 'utf-8');
    const parsed = JSON.parse(raw);
    const url = typeof parsed.url === 'string' ? parsed.url.trim() : '';
    const lastCentralUrl = typeof parsed.lastCentralUrl === 'string' ? parsed.lastCentralUrl.trim() : '';
    const storageRootRaw = typeof parsed.storageRoot === 'string' ? parsed.storageRoot.trim() : '';
    const storageRoot = storageRootRaw && path.isAbsolute(storageRootRaw) ? path.resolve(storageRootRaw) : null;
    return {
      url: url || null,
      lastCentralUrl: lastCentralUrl || null,
      storageRoot,
      // Old settings remain explicitly legacy until the user saves a Worker URL again.
      mode: parsed.mode === 'cloudflare-worker' ? 'cloudflare-worker' : (url ? 'legacy' : 'local'),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    };
  } catch {
    return empty;
  }
}

/**
 * Validate + persist. Pass an empty string (or null) to return the machine
 * to local mode. `lastCentralUrl` remembers the previous central origin so
 * the renderer can cleanly revert a stale localStorage `server_url` when an
 * administrator switches the machine back to local mode.
 */
function writeConfigAtomically(userDataDir, config) {
  const targetPath = configPath(userDataDir);
  const temporaryPath = targetPath + '.tmp-' + process.pid;
  try {
    fs.writeFileSync(temporaryPath, JSON.stringify(config, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(temporaryPath, targetPath);
    return { ok: true };
  } catch (error) {
    try { fs.unlinkSync(temporaryPath); } catch {}
    return { ok: false, error: error.message };
  }
}

function writeStorageRootConfig(userDataDir, rawPath) {
  const before = readCentralServerConfig(userDataDir);
  const trimmed = String(rawPath == null ? '' : rawPath).trim();
  let storageRoot = null;
  if (trimmed) {
    if (!path.isAbsolute(trimmed)) return { ok: false, error: 'مسیر ذخیره‌سازی باید یک مسیر کامل باشد' };
    storageRoot = path.resolve(trimmed);
    if (storageRoot === path.parse(storageRoot).root) {
      return { ok: false, error: 'انتخاب ریشهٔ دیسک به‌عنوان پوشهٔ ذخیره‌سازی مجاز نیست' };
    }
    try {
      fs.mkdirSync(storageRoot, { recursive: true });
      const stat = fs.lstatSync(storageRoot);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return { ok: false, error: 'مسیر انتخاب‌شده باید یک پوشه واقعی و بدون پیوند نمادین باشد' };
      }
      fs.accessSync(storageRoot, fs.constants.R_OK | fs.constants.W_OK);
    } catch (error) {
      return { ok: false, error: 'پوشهٔ انتخاب‌شده قابل‌خواندن یا نوشتن نیست: ' + error.message };
    }
  }
  const next = { ...before, storageRoot, updatedAt: new Date().toISOString() };
  const saved = writeConfigAtomically(userDataDir, next);
  if (!saved.ok) return { ok: false, error: 'ذخیره مسیر ذخیره‌سازی ناموفق بود: ' + saved.error };
  return { ok: true, config: next, requiresRestart: before.storageRoot !== storageRoot };
}

function writeCentralServerConfig(userDataDir, rawUrl, options = {}) {
  const trimmed = String(rawUrl == null ? '' : rawUrl).trim();
  const before = readCentralServerConfig(userDataDir);
  let next;
  if (!trimmed) {
    next = {
      url: null,
      lastCentralUrl: before.lastCentralUrl || before.url,
      storageRoot: before.storageRoot || null,
      mode: 'local',
      updatedAt: new Date().toISOString(),
    };
  } else {
    const validated = validateCentralServerUrl(trimmed, options);
    if (!validated.ok) return { ok: false, error: validated.error };
    if (!validated.origin.startsWith('https://')) {
      return { ok: false, error: 'اتصال مرکزی Cloudflare Worker فقط با HTTPS امن مجاز است' };
    }
    next = { url: validated.origin, lastCentralUrl: validated.origin, storageRoot: before.storageRoot || null, mode: 'cloudflare-worker', updatedAt: new Date().toISOString() };
  }
  const saved = writeConfigAtomically(userDataDir, next);
  if (!saved.ok) return { ok: false, error: 'نوشتن فایل تنظیمات ناموفق بود: ' + saved.error };
  return { ok: true, config: next, requiresRestart: (before.url || null) !== (next.url || null) || before.mode !== next.mode };
}

/**
 * Health-check a central API origin from the Electron main process
 * (server-to-server, no CORS involved). Resolves
 * { ok: true, status: 'ok', showsCount, url } or { ok: false, error }.
 */
async function testCentralServer(rawUrl, options = {}) {
  const requireHttps = options.requireHttps !== false;
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return { ok: false, error: 'آدرسی برای تست وجود ندارد' };
  const validated = validateCentralServerUrl(trimmed, { requireHttps });
  if (!validated.ok) return { ok: false, error: validated.error };
  const healthUrl = validated.origin + '/api/central/v1/health';
  try {
    const response = await fetch(healthUrl, {
      signal: AbortSignal.timeout(options.timeoutMs || 8000),
      headers: { Accept: 'application/json' },
    });
    const data = await response.json().catch(() => null);
    if (response.ok && data && data.status === 'ok' && data.provider === 'cloudflare-d1') {
      return {
        ok: true,
        status: 'ok',
        showsCount: typeof data.showsCount === 'number' ? data.showsCount : null,
        mediaStorageReady: typeof data.mediaStorage?.ready === 'boolean' ? data.mediaStorage.ready : null,
        mediaStorageLimitBytes: typeof data.mediaStorage?.limitBytes === 'number' ? data.mediaStorage.limitBytes : null,
        url: validated.origin,
      };
    }
    return { ok: false, error: 'پاسخ نامعتبر از سرور (HTTP ' + response.status + ') — آدرس باید ریشهٔ سرویس API بانک رسانه باشد' };
  } catch (error) {
    const isTimeout = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    const reason = isTimeout
      ? 'مهلت پاسخ سرور به پایان رسید (۸ ثانیه)'
      : (error && error.cause && error.cause.message) || (error && error.message) || 'خطای نامشخص شبکه';
    return { ok: false, error: 'اتصال به ' + validated.origin + ' برقرار نشد: ' + reason };
  }
}

module.exports = {
  CONFIG_FILENAME,
  configPath,
  validateCentralServerUrl,
  readCentralServerConfig,
  writeCentralServerConfig,
  writeStorageRootConfig,
  testCentralServer,
};
